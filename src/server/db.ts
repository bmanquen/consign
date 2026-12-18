// The web (HTTP) client is the one that runs in Expo Hosting's Workers runtime.
import { createClient, type InArgs } from "@libsql/client/web";
import { getMigrations } from 'better-auth/db/migration';
import type { Auth } from './auth';
import { sealTokens, tokenEncryptionKey } from './tokens';
import { SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, type DatabaseConnection, type Dialect, type Driver } from 'kysely';

let client: ReturnType<typeof createClient> | undefined;
// Created on first request: Expo Hosting loads this module at deploy time, before env vars exist.
export const db = () => {
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) throw new Error("TURSO_DATABASE_URL is not set on the server");
  return (client ??= createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN }));
};

// The tables, for Expo Hosting (below) and server.ts alike, so tests run on production's schema.
// IDs are text: a phone names a store or product it adds with a UUID it makes, offline or not, and the
// server keeps it; rows from before then keep their numbers, as text ("1").
// No foreign keys: Turso's HTTP connections don't keep PRAGMA foreign_keys, so the API checks references itself.
const TABLES: Record<string, string> = {
  products: 'id TEXT PRIMARY KEY, name TEXT NOT NULL',
  stores: 'id TEXT PRIMARY KEY, name TEXT NOT NULL',
  stock: 'store_id TEXT NOT NULL, product_id TEXT NOT NULL, count INTEGER NOT NULL CHECK (count >= 0), PRIMARY KEY (store_id, product_id)',
  // Each +/− (and typed count, sent as its difference) a device queued, by the ID it made: a resend is
  // applied once. Also the stock history; `at` is when the server took it.
  stock_changes: 'id TEXT PRIMARY KEY, store_id TEXT NOT NULL, product_id TEXT NOT NULL, delta INTEGER NOT NULL, at INTEGER NOT NULL',
  // The highest number each list has deleted, so an old build's add (numbered) never reuses it.
  retired: 'list TEXT PRIMARY KEY, n INTEGER NOT NULL',
  // One row per approved Square account.
  square_connections: 'merchant_id TEXT PRIMARY KEY, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, expires_at TEXT NOT NULL, connected_at INTEGER NOT NULL, store_id TEXT',
  // One row per approved Clover merchant. `expires_at` is the access token's, in Unix seconds; 0 for a token the
  // merchant made in their own dashboard (no refresh token), which doesn't expire.
  clover_connections: 'merchant_id TEXT PRIMARY KEY, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, expires_at INTEGER NOT NULL, connected_at INTEGER NOT NULL, store_id TEXT',
};
export const SCHEMA = Object.entries(TABLES).map(([t, cols]) => `CREATE TABLE IF NOT EXISTS ${t} (${cols})`);

// Creates the tables, and rebuilds any from before text IDs (integer `id` or `store_id`) with its rows,
// in one transaction; TEXT columns store the old numbers as text.
// shortcut: two server instances migrating at once both copy the same rows; fine for a one-time move.
export async function migrate(db: { batch: Client['batch']; execute: Client['execute'] }) {
  await db.batch(SCHEMA, 'write');
  const old = [];
  for (const [t, cols] of Object.entries(TABLES)) {
    if (t === 'retired') continue;
    const key = t === 'products' || t === 'stores' ? 'id' : 'store_id';
    const rs = await db.execute({ sql: `SELECT type FROM pragma_table_info('${t}') WHERE name = ?`, args: [key] });
    if (String(rs.rows[0]?.type).toUpperCase() !== 'INTEGER') continue;
    // AUTOINCREMENT's high-water mark goes with the table: keep it, so a deleted number stays retired.
    if (t === 'products' || t === 'stores') old.push(`INSERT INTO retired SELECT name, seq FROM sqlite_sequence WHERE name = '${t}' ON CONFLICT DO UPDATE SET n = max(n, excluded.n)`);
    old.push(`CREATE TABLE ${t}_text (${cols})`, `INSERT INTO ${t}_text SELECT * FROM ${t}`, `DROP TABLE ${t}`, `ALTER TABLE ${t}_text RENAME TO ${t}`);
  }
  if (old.length) await db.batch(old, 'write');
}
type Client = ReturnType<typeof createClient>;

// The vendor that owned everything before sign-in, and the organization the old team code signs in as.
export const OFF_BY_ONE = 'offbyone';

// After `migrate`: Better Auth's tables (users, sessions, organizations, members, codes), products owned
// by an organization, and Off By One owning every product from before, with `adminEmail` as its owner.
// Nothing moves or is deleted, so phones signed in with the team code see exactly what they saw.
export async function migrateAccounts(db: Pick<Client, 'batch' | 'execute'>, auth: Auth, adminEmail?: string) {
  // shortcut: two instances starting at once on the first deploy can both create a table, failing one request; ready() retries on the next.
  await (await getMigrations(auth.options)).runMigrations();
  const has = await db.execute("SELECT 1 FROM pragma_table_info('products') WHERE name = 'org_id'");
  const linked = await db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'org_stores'");
  const placed = await db.execute("SELECT 1 FROM pragma_table_info('stores') WHERE name = 'register'");
  const checking = await db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'name_checks'");
  const owned = await db.execute("SELECT 1 FROM pragma_table_info('sales') WHERE name = 'org_id'");
  const unplaced = [];
  for (const t of ['square_connections', 'clover_connections']) {
    if (!(await db.execute(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = 'store_id'`)).rows.length) unplaced.push(`ALTER TABLE ${t} ADD COLUMN store_id TEXT`);
  }
  // The admin is added once, with Off By One, so an admin who deletes their account stays deleted.
  if ((await db.execute({ sql: 'SELECT 1 FROM organization WHERE id = ?', args: [OFF_BY_ONE] })).rows.length) adminEmail = undefined;
  const now = new Date().toISOString();
  await db.batch(
    [
      ...(has.rows.length ? [] : ['ALTER TABLE products ADD COLUMN org_id TEXT']),
      ...unplaced,
      ...(placed.rows.length
        ? []
        : [
            'ALTER TABLE stores ADD COLUMN register TEXT',
            'ALTER TABLE stores ADD COLUMN register_merchant_id TEXT',
            'ALTER TABLE stores ADD COLUMN register_location_id TEXT',
            ...['square', 'clover'].map(
              (r) => `UPDATE stores SET register = '${r}', register_merchant_id = (SELECT merchant_id FROM ${r}_connections c WHERE c.store_id = stores.id ORDER BY connected_at DESC LIMIT 1)
                        WHERE register IS NULL AND EXISTS (SELECT 1 FROM ${r}_connections c WHERE c.store_id = stores.id)`,
            ),
          ]),
      'CREATE TABLE IF NOT EXISTS org_stores (org_id TEXT NOT NULL, store_id TEXT NOT NULL, PRIMARY KEY (org_id, store_id))',
      'CREATE TABLE IF NOT EXISTS name_checks (org_id TEXT PRIMARY KEY, at INTEGER NOT NULL)',
      ...(checking.rows.length ? [] : [{ sql: 'INSERT OR IGNORE INTO name_checks SELECT id, ?2 FROM organization WHERE id != ?1', args: [OFF_BY_ONE, Date.now()] }]),
      'CREATE TABLE IF NOT EXISTS name_requests (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, store_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL)',
      'CREATE TABLE IF NOT EXISTS sales (id TEXT PRIMARY KEY, store_id TEXT NOT NULL, product_id TEXT NOT NULL, quantity INTEGER NOT NULL, price_cents INTEGER NOT NULL, at INTEGER NOT NULL, of TEXT)',
      'CREATE INDEX IF NOT EXISTS sales_of ON sales (of)',
      ...(owned.rows.length
        ? []
        : ['ALTER TABLE sales ADD COLUMN org_id TEXT', 'UPDATE sales SET org_id = (SELECT org_id FROM products WHERE id = sales.product_id) WHERE org_id IS NULL']),
      'CREATE INDEX IF NOT EXISTS sales_org_at ON sales (org_id, at)',
      'CREATE TABLE IF NOT EXISTS register_orders (id TEXT PRIMARY KEY, revision INTEGER NOT NULL)',
      'CREATE TABLE IF NOT EXISTS register_items (store_id TEXT NOT NULL, item_id TEXT NOT NULL, org_id TEXT NOT NULL, product_id TEXT NOT NULL, confirmed_at INTEGER NOT NULL, PRIMARY KEY (store_id, item_id))',
      'CREATE TABLE IF NOT EXISTS to_confirm (org_id TEXT NOT NULL, store_id TEXT NOT NULL, items INTEGER, claim TEXT, claimed_at INTEGER, told_at INTEGER, asked_at INTEGER, version INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (org_id, store_id))',
      'CREATE TABLE IF NOT EXISTS store_aliases (org_id TEXT NOT NULL, id TEXT NOT NULL, store_id TEXT NOT NULL, PRIMARY KEY (org_id, id))',
      `CREATE TABLE IF NOT EXISTS store_requests (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, store TEXT NOT NULL, owner_name TEXT NOT NULL, owner_email TEXT NOT NULL, owner_phone TEXT NOT NULL DEFAULT '', register TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', store_id TEXT, at INTEGER NOT NULL)`,
      ...(linked.rows.length ? [] : [{ sql: 'INSERT OR IGNORE INTO org_stores SELECT ?, id FROM stores', args: [OFF_BY_ONE] }]),
      `INSERT INTO stores (id, name) SELECT lower(hex(randomblob(16))), min(r.store) FROM store_requests r
         WHERE r.store_id IS NULL AND r.status IN ('requested', 'link_sent') AND NOT EXISTS (SELECT 1 FROM stores s WHERE lower(s.name) = lower(r.store))
         GROUP BY lower(r.store)`,
      `UPDATE store_requests SET store_id = (SELECT id FROM stores s WHERE lower(s.name) = lower(store_requests.store) ORDER BY id LIMIT 1)
         WHERE store_id IS NULL AND status IN ('requested', 'link_sent')`,
      "INSERT OR IGNORE INTO org_stores SELECT org_id, store_id FROM store_requests WHERE store_id IS NOT NULL AND status IN ('requested', 'link_sent')",
      { sql: "INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, 'Off By One', 'off-by-one', ?2) ON CONFLICT DO NOTHING", args: [OFF_BY_ONE, now] },
      { sql: 'UPDATE products SET org_id = ? WHERE org_id IS NULL', args: [OFF_BY_ONE] },
      ...(adminEmail
        ? [
            { sql: 'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, ?2, ?2, 1, ?3, ?3) ON CONFLICT DO NOTHING', args: [crypto.randomUUID(), adminEmail.toLowerCase(), now] },
            {
              sql: `INSERT INTO member (id, organizationId, userId, role, createdAt) SELECT ?1, ?2, u.id, 'owner', ?4 FROM user u
                    WHERE u.email = ?3 AND NOT EXISTS (SELECT 1 FROM member m WHERE m.userId = u.id AND m.organizationId = ?2)`,
              args: [crypto.randomUUID(), OFF_BY_ONE, adminEmail.toLowerCase(), now],
            },
          ]
        : []),
    ],
    'write',
  );
}

// Better Auth's queries (Kysely's SQLite dialect) on the same Turso client as everything else.
// Not @libsql/kysely-libsql: it imports its own @libsql/client, whose default build needs Node's native bindings.
// A transaction is a libsql transaction (one HTTP stream), so a one-time code is claimed once.
export const dialect = (client: Pick<Client, 'execute' | 'transaction'>): Dialect => ({
  createAdapter: () => new SqliteAdapter(),
  createIntrospector: (db) => new SqliteIntrospector(db),
  createQueryCompiler: () => new SqliteQueryCompiler(),
  createDriver: (): Driver => {
    type Tx = Awaited<ReturnType<Client['transaction']>>;
    const txs = new WeakMap<DatabaseConnection, Tx>();
    return {
      init: async () => {},
      destroy: async () => {},
      releaseConnection: async () => {},
      acquireConnection: async () => {
        const conn: DatabaseConnection = {
          async executeQuery(q) {
            // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Kysely passes the values our queries bind; libsql refuses any it can't send.
            const r = await (txs.get(conn) ?? client).execute({ sql: q.sql, args: q.parameters as InArgs });
            // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Kysely's driver contract: rows typed by the query that asked for them.
            return { rows: r.rows as never[], numAffectedRows: BigInt(r.rowsAffected), insertId: r.lastInsertRowid };
          },
          streamQuery: () => {
            throw new Error('Streaming queries are not supported');
          },
        };
        return conn;
      },
      beginTransaction: async (conn) => {
        txs.set(conn, await client.transaction('write'));
      },
      commitTransaction: async (conn) => {
        await txs.get(conn)?.commit();
        txs.delete(conn);
      },
      rollbackTransaction: async (conn) => {
        await txs.get(conn)?.rollback();
        txs.delete(conn);
      },
    };
  },
});

let schema: Promise<unknown> | undefined;
let sealed: Promise<void> | undefined;
// Create tables once per server instance; a failed attempt is retried on the next request.
export const ready = async (auth: Auth, adminEmail?: string) => {
  await (schema ??= migrate(db())
    .then(() => migrateAccounts(db(), auth, adminEmail))
    .catch((e) => {
      schema = undefined;
      throw e;
    }));
  const key = tokenEncryptionKey();
  if (key)
    await (sealed ??= sealTokens(db(), key).catch((e) => {
      sealed = undefined;
      console.error('Sealing Square and Clover tokens failed', e);
    }));
};
