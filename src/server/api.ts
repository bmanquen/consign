/// <reference types="node" />
// The Exact app's REST API. Expo Hosting serves it at /api/* (src/app/api/[...path]+api.ts);
// server.ts serves it on 127.0.0.1:8787 for local dev and Exact's tests.
import type { Client, InStatement, Transaction } from '@libsql/client/web';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Refused, type Auth, type Mail } from './auth';
import { OFF_BY_ONE } from './db';
import { seal, tokenEncryptionKey, unseal } from './tokens';

const MAX_COUNT = 1_000_000;
const SALES_SHOWN = 500;
const MAX_NAME = 100;
// Products at a store with this many or fewer count as low; app.contract's `isLow` matches.
const LOW = 3;
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const sha = (s: string) => createHash('sha256').update(s).digest();

// The web app's page may be another origin (local dev): every answer, and the preflight, allows it.
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, DELETE' };
const send = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });
const REMOVED = 'That product or store was removed. The list is up to date now.';
const removed = () => send({ error: REMOVED }, 409);
// The store and the product, both the signed-in organization's (its ID at ?<org>).
const bothExist = (org: number, store = '?1') => `EXISTS (SELECT 1 FROM org_stores WHERE store_id = ${store} AND org_id = ?${org}) AND EXISTS (SELECT 1 FROM products WHERE id = ?2 AND org_id = ?${org})`;
const LINK_NAMED = 'INSERT OR IGNORE INTO org_stores SELECT ?1, id FROM stores WHERE lower(name) = lower(?2)';
const ALIAS_LINKED = 'INSERT OR IGNORE INTO store_aliases SELECT ?3, ?1, id FROM stores WHERE lower(name) = lower(?2) AND changes() > 0 AND NOT EXISTS (SELECT 1 FROM stores WHERE id = ?1)';
const ALIASED = (org: number) => `coalesce((SELECT store_id FROM store_aliases WHERE org_id = ?${org} AND id = ?1), ?1)`;

// Builds already on phones read row IDs as numbers and refuse a list with any other, so a list they
// ask for (no `?ids=text`) leaves out the stores and products added by UUID, until they update.
const forOld = <T extends { id: unknown }>(rows: T[], old: boolean) =>
  old ? rows.filter((r) => /^\d+$/.test(String(r.id))).map((r) => ({ ...r, id: Number(r.id) })) : rows.map((r) => ({ ...r, id: String(r.id) }));

// Each name with how many products are out (0) and low (1–3) there; products answer 0 for both.
// Old builds' totals count only the products they see.
const names = async (db: Client, list: List, old: boolean, org: string) =>
  forOld(
    (
      await db.execute({
        sql: list === 'stores'
          ? `SELECT s.id, s.name,
               coalesce(sum(p.id IS NOT NULL AND coalesce(st.count, 0) = 0), 0) AS out,
               coalesce(sum(p.id IS NOT NULL AND coalesce(st.count, 0) BETWEEN 1 AND ${LOW}), 0) AS low,
               CASE WHEN ${CONNECTED_REGISTER} IS NOT NULL OR EXISTS (SELECT 1 FROM store_requests r WHERE r.org_id = ?1 AND r.store_id = s.id AND r.status = 'connected') THEN 'synced'
                 WHEN EXISTS (SELECT 1 FROM store_requests r WHERE r.org_id = ?1 AND r.store_id = s.id AND r.${OPEN}) THEN 'pending'
                 ELSE 'unsynced' END AS status,
               CASE WHEN ${CONNECTED_REGISTER} IS NULL THEN 0 ELSE (SELECT items FROM to_confirm c WHERE c.org_id = ?1 AND c.store_id = s.id) END AS to_confirm,
               (SELECT count(DISTINCT r.product_id) FROM register_items r WHERE r.org_id = ?1 AND r.store_id = s.id) AS matched,
               ${CONNECTED_REGISTER} IS NOT NULL AS connected
             FROM stores s JOIN org_stores l ON l.store_id = s.id AND l.org_id = ?1 LEFT JOIN products p ON p.org_id = ?1 AND ${old ? "p.id NOT GLOB '*[^0-9]*'" : '1'} LEFT JOIN stock st ON st.store_id = s.id AND st.product_id = p.id
             GROUP BY s.id ORDER BY s.name`
          : 'SELECT id, name, 0 AS out, 0 AS low FROM products WHERE org_id = ? ORDER BY name',
        args: [org],
      })
    ).rows.map((r) => ({
      id: r.id,
      name: String(r.name),
      out: Number(r.out),
      low: Number(r.low),
      ...(list === 'stores' && { status: String(r.status), toConfirm: r.to_confirm === null ? null : Number(r.to_confirm), matched: Number(r.matched), connected: Number(r.connected) === 1 }),
    })),
    old,
  );

type List = 'products' | 'stores';
// A change's ID, and a store's or product's: a UUID a phone made, or a number from before (as text).
const isKey = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,64}$/.test(v);
// Builds already on phones send row IDs as numbers.
const keyOf = (v: unknown) => (isId(v) ? String(v) : isKey(v) ? v : undefined);
const INVALID = 'Invalid request.';
const taken = (name: string) => `“${name}” is already on the list.`;

type Applied = { r: 'applied' } | { r: 'refused'; error: string } | { r: 'unknown' };
// One change from a device's outbox, applied at most once by its ID: `applied` the first time and on
// every resend after a lost reply, `refused` (the device drops it and says why), or `unknown` for a kind
// this server doesn't handle yet (a newer app), which the device keeps and resends.
// - adjust: adds its delta (a typed count is sent as one too: the typed number less the one shown).
// - add: a new store or product, whose ID is the change's (a UUID the device made); a name already on
//   the list, in any case, is refused. A store's name is shared by every business, so adding one another
//   business added links it to this one instead, and the device's ID then names that store for its counts.
// A product belongs to the signed-in organization (`org`), and a count reaches only the stores linked to
// it: another organization's products, and unlinked stores, are never found, so changing one is refused as
// removed.
async function applyChange(db: Client, c: Record<string, unknown>, { org }: Who): Promise<Applied> {
  if (!isKey(c.id)) return { r: 'refused', error: INVALID };
  const { id } = c;
  if (c.kind === 'add') {
    const { list } = c;
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if ((list !== 'products' && list !== 'stores') || !name || name.length > 100) return { r: 'refused', error: 'Enter a name of up to 100 characters.' };
    // One statement, so two people adding the same name at once can't both get in.
    // shortcut: SQLite's lower() folds A–Z only, so "Café" and "CAFÉ" both get in; fine for store and product names.
    // shortcut: a resend after the item was deleted adds it again; keep added IDs if that ever happens.
    // A product's name is taken only within its organization: two farms can both sell "Eggs".
    const [cols, own, args] = list === 'products' ? [', org_id', ' AND org_id = ?3', [id, name, org]] : ['', '', [id, name]];
    const [res, linked] = await db.batch(
      [
        { sql: `INSERT INTO ${list} (id, name${cols}) SELECT ?1, ?2${cols && ', ?3'} WHERE NOT EXISTS (SELECT 1 FROM ${list} WHERE id = ?1 OR (lower(name) = lower(?2)${own}))${list === 'products' ? ' AND NOT EXISTS (SELECT 1 FROM sales WHERE product_id = ?1)' : ''}`, args },
        ...(list === 'stores'
          ? [
              { sql: LINK_NAMED, args: [org, name] },
              { sql: ALIAS_LINKED, args: [id, name, org] },
            ]
          : []),
      ],
      'write',
    );
    if (res.rowsAffected > 0 || linked?.rowsAffected) return { r: 'applied' };
    if (list === 'stores' && (await db.execute({ sql: 'SELECT 1 FROM store_aliases WHERE org_id = ? AND id = ?', args: [org, id] })).rows.length) return { r: 'applied' };
    // Named as it's stored ("Downtown"), not as typed ("downtown"), so people see which row matches.
    const same = await db.execute({ sql: `SELECT id, name FROM ${list} WHERE id = ?1 OR (lower(name) = lower(?2)${own}) ORDER BY id = ?1 DESC LIMIT 1`, args });
    const row = same.rows[0];
    // A resend of this add, not another row that happens to have its ID.
    if (row && String(row.id) === id) return String(row.name).toLowerCase() === name.toLowerCase() ? { r: 'applied' } : { r: 'refused', error: INVALID };
    return { r: 'refused', error: row ? taken(String(row.name)) : REMOVED };
  }
  if (c.kind !== 'adjust') return { r: 'unknown' };
  const [storeId, productId, { delta }] = [keyOf(c.storeId), keyOf(c.productId), c];
  if (!storeId || !productId || typeof delta !== 'number' || !Number.isInteger(delta) || Math.abs(delta) > MAX_COUNT) return { r: 'refused', error: INVALID };
  // The count and its history row change together, and only if this ID was never applied.
  const once = `${bothExist(6, ALIASED(6))} AND NOT EXISTS (SELECT 1 FROM stock_changes WHERE id = ?5)`;
  const [res] = await db.batch(
    [
      {
        sql: `INSERT INTO stock SELECT ${ALIASED(6)}, ?2, max(0, ?3) WHERE ${once} ON CONFLICT DO UPDATE SET count = min(?4, max(0, count + ?3))`,
        args: [storeId, productId, delta, MAX_COUNT, id, org],
      },
      { sql: `INSERT INTO stock_changes SELECT ?5, ${ALIASED(6)}, ?2, ?3, ?4 WHERE ${once}`, args: [storeId, productId, delta, Date.now(), id, org] },
    ],
    'write',
  );
  if (res.rowsAffected > 0) return { r: 'applied' };
  const seen = await db.execute({ sql: 'SELECT 1 FROM stock_changes WHERE id = ?', args: [id] });
  return seen.rows.length ? { r: 'applied' } : { r: 'refused', error: REMOVED };
}

// Read-only on purpose: no _WRITE scope.
const SQUARE_SCOPES = 'MERCHANT_PROFILE_READ ITEMS_READ INVENTORY_READ ORDERS_READ';
const page = (message: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(`<!doctype html><meta name="viewport" content="width=device-width"><title>Consign</title><p style="font:20px system-ui;margin:2em">${message}</p>`, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });

const LINK_DAYS = 30;
const linkSignature = (secret: string, store: string, until: number) => createHmac('sha256', secret).update(`connect:${store}.${until}`).digest('base64url');
const makeLink = (secret: string, store: string) => {
  const until = Date.now() + LINK_DAYS * 86_400_000;
  return `${store}.${until}.${linkSignature(secret, store, until)}`;
};
const linkedStore = async (db: Client, secret: string, link: string | null | undefined) => {
  const [store, until, signature, ...rest] = (link ?? '').split('.');
  if (rest.length || !isKey(store) || !/^\d+$/.test(until ?? '') || Number(until) < Date.now() || !signature) return undefined;
  if (!timingSafeEqual(sha(signature), sha(linkSignature(secret, store, Number(until))))) return undefined;
  return (await db.execute({ sql: 'SELECT 1 FROM stores WHERE id = ?', args: [store] })).rows.length ? store : undefined;
};
const NO_LINK = 'This approve link isn’t valid or has expired. Ask for a new one.';
const stateCookie = (req: Request, name: string) => {
  const value = req.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${name}=([\\w.-]+)`))?.[1] ?? '';
  const dot = value.indexOf('.');
  return dot < 0 ? { state: '', link: '' } : { state: value.slice(0, dot), link: value.slice(dot + 1) };
};

// Square OAuth: /square/connect?link=… is the approve link, /square/callback its Redirect URL. No team code,
// because the store owner opens them.
async function square(req: Request, path: string, db: Client, server: Server): Promise<Response> {
  const signing = server.auth.options.secret;
  const [appId, secret, key] = [process.env.SQUARE_APP_ID, process.env.SQUARE_APP_SECRET, tokenEncryptionKey()];
  if (!appId || !secret || !key) return page('Square isn’t set up on this server yet.', 500);
  const host = process.env.SQUARE_ENV === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
  const q = new URL(req.url).searchParams;
  if (path === '/square/connect') {
    const link = q.get('link');
    if (!(await linkedStore(db, signing, link))) return page(NO_LINK, 400);
    const state = crypto.randomUUID();
    // No session=false: Square's emailed sign-in link loses the Allow screen, so owners sign in first.
    const to = `${host}/oauth2/authorize?${new URLSearchParams({ client_id: appId, scope: SQUARE_SCOPES, state })}`;
    return new Response(null, { status: 302, headers: { location: to, 'set-cookie': `square_state=${state}.${link}; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Lax` } });
  }
  const clear = { 'set-cookie': 'square_state=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax' };
  if (q.get('error')) return page('Square access wasn’t approved, so nothing was connected. You can close this page.', 200, clear);
  const { state, link } = stateCookie(req, 'square_state');
  const code = q.get('code');
  const expired = () => page('This approval link expired. Open the approve link again.', 400, clear);
  // The state cookie ties the code to the browser that opened the link (CSRF).
  if (!code || !state || q.get('state') !== state) return expired();
  const failed = () => page('Square didn’t accept the approval. Open the approve link again.', 502, clear);
  try {
    const store = await linkedStore(db, signing, link);
    if (!store) return expired();
    const res = await fetch(`${host}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: appId, client_secret: secret, code, grant_type: 'authorization_code' }),
    });
    const t: Record<string, unknown> = await res.json().catch(() => ({}));
    const { merchant_id: merchant, access_token: access, refresh_token: refresh, expires_at: expires } = t;
    if (!res.ok || !isKey(merchant) || !isText(access) || !isText(refresh) || !isText(expires)) return failed();
    const listed = await fetch(`${host}/v2/locations`, { headers: { authorization: `Bearer ${access}` } });
    const body: Record<string, unknown> = await listed.json().catch(() => ({}));
    if (!listed.ok || !Array.isArray(body.locations)) return failed();
    const open = body.locations.filter((l): l is SquareLocation => isSquareLocation(l) && l.status === 'ACTIVE');
    const [sealedAccess, sealedRefresh] = [await seal(key, access), await seal(key, refresh)];
    const tx = await db.transaction('write');
    try {
      const placed = new Map(
        (await tx.execute({ sql: "SELECT register_location_id AS location, id FROM stores WHERE register = 'square' AND register_merchant_id = ? AND register_location_id IS NOT NULL", args: [merchant] })).rows.map((r) => [String(r.location), String(r.id)]),
      );
      const stores = (await tx.execute('SELECT id, name, register FROM stores')).rows.map((r) => ({ id: String(r.id), name: String(r.name), register: r.register }));
      const target = stores.find((s) => s.id === store);
      if (!target) return expired();
      const named = target.name;
      const orphans = [...placed.values()].includes(store)
        ? new Set<string>()
        : new Set(
            (
              await tx.execute({
                sql: "SELECT id FROM stores s WHERE register = 'square' AND register_merchant_id = ?1 AND id != ?2 AND NOT EXISTS (SELECT 1 FROM org_stores WHERE store_id = s.id)",
                args: [merchant, store],
              })
            ).rows.map((r) => String(r.id)),
          );
      const free = open.filter((l) => {
        const at = placed.get(l.id) ?? store;
        return at === store || orphans.has(at);
      });
      const own =
        free.find((l) => placed.get(l.id) === store) ??
        free.find((l) => l.name === named) ??
        free.find((l) => sameName(l.name, named)) ??
        free.find((l) => !placed.has(l.id)) ??
        free[0];
      if (!own) return page('This Square account has no open location left for this store, so nothing was connected. Ask Consign for help.', 409, clear);
      const replaced = placed.get(own.id);
      const emptied = replaced && replaced !== store ? [replaced] : [];
      const taken = new Set(stores.map((s) => s.name.trim().toLowerCase()));
      const added = open
        .filter((l) => l !== own && !placed.has(l.id))
        .map((l) => {
          const base = l.name.trim();
          let name = base.slice(0, MAX_NAME).trim();
          for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base.slice(0, MAX_NAME - ` ${n}`.length).trim()} ${n}`;
          taken.add(name.toLowerCase());
          return { location: l.id, store: crypto.randomUUID(), name };
        });
      await tx.batch([
        {
          sql: `INSERT INTO square_connections (merchant_id, access_token, refresh_token, expires_at, connected_at, store_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                ON CONFLICT (merchant_id) DO UPDATE SET access_token = ?2, refresh_token = ?3, expires_at = ?4, connected_at = ?5, store_id = ?6`,
          args: [merchant, sealedAccess, sealedRefresh, expires, Date.now(), store],
        },
        ...emptied.flatMap((id) => [
          { sql: 'UPDATE store_requests SET store_id = ?2 WHERE store_id = ?1', args: [id, store] },
          { sql: 'DELETE FROM stock WHERE store_id = ?', args: [id] },
          { sql: 'DELETE FROM store_aliases WHERE store_id = ?', args: [id] },
          { sql: 'DELETE FROM stores WHERE id = ?', args: [id] },
          {
            sql: "INSERT INTO retired SELECT 'stores', CAST(?1 AS INTEGER) WHERE ?1 NOT GLOB '*[^0-9]*' ON CONFLICT DO UPDATE SET n = max(n, excluded.n)",
            args: [id],
          },
        ]),
        { sql: "UPDATE stores SET register = 'square', register_merchant_id = ?2, register_location_id = ?1 WHERE id = ?3", args: [own.id, merchant, store] },
        ...added.map((a) => ({
          sql: "INSERT INTO stores (id, name, register, register_merchant_id, register_location_id) VALUES (?3, ?4, 'square', ?2, ?1)",
          args: [a.location, merchant, a.store, a.name],
        })),
        ...answerRequests(store),
      ]);
      await tx.commit();
    } finally {
      tx.close();
    }
    announce(db, server, vendorsAtStore(store));
  } catch {
    return failed();
  }
  return page('Connected. Consign can now read this store’s sales, and never changes anything in Square. You can close this page.', 200, clear);
}

// What a store's register shows Consign, in one shape for Clover and Square, so sales sync and matching
// read the same thing whichever register a store has. Money is in cents (a sale's is its line total before
// discounts); `at` is milliseconds since 1970.
export type Register = {
  categories: { id: string; name: string }[];
  items: { id: string; name: string; sku: string; barcode: string; cents: number; categoryIds: string[] }[];
  sales: { orderId: string; at: number; itemId: string; name: string; qty: number; cents: number }[];
};

type SquareLocation = { id: string; name: string; status: string };
const isText = (v: unknown): v is string => typeof v === 'string' && !!v;
const isSquareLocation = (l: unknown): l is SquareLocation =>
  typeof l === 'object' && l !== null && 'id' in l && isKey(l.id) && 'name' in l && isText(l.name) && !!l.name.trim() && 'status' in l && typeof l.status === 'string';
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const cloverHosts = () =>
  process.env.CLOVER_ENV === 'sandbox'
    ? { www: 'https://sandbox.dev.clover.com', api: 'https://apisandbox.dev.clover.com' }
    : { www: 'https://www.clover.com', api: 'https://api.clover.com' };
type CloverToken = { access_token: string; refresh_token: string; access_token_expiration: number };
const isCloverToken = (t: Record<string, unknown>): t is CloverToken =>
  typeof t.access_token === 'string' && !!t.access_token && typeof t.refresh_token === 'string' && !!t.refresh_token && Number.isSafeInteger(t.access_token_expiration);
const saveClover = async (db: Client, key: string, merchantId: string, t: CloverToken, store: string | null = null) =>
  db.batch(
    [
      {
        sql: `INSERT INTO clover_connections (merchant_id, access_token, refresh_token, expires_at, connected_at, store_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
              ON CONFLICT (merchant_id) DO UPDATE SET access_token = ?2, refresh_token = ?3, expires_at = ?4, connected_at = ?5, store_id = coalesce(?6, store_id)`,
        args: [merchantId, await seal(key, t.access_token), await seal(key, t.refresh_token), t.access_token_expiration, Date.now(), store],
      },
      ...(store === null
        ? []
        : [
            {
              sql: "UPDATE to_confirm SET items = NULL, version = version + 1 WHERE store_id IN (SELECT id FROM stores WHERE register = 'clover' AND register_merchant_id = ?1 AND id != ?2)",
              args: [merchantId, store],
            },
            {
              sql: `UPDATE stores SET register = CASE WHEN id = ?2 THEN 'clover' END, register_merchant_id = CASE WHEN id = ?2 THEN ?1 END, register_location_id = NULL
                    WHERE id = ?2 OR (register = 'clover' AND register_merchant_id = ?1)`,
              args: [merchantId, store],
            },
            ...answerRequests(store),
          ]),
    ],
    'write',
  );
const answerRequests = (store: string) => [
  { sql: `INSERT OR IGNORE INTO org_stores SELECT org_id, store_id FROM store_requests WHERE store_id = ? AND ${OPEN}`, args: [store] },
  { sql: `UPDATE store_requests SET status = 'connected' WHERE store_id = ? AND ${OPEN}`, args: [store] },
  { sql: 'UPDATE to_confirm SET items = NULL, version = version + 1 WHERE store_id = ?', args: [store] },
];
const cloverPost = async (path: string, body: Record<string, string>) => {
  const res = await fetch(cloverHosts().api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t: Record<string, unknown> = await res.json().catch(() => ({}));
  return res.ok && isCloverToken(t) ? t : undefined;
};

// Clover OAuth (v2, expiring tokens): /clover/connect?link=… is the approve link, which the admin makes for one store,
// and /clover/callback its Site URL. No team code, because the store owner opens them. Read-only is set on the
// Clover app itself (Merchant, Inventory and Orders: Read), not in this link.
async function clover(req: Request, path: string, db: Client, server: Server): Promise<Response> {
  const signing = server.auth.options.secret;
  const [appId, secret, key] = [process.env.CLOVER_APP_ID, process.env.CLOVER_APP_SECRET, tokenEncryptionKey()];
  if (!appId || !secret || !key) return page('Clover isn’t set up on this server yet.', 500);
  const q = new URL(req.url).searchParams;
  if (path === '/clover/connect') {
    const link = q.get('link');
    if (!(await linkedStore(db, signing, link))) return page(NO_LINK, 400);
    const state = crypto.randomUUID();
    const to = `${cloverHosts().www}/oauth/v2/authorize?${new URLSearchParams({ client_id: appId, response_type: 'code', state })}`;
    return new Response(null, { status: 302, headers: { location: to, 'set-cookie': `clover_state=${state}.${link}; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Lax` } });
  }
  const clear = { 'set-cookie': 'clover_state=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax' };
  if (q.get('error')) return page('Clover access wasn’t approved, so nothing was connected. You can close this page.', 200, clear);
  const { state, link } = stateCookie(req, 'clover_state');
  const [code, merchantId] = [q.get('code'), q.get('merchant_id')];
  const expired = () => page('This approval link expired. Open the approve link again.', 400, clear);
  // The state cookie ties the code to the browser that opened the link (CSRF).
  if (!code || !isKey(merchantId) || !state || q.get('state') !== state) return expired();
  const failed = () => page('Clover didn’t accept the approval. Open the approve link again.', 502, clear);
  try {
    const store = await linkedStore(db, signing, link);
    if (!store) return expired();
    const t = await cloverPost('/oauth/v2/token', { client_id: appId, client_secret: secret, code });
    if (!t) return failed();
    // merchant_id is only a URL parameter: keep the token under it only if the token opens that merchant.
    const m = await fetch(`${cloverHosts().api}/v3/merchants/${merchantId}`, { headers: { authorization: `Bearer ${t.access_token}` } });
    if (!m.ok) return failed();
    // Approving again replaces the tokens.
    await saveClover(db, key, merchantId, t, store);
    announce(db, server, vendorsAtStore(store));
  } catch {
    return failed();
  }
  return page('Connected. Consign can now read this store’s items and sales, and never changes anything in Clover. You can close this page.', 200, clear);
}

// A merchant's access token, refreshed first when it expires within a minute; undefined when not connected.
async function cloverToken(db: Client, merchantId: string): Promise<string | undefined> {
  const key = tokenEncryptionKey();
  if (!key) throw new Error('TOKEN_ENCRYPTION_KEY is not set on the server');
  const read = async () => (await db.execute({ sql: 'SELECT access_token, refresh_token, expires_at FROM clover_connections WHERE merchant_id = ?', args: [merchantId] })).rows[0];
  const fresh = (r: Record<string, unknown>) => Number(r.expires_at) === 0 || Number(r.expires_at) * 1000 > Date.now() + 60_000;
  const row = await read();
  if (!row) return undefined;
  if (fresh(row)) return unseal(key, String(row.access_token));
  const t = await cloverPost('/oauth/v2/refresh', { client_id: process.env.CLOVER_APP_ID ?? '', refresh_token: await unseal(key, String(row.refresh_token)) });
  if (t) {
    await saveClover(db, key, merchantId, t);
    return t.access_token;
  }
  for (let tries = 0; tries < 10; tries++) {
    await new Promise((r) => setTimeout(r, 300));
    const saved = await read();
    if (saved && fresh(saved)) return unseal(key, String(saved.access_token));
  }
  throw new Error('Clover refused the refresh token');
}

// Clover's JSON, read field by field below.
type Json = any;
async function cloverGet(token: string, path: string) {
  const url = cloverHosts().api + path;
  let res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  // Clover caps requests per token (the sandbox answers 429 to even three at once): wait and retry.
  for (let wait = 1000; res.status === 429 && wait <= 4000; wait *= 2) {
    await new Promise((r) => setTimeout(r, wait));
    res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  }
  return res;
}
// Every page of a Clover list (1000 a page, its most).
async function cloverAll(token: string, path: string): Promise<Json[]> {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const res = await cloverGet(token, `${path}${path.includes('?') ? '&' : '?'}limit=1000&offset=${offset}`);
    if (!res.ok) throw new Error(`Clover answered ${res.status} for ${path}`);
    const elements: Json[] = (await res.json()).elements ?? [];
    out.push(...elements);
    if (elements.length < 1000) return out;
  }
}

// A Clover merchant's categories, items and the last `days` of sales.
// shortcut: sales are paid orders' (`locked`) line items, less refunded ones; exchanges and discounts are left to sales sync.
async function readClover(token: string, merchantId: string, days: number): Promise<Register> {
  const since = Date.now() - days * 86_400_000;
  // One request at a time, for Clover's per-token limit.
  const catalog = await cloverCatalog(token, merchantId);
  const orders = await cloverAll(token, `/v3/merchants/${merchantId}/orders?${new URLSearchParams({ filter: `createdTime>=${since}`, expand: 'lineItems' })}`);
  return {
    ...catalog,
    // A line item is one of its item, or `unitQty` thousandths of a unit for an item sold by weight or measure.
    sales: orders
      .filter((o) => o.state === 'locked')
      .flatMap((o) =>
        (o.lineItems?.elements ?? [])
          .filter((l: Json) => !l.refunded)
          .map((l: Json) => {
            const qty = l.unitQty ? l.unitQty / 1000 : 1;
            return { orderId: o.id, at: o.createdTime, itemId: l.item?.id ?? '', name: l.name ?? '', qty, cents: Math.round((l.price ?? 0) * qty) };
          }),
      ),
  };
}

async function cloverCatalog(token: string, merchantId: string): Promise<Pick<Register, 'categories' | 'items'>> {
  const m = `/v3/merchants/${merchantId}`;
  const categories = await cloverAll(token, `${m}/categories`);
  const items = await cloverAll(token, `${m}/items?expand=categories`);
  return {
    categories: categories.map((c) => ({ id: String(c.id), name: String(c.name ?? '') })),
    items: items.map((i) => ({
      id: String(i.id),
      name: String(i.name ?? ''),
      sku: String(i.sku ?? ''),
      barcode: String(i.code ?? ''),
      cents: Number(i.price ?? 0),
      categoryIds: (i.categories?.elements ?? []).map((c: Json) => String(c.id)),
    })),
  };
}

const squareHost = () => (process.env.SQUARE_ENV === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com');

async function squareToken(db: Client, merchantId: string) {
  const row = (await db.execute({ sql: 'SELECT access_token, refresh_token, expires_at FROM square_connections WHERE merchant_id = ?', args: [merchantId] })).rows[0];
  if (!row) return undefined;
  const key = tokenEncryptionKey();
  if (!key) throw new Error('TOKEN_ENCRYPTION_KEY is not set on the server');
  if (Date.parse(String(row.expires_at)) > Date.now() + 86_400_000) return unseal(key, String(row.access_token));
  const res = await fetch(`${squareHost()}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.SQUARE_APP_ID ?? '',
      client_secret: process.env.SQUARE_APP_SECRET ?? '',
      grant_type: 'refresh_token',
      refresh_token: await unseal(key, String(row.refresh_token)),
    }),
  });
  const t: Record<string, unknown> = await res.json().catch(() => ({}));
  const { access_token: access, refresh_token: refresh, expires_at: expires } = t;
  if (!res.ok || !isText(access) || !isText(refresh) || !isText(expires)) throw new Error('Square refused the refresh token');
  await db.execute({
    sql: 'UPDATE square_connections SET access_token = ?2, refresh_token = ?3, expires_at = ?4 WHERE merchant_id = ?1',
    args: [merchantId, await seal(key, access), await seal(key, refresh), expires],
  });
  return access;
}

type CatalogItem = { id: string; name: string; categories: string[] };
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const records = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);
const atLocation = (o: Record<string, unknown>, location: string) => {
  const ids = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  return o.present_at_all_locations === false ? ids(o.present_at_location_ids).includes(location) : !ids(o.absent_at_location_ids).includes(location);
};

async function readSquareCatalog(token: string, location: string): Promise<CatalogItem[]> {
  const objects: Record<string, unknown>[] = [];
  for (let cursor = ''; ; ) {
    const res = await fetch(`${squareHost()}/v2/catalog/list?${new URLSearchParams({ types: 'ITEM,CATEGORY', ...(cursor && { cursor }) })}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`Square answered ${res.status} for its catalog`);
    const body: unknown = await res.json();
    if (!isRecord(body)) throw new Error('Square sent an invalid catalog');
    objects.push(...records(body.objects));
    if (typeof body.cursor !== 'string' || !body.cursor) break;
    cursor = body.cursor;
  }
  const categories = new Map(
    objects.filter((o) => o.type === 'CATEGORY' && isRecord(o.category_data)).map((o) => [String(o.id), String(isRecord(o.category_data) ? o.category_data.name ?? '' : '')]),
  );
  return objects
    .filter((o) => o.type === 'ITEM' && o.is_deleted !== true && atLocation(o, location))
    .flatMap((o) => {
      const data = isRecord(o.item_data) ? o.item_data : {};
      const named = [...records(data.categories).map((c) => String(c.id)), ...(isRecord(data.reporting_category) ? [String(data.reporting_category.id)] : [])]
        .map((id) => categories.get(id) ?? '')
        .filter(Boolean);
      const variations = records(data.variations).filter((v) => v.is_deleted !== true);
      return variations
        .filter((v) => atLocation(v, location))
        .map((v) => {
          const variation = isRecord(v.item_variation_data) ? String(v.item_variation_data.name ?? '') : '';
          const name = String(data.name ?? '');
          return { id: String(v.id), name: variations.length > 1 && variation ? `${name}, ${variation}` : name, categories: named };
        });
    });
}

async function storeCatalog(db: Client, store: string): Promise<CatalogItem[] | undefined> {
  const row = (await db.execute({ sql: 'SELECT register, register_merchant_id, register_location_id FROM stores WHERE id = ?', args: [store] })).rows[0];
  const merchant = row?.register_merchant_id;
  if (!row || typeof merchant !== 'string') return undefined;
  if (row.register === 'square') {
    const location = row.register_location_id;
    if (typeof location !== 'string') return undefined;
    const token = await squareToken(db, merchant);
    return token === undefined ? undefined : readSquareCatalog(token, location);
  }
  if (row.register !== 'clover') return undefined;
  const token = await cloverToken(db, merchant);
  if (token === undefined) return undefined;
  const { categories, items } = await cloverCatalog(token, merchant);
  const named = new Map(categories.map((c) => [c.id, c.name]));
  return items.map((i) => ({ id: i.id, name: i.name, categories: i.categoryIds.map((c) => named.get(c) ?? '').filter(Boolean) }));
}

type Sale = { id: string; itemId: string; qty: number; cents: number; at: number; of?: string };
function salesWrites(store: string, sales: Sale[]): InStatement[] {
  const mapped = '(SELECT product_id FROM register_items WHERE store_id = ?1 AND item_id = ?2)';
  const sold = '(SELECT product_id FROM sales WHERE id = ?7)';
  const lowered = '(SELECT product_id FROM stock_changes WHERE id = ?7)';
  const sells = (product: string) => `EXISTS (SELECT 1 FROM products p JOIN org_stores l ON l.org_id = p.org_id AND l.store_id = ?1 WHERE p.id = ${product})`;
  const once = 'NOT EXISTS (SELECT 1 FROM stock_changes WHERE id = ?3)';
  const now = Date.now();
  const count = (product: string) => `coalesce((SELECT count FROM stock WHERE store_id = ?1 AND product_id = ${product}), 0)`;
  const undone = 'coalesce((SELECT sum(c.delta) FROM stock_changes c JOIN sales s ON s.id = c.id WHERE s.of = ?7), 0)';
  const reversed = (cancels: boolean) => `coalesce((SELECT -sum(quantity) FROM sales WHERE of = ?7 AND id ${cancels ? '' : 'NOT '}LIKE '%:cancel:%'), 0)`;
  const [cancelled, returned] = [reversed(true), reversed(false)];
  const share = (s: Sale) =>
    s.id.includes(':cancel:') ? `max(${cancelled} + ?4, ${returned}) - max(${cancelled}, ${returned})` : `max(${cancelled}, ${returned} + ?4) - max(${cancelled}, ${returned})`;
  return sales
    .filter((s) => Number.isInteger(s.qty) && s.qty !== 0)
    .flatMap((s) => {
      const { product, when, delta, recorded } =
        s.of === undefined
          ? { product: mapped, when: `${sells(mapped)} AND EXISTS (SELECT 1 FROM register_items WHERE store_id = ?1 AND item_id = ?2 AND confirmed_at <= ?6)`, delta: `max(?4, -${count(mapped)})`, recorded: mapped }
          : {
              product: lowered,
              when: sells(lowered),
              delta: `max(0, min(${share(s)}, -(SELECT delta FROM stock_changes WHERE id = ?7) - ${undone}, ?5 - ${count(lowered)}))`,
              recorded: `coalesce(${sold}, ${mapped})`,
            };
      const args = [store, s.itemId, s.id, -s.qty, MAX_COUNT, s.at, s.of ?? ''];
      return [
        { sql: `INSERT INTO stock_changes SELECT ?3, ?1, ${product}, ${delta}, ${now} WHERE ${when} AND ${once}`, args },
        { sql: `INSERT INTO stock SELECT ?1, product_id, max(0, delta) FROM stock_changes WHERE id = ?3 AND changes() > 0 ON CONFLICT DO UPDATE SET count = count + (SELECT delta FROM stock_changes WHERE id = ?3)`, args: [store, '', s.id] },
        { sql: `INSERT OR IGNORE INTO sales SELECT ?3, ?1, ${recorded}, -?4, ?8, ?6, nullif(?7, ''), CASE WHEN EXISTS (SELECT 1 FROM sales WHERE id = ?7) THEN (SELECT org_id FROM sales WHERE id = ?7) ELSE (SELECT org_id FROM products WHERE id = ${recorded}) END WHERE ${sells(recorded)} OR EXISTS (SELECT 1 FROM sales WHERE id = ?7)`, args: [...args, s.cents] },
      ];
    });
}

async function applyOrder(db: Client, key: string, revision: number, writes: (tx: Transaction) => Promise<InStatement[]>) {
  const tx = await db.transaction('write');
  try {
    const seen = (await tx.execute({ sql: 'SELECT revision FROM register_orders WHERE id = ?', args: [key] })).rows[0];
    if (seen && Number(seen.revision) > revision) return;
    await tx.batch([...(await writes(tx)), { sql: 'INSERT INTO register_orders VALUES (?1, ?2) ON CONFLICT DO UPDATE SET revision = ?2', args: [key, revision] }]);
    await tx.commit();
  } finally {
    tx.close();
  }
}

async function squareWebhook(req: Request, db: Client): Promise<Response> {
  const key = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  if (!key) return new Response('Square webhooks aren’t set up on this server.', { status: 500 });
  const body = await req.text();
  const url = new URL(req.url);
  const [host, proto] = [req.headers.get('x-forwarded-host'), req.headers.get('x-forwarded-proto')];
  const signed = host ? `${proto ?? 'https'}://${host}${url.pathname}${url.search}` : req.url;
  const expected = createHmac('sha256', key).update(signed + body).digest('base64');
  if (!timingSafeEqual(sha(req.headers.get('x-square-hmacsha256-signature') ?? ''), sha(expected))) return new Response(null, { status: 403 });
  const event: unknown = (() => { try { return JSON.parse(body); } catch { return null; } })();
  if (!isRecord(event) || !isKey(event.merchant_id) || typeof event.type !== 'string' || !event.type.startsWith('order.') || !isRecord(event.data) || !isText(event.data.id)) return new Response(null);
  const merchant = event.merchant_id;
  try {
    const token = await squareToken(db, merchant);
    if (token !== undefined) await recordSquareOrder(db, token, merchant, event.data.id, true);
  } catch {
    return new Response(null, { status: 500 });
  }
  return new Response(null);
}

async function recordSquareOrder(db: Client, token: string, merchant: string, orderId: string, withSources: boolean): Promise<void> {
  const res = await fetch(`${squareHost()}/v2/orders/${encodeURIComponent(orderId)}`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Square answered ${res.status} for an order`);
  const answer: unknown = await res.json();
  const order = isRecord(answer) && isRecord(answer.order) ? answer.order : {};
  const tenders = records(order.tenders);
  const due = isRecord(order.net_amount_due_money) ? order.net_amount_due_money.amount : undefined;
  const sold = order.state === 'COMPLETED' || (order.state === 'OPEN' && tenders.length > 0 && due === 0);
  if (!sold || typeof order.location_id !== 'string') return;
  const stores = new Map(
    (await db.execute({ sql: "SELECT register_location_id AS location, id FROM stores WHERE register = 'square' AND register_merchant_id = ? AND register_location_id IS NOT NULL", args: [merchant] })).rows.map((r) => [
      String(r.location),
      String(r.id),
    ]),
  );
  const store = stores.get(order.location_id);
  if (store === undefined) return;
  const returns = records(order.returns);
  const sources = [...new Set(returns.map((r) => r.source_order_id).filter(isText))].filter((o) => o !== orderId);
  if (withSources) for (const source of sources) await recordSquareOrder(db, token, merchant, source, false);
  const time = (v: unknown) => Date.parse(String(v ?? '')) || 0;
  const at = Math.max(...tenders.map((t) => time(t.created_at)), 0) || time(order.closed_at) || Date.now();
  const cents = (m: unknown) => (isRecord(m) ? Number(m.amount ?? 0) : 0);
  const line = (l: Record<string, unknown>, sign: number, money: unknown): Sale => ({
    id: `sq:${orderId}:${String(l.uid)}`,
    itemId: isText(l.catalog_object_id) ? l.catalog_object_id : '',
    qty: sign * Number(l.quantity),
    cents: sign * cents(money),
    at,
  });
  const returned = returns.flatMap((r) =>
    records(r.return_line_items)
      .filter((l) => isText(l.uid))
      .map((l) => ({
        ...line(l, -1, l.gross_return_money),
        of: isText(r.source_order_id) && isText(l.source_line_item_uid) ? `sq:${r.source_order_id}:${l.source_line_item_uid}` : 'none',
      })),
  );
  const shelvedAt = await squareReturnLocations(token, order, returned.map((r) => r.itemId).filter(isText));
  const unshelved = returned.some((r) => isText(r.itemId) && !shelvedAt.has(r.itemId));
  if (unshelved && records(order.refunds).length && Date.now() - (time(order.closed_at) || time(order.updated_at) || time(order.created_at)) < 3_600_000) throw new Error('Square hasn’t recorded where the return was shelved yet');
  const sales = new Map(
    records(order.line_items)
      .filter((l) => isText(l.catalog_object_id) && isText(l.uid))
      .map((l): [string, Sale] => [String(l.uid), line(l, 1, l.gross_sales_money)]),
  );
  const cancelledAt = time(order.updated_at) || at;
  const cancelled = records(order.fulfillments)
    .filter((f) => (f.state === 'CANCELED' || f.state === 'FAILED') && isText(f.uid))
    .flatMap((f) => {
      const entries = new Map<string, number>();
      if (f.line_item_application === 'ENTRY_LIST') for (const e of records(f.entries)) entries.set(String(e.line_item_uid), (entries.get(String(e.line_item_uid)) ?? 0) + Number(e.quantity));
      else for (const [uid, sale] of sales) entries.set(uid, sale.qty);
      return [...entries].flatMap(([uid, qty]) => {
        const sale = sales.get(uid);
        return sale ? [{ ...sale, id: `${sale.id}:cancel:${String(f.uid)}`, qty: -qty, cents: -Math.round((sale.cents * qty) / sale.qty), at: cancelledAt, of: sale.id }] : [];
      });
    });
  await applyOrder(db, `sq:${orderId}`, time(order.updated_at), async () => [
    ...returned.flatMap((r) => {
      const location = shelvedAt.get(r.itemId);
      const at = location === undefined ? store : stores.get(location);
      return at === undefined ? [] : salesWrites(at, [r]);
    }),
    ...salesWrites(store, [...sales.values()]),
    ...salesWrites(store, cancelled),
  ]);
}

async function squareReturnLocations(token: string, order: Record<string, unknown>, items: string[]): Promise<Map<string, string>> {
  const refunds = new Set(records(order.refunds).map((r) => r.id).filter(isText));
  const located = new Map<string, string>();
  if (!refunds.size || !items.length) return located;
  const since = Date.parse(String(order.created_at ?? ''));
  let cursor: string | undefined;
  do {
    const res = await fetch(`${squareHost()}/v2/inventory/changes/batch-retrieve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ catalog_object_ids: [...new Set(items)], types: ['ADJUSTMENT'], ...(since && { updated_after: new Date(since - 86_400_000).toISOString() }), cursor }),
    });
    if (!res.ok) throw new Error(`Square answered ${res.status} for inventory changes`);
    const page: unknown = await res.json();
    if (!isRecord(page)) break;
    for (const change of records(page.changes)) {
      const a = change.adjustment;
      if (!isRecord(a) || !isText(a.refund_id) || !refunds.has(a.refund_id) || !isText(a.catalog_object_id)) continue;
      const shelf = a.to_location_id ?? a.location_id;
      if (isText(shelf)) located.set(a.catalog_object_id, shelf);
    }
    cursor = isText(page.cursor) ? page.cursor : undefined;
  } while (cursor);
  return located;
}

const CLOVER_PAID = ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'CREDITED'];
async function cloverWebhook(req: Request, db: Client): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  if (!isRecord(body)) return new Response(null, { status: 400 });
  if (typeof body.verificationCode === 'string' && !('merchants' in body)) {
    console.log(`Clover webhook verification code: ${body.verificationCode}`);
    return new Response(null);
  }
  const code = process.env.CLOVER_WEBHOOK_AUTH_CODE;
  if (!code) return new Response('Clover webhooks aren’t set up on this server.', { status: 500 });
  if (!timingSafeEqual(sha(req.headers.get('x-clover-auth') ?? ''), sha(code))) return new Response(null, { status: 401 });
  const merchants = isRecord(body.merchants) ? Object.entries(body.merchants) : [];
  try {
    for (const [merchant, updates] of merchants) {
      const orderIds = [...new Set(records(updates).map((u) => String(u.objectId)).filter((o) => o.startsWith('O:')).map((o) => o.slice(2)))].filter(isKey);
      if (!isKey(merchant) || !orderIds.length) continue;
      const store = (await db.execute({ sql: "SELECT id FROM stores WHERE register = 'clover' AND register_merchant_id = ?", args: [merchant] })).rows[0];
      if (!store) continue;
      const token = await cloverToken(db, merchant);
      if (token === undefined) continue;
      for (const orderId of orderIds) await reconcileCloverOrder(db, token, merchant, String(store.id), orderId);
    }
  } catch {
    return new Response(null, { status: 500 });
  }
  return new Response(null);
}

async function reconcileCloverOrder(db: Client, token: string, merchant: string, store: string, orderId: string): Promise<void> {
  const path = `/v3/merchants/${merchant}/orders/${orderId}`;
  const res = await cloverGet(token, `${path}?expand=refunds`);
  if (!res.ok && res.status !== 404) throw new Error(`Clover answered ${res.status} for an order`);
  const found: unknown = res.ok ? await res.json() : {};
  const order = isRecord(found) ? found : {};
  const payments = res.ok ? records(await cloverAll(token, `${path}/payments`)) : [];
  const lines = res.ok ? await cloverAll(token, `${path}/line_items?expand=payments`) : [];
  const times = (list: Record<string, unknown>[], ok: (p: Record<string, unknown>) => boolean) =>
    list.filter(ok).map((p) => Number(p.clientCreatedTime ?? p.createdTime)).filter((t) => t > 0);
  const elements = (v: unknown) => records(isRecord(v) ? v.elements : v);
  const succeeded = (p: Record<string, unknown>) => p.result === 'SUCCESS';
  const paidAt = Math.min(...times(payments, succeeded));
  const paid = order.testMode !== true && CLOVER_PAID.includes(String(order.paymentState)) && Number.isFinite(paidAt);
  const coveredAt = (l: Record<string, unknown>) => {
    const by = new Set(elements(l.payments).map((p) => p.id));
    return Math.max(...times(payments, (p) => succeeded(p) && by.has(p.id)));
  };
  const refundedAt = Math.max(paidAt, ...times(elements(order.refunds), () => true));
  const changedAt = Number(order.modifiedTime) || Date.now();
  const undone = order.paymentState === 'REFUNDED' || order.paymentState === 'CREDITED';
  if (res.ok) {
    const again = await cloverGet(token, path);
    const now: unknown = again.ok ? await again.json() : null;
    if (!isRecord(now) || now.modifiedTime !== order.modifiedTime) throw new Error('The Clover order changed while it was read');
  }
  const prefix = `cl:${orderId}:`;
  await applyOrder(db, `cl:${orderId}`, res.ok ? Number(order.modifiedTime) || 0 : Date.now(), async (tx) => {
    const rows = (await tx.execute({ sql: 'SELECT id, quantity, price_cents FROM sales WHERE store_id = ? AND id > ? AND id < ?', args: [store, prefix, `cl:${orderId};`] })).rows;
    const recorded = new Map(rows.map((r) => [String(r.id), { qty: Number(r.quantity), cents: Number(r.price_cents) }]));
    const saleId = (line: string, generation: number) => `${prefix}${line}${generation ? `:${generation}` : ''}`;
    const latest = (line: string) => {
      let generation = 0;
      while (recorded.has(saleId(line, generation + 1))) generation++;
      return { generation, live: !recorded.has(`${saleId(line, generation)}:refund`) };
    };
    const reversal = (s: Sale, at: number): Sale => ({ ...s, id: `${s.id}:refund`, qty: -s.qty, cents: -s.cents, at, of: s.id });
    const current = records(lines).filter((l) => isKey(l.id) && isRecord(l.item) && isKey(l.item.id));
    const listed = new Set(current.map((l) => String(l.id)));
    const gone = [...new Set(rows.map((r) => String(r.id).slice(prefix.length).split(':')[0] ?? ''))]
      .filter((line) => !listed.has(line) && recorded.has(saleId(line, 0)))
      .flatMap((line) => {
        const { generation, live } = latest(line);
        const sold = recorded.get(saleId(line, generation));
        return live && sold ? [reversal({ id: saleId(line, generation), itemId: '', qty: sold.qty, cents: sold.cents, at: changedAt }, changedAt)] : [];
      });
    const changes = current.flatMap((l) => {
      const line = String(l.id);
      const qty = typeof l.unitQty === 'number' && l.unitQty > 0 ? l.unitQty / 1000 : 1;
      const covered = coveredAt(l);
      const sale = (generation: number): Sale => ({
        id: saleId(line, generation),
        itemId: String(isRecord(l.item) ? l.item.id : ''),
        qty,
        cents: Math.round(Number(l.price ?? 0) * qty),
        at: Math.max(Number.isFinite(covered) ? covered : paidAt, Number(l.createdTime) || 0),
      });
      const sells = paid && !(l.refunded === true || l.exchanged === true || undone);
      if (!recorded.has(sale(0).id)) {
        if (!paid) return [];
        return sells ? [{ first: false, sale: sale(0) }] : [{ first: true, sale: sale(0) }, { first: true, sale: reversal(sale(0), refundedAt) }];
      }
      const { generation, live } = latest(line);
      if (live && !sells) return [{ first: true, sale: reversal(sale(generation), paid ? refundedAt : changedAt) }];
      if (!live && sells) return [{ first: false, sale: sale(generation + 1) }];
      return [];
    });
    return salesWrites(store, [...gone, ...changes.filter((c) => c.first).map((c) => c.sale), ...changes.filter((c) => !c.first).map((c) => c.sale)]);
  });
}

const tidy = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const sqlLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const namesAt = async (db: Client, org: string, store: string) =>
  new Set(
    (
      await db.execute({
        sql: "SELECT name FROM organization WHERE id = ?1 UNION ALL SELECT name FROM name_requests WHERE org_id = ?1 AND store_id = ?2 AND status = 'approved'",
        args: [org, store],
      })
    ).rows.map((r) => tidy(String(r.name))),
  );
const isChecked = async (db: Client, org: string) => !(await db.execute({ sql: 'SELECT 1 FROM name_checks WHERE org_id = ?', args: [org] })).rows.length;

const countVersion = async (db: Client, org: string, store: string) =>
  Number(
    (
      await db.execute({
        sql: 'INSERT INTO to_confirm (org_id, store_id, items) VALUES (?, ?, NULL) ON CONFLICT DO UPDATE SET version = version RETURNING version',
        args: [org, store],
      })
    ).rows[0]?.version ?? 0,
  );

const CLAIM_MS = 600_000;
const RESEND_KEEPS_MS = 23 * 3_600_000;
const toRecount = (cutoff: number) =>
  `NOT EXISTS (SELECT 1 FROM to_confirm c WHERE c.org_id = l.org_id AND c.store_id = l.store_id AND c.items IS NOT NULL
     AND NOT (c.items > 0 AND c.told_at IS NULL AND (c.claim IS NULL OR c.claimed_at < ${cutoff})))`;

async function countToConfirm(db: Client, org: string, store: string, m: Matched, seen: number, mail?: Mail) {
  const ids = JSON.stringify(m.state === 'ready' ? m.items.map((i) => i.id) : []);
  const open = '(SELECT count(*) FROM json_each(?3) j WHERE NOT EXISTS (SELECT 1 FROM register_items r WHERE r.store_id = ?2 AND r.item_id = j.value))';
  const linked = 'EXISTS (SELECT 1 FROM org_stores WHERE org_id = ?1 AND store_id = ?2)';
  const [claim, now] = [crypto.randomUUID(), Date.now()];
  const unclaimed = `told_at IS NULL AND (claim IS NULL OR claimed_at < ?4 - ${CLAIM_MS}) AND ${linked}`;
  let counted: boolean | undefined;
  let [firstTry, mailed] = [false, false];
  try {
    const [wrote, told, still] = await db.batch(
      [
        {
          sql: `INSERT INTO to_confirm (org_id, store_id, items, version) SELECT ?1, ?2, ${open}, ?4 + 1 WHERE ${linked}
                ON CONFLICT DO UPDATE SET items = excluded.items, version = excluded.version WHERE to_confirm.version = ?4`,
          args: [org, store, ids, seen],
        },
        mail
          ? { sql: `UPDATE to_confirm SET claim = ?3, claimed_at = ?4 WHERE org_id = ?1 AND store_id = ?2 AND items > 0 AND ${unclaimed} RETURNING items`, args: [org, store, claim, now] }
          : { sql: `UPDATE to_confirm SET told_at = ?3 WHERE org_id = ?1 AND store_id = ?2 AND items > 0 AND told_at IS NULL AND changes() > 0 AND ${linked}`, args: [org, store, now] },
        { sql: `SELECT asked_at FROM to_confirm WHERE org_id = ?1 AND store_id = ?2 AND ${linked}`, args: [org, store] },
      ],
      'write',
    );
    counted = wrote.rowsAffected > 0 || !still.rows.length;
    const items = Number(told.rows[0]?.items ?? 0);
    if (!mail || !items) return counted;
    const asked = still.rows[0]?.asked_at;
    if (asked !== null && asked !== undefined && Number(asked) < now - RESEND_KEEPS_MS) {
      await db.execute({ sql: 'UPDATE to_confirm SET told_at = ? WHERE org_id = ? AND store_id = ? AND claim = ?', args: [now, org, store, claim] });
      return counted;
    }
    const [people, named] = await db.batch(
      [
        { sql: 'SELECT u.email FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY u.email', args: [org] },
        { sql: 'SELECT name FROM stores WHERE id = ?', args: [store] },
      ],
      'read',
    );
    const [to, name] = [people.rows.map((r) => String(r.email)), String(named.rows[0]?.name ?? '')];
    if (!to.length || !name) throw new Error(`Nobody to tell that ${name || store} is synced`);
    const ready = items === 1 ? '1 product is' : `${items} products are`;
    firstTry = asked === null || asked === undefined;
    const due = await db.execute({
      sql: `UPDATE to_confirm SET asked_at = coalesce(asked_at, ?4) WHERE org_id = ?1 AND store_id = ?2 AND claim = ?3 AND items > 0 AND told_at IS NULL AND ${linked}`,
      args: [org, store, claim, Date.now()],
    });
    if (!due.rowsAffected) throw new Error(`${name} changed before its ready email went out`);
    mailed = true;
    await mail(to, `${name} is synced`, `${name} is synced. ${ready} ready to confirm.\n\nOpen ${name} in Consign’s Stores tab to add them.`, `ready/${org}/${store}`);
    await db.execute({ sql: 'UPDATE to_confirm SET told_at = ? WHERE org_id = ? AND store_id = ? AND claim = ?', args: [Date.now(), org, store, claim] });
    return counted;
  } catch (e) {
    const refused = firstTry && (!mailed || e instanceof Refused);
    await db
      .execute({
        sql: 'UPDATE to_confirm SET claim = iif(?1, claim, NULL), asked_at = iif(?2, NULL, asked_at) WHERE org_id = ?3 AND store_id = ?4 AND claim = ?5',
        args: [e instanceof Refused, refused, org, store, claim],
      })
      .catch(() => undefined);
    if (counted === undefined) throw e;
    console.error('Telling', org, 'that', store, 'is synced failed:', e);
    return counted;
  }
}

const announce = (db: Client, server: Server, vendorsAt: InStatement) =>
  server.later(async () => {
    const found = await db.execute(vendorsAt).catch((e) => console.error('Finding stores to count products to confirm at failed:', e));
    const recountLater = (org: string, store: string) => db.execute({ sql: 'UPDATE to_confirm SET items = NULL, version = version + 1 WHERE org_id = ? AND store_id = ?', args: [org, store] });
    const vendors = [];
    for (const r of found?.rows ?? []) {
      const [org, store] = [String(r.org_id), String(r.store_id)];
      const seen = await countVersion(db, org, store).catch((e) => console.error('Counting products to confirm at', store, 'failed:', e));
      if (seen !== undefined) vendors.push({ org, store, seen });
    }
    const catalogs = new Map<string, ReturnType<typeof storeCatalog>>();
    const read = (d: Client, store: string) => {
      const kept = catalogs.get(store) ?? storeCatalog(d, store);
      catalogs.set(store, kept);
      return kept;
    };
    for (const { org, store, seen } of vendors) {
      try {
        if ((await recount(db, org, store, seen, server.mail, read)).state === 'unreadable') await recountLater(org, store);
      } catch (e) {
        console.error('Counting products to confirm at', store, 'failed:', e);
        await recountLater(org, store).catch(() => undefined);
      }
    }
  });
async function recount(db: Client, org: string, store: string, seen: number, mail?: Mail, read = storeCatalog) {
  for (let tries = 1; ; tries++) {
    const m = await matched(db, org, store, read);
    if (m.state === 'unreadable' || (await countToConfirm(db, org, store, m, seen, mail))) return m;
    if (tries === 3) {
      await db.execute({ sql: 'UPDATE to_confirm SET items = NULL, version = version + 1 WHERE org_id = ? AND store_id = ?', args: [org, store] });
      return { state: 'unreadable', items: [], confirmed: new Map() };
    }
    [seen, read] = [await countVersion(db, org, store), storeCatalog];
  }
}
const vendorsAtStore = (store: string): InStatement => ({ sql: 'SELECT org_id, store_id FROM org_stores WHERE store_id = ?', args: [store] });

type Matched = { state: string; items: CatalogItem[]; confirmed: Map<string, string> };
async function matched(db: Client, org: string, store: string, read = storeCatalog): Promise<Matched> {
  if (!(await isChecked(db, org))) return { state: 'checking', items: [], confirmed: new Map() };
  const catalog = await read(db, store).catch(() => null);
  if (catalog === undefined) return { state: 'unsynced', items: [], confirmed: new Map() };
  if (catalog === null) return { state: 'unreadable', items: [], confirmed: new Map() };
  const names = await namesAt(db, org, store);
  const links = (await db.execute({ sql: 'SELECT item_id, product_id, org_id FROM register_items WHERE store_id = ?', args: [store] })).rows;
  const taken = new Set(links.filter((r) => r.org_id !== org).map((r) => String(r.item_id)));
  const items = catalog.filter((i) => !taken.has(i.id) && i.categories.some((c) => names.has(tidy(c))));
  const confirmed = new Map(links.filter((r) => r.org_id === org).map((r) => [String(r.item_id), String(r.product_id)]));
  return { state: 'ready', items, confirmed };
}

const isEmail = (v: unknown): v is string => typeof v === 'string' && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const REGISTERS = ['square', 'clover', 'lightspeed', 'other', 'unsure'];
const STATUSES = ['requested', 'link_sent', 'connected', 'declined', 'manual'];
const OPEN = "status IN ('requested', 'link_sent')";
const ADMIN_QUEUE = 'Only the admin can see and answer store requests.';
const isPhone = (v: string) => v.length <= 30 && /^\+?[\d\s().-]*$/.test(v) && (v.match(/\d/g) ?? []).length >= 7;
const CONNECTED_REGISTER = 's.register';
const INVITE_DAYS = 7;
const NO_INVITE = 'This invite link was already used or has expired. Ask for a new one.';
const invited = async (db: Client, id: unknown) => {
  if (!isKey(id)) return undefined;
  const row = (
    await db.execute({
      sql: "SELECT o.id, o.name FROM invitation i JOIN organization o ON o.id = i.organizationId WHERE i.id = ? AND i.email = '' AND i.status = 'pending' AND i.expiresAt > ?",
      args: [id, new Date().toISOString()],
    })
  ).rows[0];
  return row ? { id, org: String(row.id), name: String(row.name) } : undefined;
};
const exists = async (db: Client, table: 'organization' | 'stores', id: string) => (await db.execute({ sql: `SELECT 1 FROM ${table} WHERE id = ?`, args: [id] })).rows.length > 0;

async function orgs(db: Client, method: string, body: Record<string, unknown>, adminEmail: string, site: string, id?: string, sub?: string, subId?: string): Promise<Response> {
  const route = `${method}${id ? ' :id' : ''}${sub ? ` ${sub}` : ''}${subId ? ' :subId' : ''}`;
  if (id !== undefined && !isKey(id)) return send({ error: INVALID }, 400);
  if (subId !== undefined && !isKey(subId)) return send({ error: INVALID }, 400);
  switch (route) {
    case 'GET': {
      const [os, people, links, stores] = await db.batch(
        [
          'SELECT id, name FROM organization ORDER BY lower(name)',
          'SELECT m.id, m.organizationId, u.email, m.role FROM member m JOIN user u ON u.id = m.userId ORDER BY u.email',
          'SELECT org_id, store_id FROM org_stores ORDER BY store_id',
          'SELECT id, name FROM stores ORDER BY lower(name)',
        ],
        'read',
      );
      return send({
        orgs: os.rows.map((o) => ({
          id: String(o.id),
          name: String(o.name),
          people: people.rows.filter((m) => m.organizationId === o.id).map((m) => ({ id: String(m.id), email: String(m.email), role: String(m.role) })),
          stores: links.rows.filter((l) => l.org_id === o.id).map((l) => String(l.store_id)),
        })),
        stores: stores.rows.map((st) => ({ id: String(st.id), name: String(st.name) })),
      });
    }
    case 'POST': {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 100) return send({ error: 'Enter a name of up to 100 characters.' }, 400);
      const orgId = crypto.randomUUID();
      const res = await db.execute({
        sql: 'INSERT INTO organization (id, name, slug, createdAt) SELECT ?1, ?2, ?1, ?3 WHERE NOT EXISTS (SELECT 1 FROM organization WHERE lower(name) = lower(?2))',
        args: [orgId, name, new Date().toISOString()],
      });
      return res.rowsAffected ? send({ ok: true, id: orgId }, 201) : send({ error: taken(name) }, 409);
    }
    case 'POST :id people': {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const { role } = body;
      if (!isEmail(email) || (role !== 'owner' && role !== 'member')) return send({ error: 'Enter an email address and a role of owner or member.' }, 400);
      if (!id || !(await exists(db, 'organization', id))) return removed();
      const elsewhere = await db.execute({
        sql: 'SELECT o.name FROM member m JOIN user u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId WHERE u.email = ? AND m.organizationId != ? LIMIT 1',
        args: [email, id],
      });
      if (elsewhere.rows.length) return send({ error: `${email} already belongs to ${String(elsewhere.rows[0].name)}. Remove them there first.` }, 409);
      const now = new Date().toISOString();
      const [, updated, added] = await db.batch(
        [
          { sql: 'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, ?2, ?2, 1, ?3, ?3) ON CONFLICT (email) DO NOTHING', args: [crypto.randomUUID(), email, now] },
          { sql: 'UPDATE member SET role = ?3 WHERE organizationId = ?1 AND userId = (SELECT id FROM user WHERE email = ?2)', args: [id, email, role] },
          {
            sql: `INSERT INTO member (id, organizationId, userId, role, createdAt) SELECT ?1, ?2, u.id, ?4, ?5 FROM user u
                  WHERE u.email = ?3 AND NOT EXISTS (SELECT 1 FROM member m WHERE m.userId = u.id)`,
            args: [crypto.randomUUID(), id, email, role, now],
          },
        ],
        'write',
      );
      return updated.rowsAffected || added.rowsAffected ? send({ ok: true }) : send({ error: `${email} already belongs to another business. Remove them there first.` }, 409);
    }
    case 'DELETE :id people :subId': {
      const person = await db.execute({ sql: 'SELECT u.email FROM member m JOIN user u ON u.id = m.userId WHERE m.id = ? AND m.organizationId = ?', args: [subId ?? '', id ?? ''] });
      if (person.rows.length && String(person.rows[0].email) === adminEmail.toLowerCase()) return send({ error: 'You can’t remove yourself.' }, 400);
      await db.execute({ sql: 'DELETE FROM member WHERE id = ? AND organizationId = ?', args: [subId ?? '', id ?? ''] });
      return send({ ok: true });
    }
    case 'POST :id stores': {
      const storeId = keyOf(body.storeId);
      if (!storeId) return send({ error: INVALID }, 400);
      if (!id || !(await exists(db, 'organization', id)) || !(await exists(db, 'stores', storeId))) return removed();
      await db.execute({ sql: 'INSERT OR IGNORE INTO org_stores VALUES (?, ?)', args: [id, storeId] });
      return send({ ok: true });
    }
    case 'POST :id invite': {
      if (!id || !(await exists(db, 'organization', id))) return removed();
      const invite = crypto.randomUUID();
      const now = new Date();
      await db.execute({
        sql: "INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) SELECT ?1, ?2, '', 'member', 'pending', ?3, ?4, id FROM user WHERE email = ?5",
        args: [invite, id, new Date(now.getTime() + INVITE_DAYS * 86_400_000).toISOString(), now.toISOString(), adminEmail.toLowerCase()],
      });
      return send({ ok: true, id: invite, link: `${site}/join/${invite}` }, 201);
    }
    case 'DELETE :id stores :subId':
      await db.batch(
        [
          { sql: 'DELETE FROM org_stores WHERE org_id = ? AND store_id = ?', args: [id ?? '', subId ?? ''] },
          { sql: 'UPDATE to_confirm SET items = NULL, version = version + 1 WHERE org_id = ? AND store_id = ?', args: [id ?? '', subId ?? ''] },
        ],
        'write',
      );
      return send({ ok: true });
  }
  return send({ error: 'Not found.' }, 404);
}

const SIGNUPS_PER_MINUTE = 3;
const signupAllowed = async (db: Client, req: Request) => {
  const ip = req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? '';
  const now = Date.now();
  const rs = await db.execute({
    sql: `INSERT INTO rate_limit (id, key, count, lastRequest) VALUES (?1, ?2, 1, ?3)
          ON CONFLICT (key) DO UPDATE SET count = CASE WHEN lastRequest <= ?3 - 60000 THEN 1 ELSE count + 1 END,
            lastRequest = CASE WHEN lastRequest <= ?3 - 60000 THEN ?3 ELSE lastRequest END
          RETURNING count`,
    args: [crypto.randomUUID(), `signup:${ip}`, now],
  });
  return Number(rs.rows[0]?.count) <= SIGNUPS_PER_MINUTE;
};

async function signUp(req: Request, path: string, db: Client, server: Server): Promise<Response> {
  const json: unknown = await req.json().catch(() => null);
  const body: Record<string, unknown> = json !== null && typeof json === 'object' ? { ...json } : {};
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!isEmail(email)) return send({ error: 'Enter your email address.' }, 400);
  const joining = body.invite !== undefined && body.invite !== '';
  const invite = joining ? await invited(db, body.invite) : undefined;
  if (joining && !invite) return send({ error: NO_INVITE }, 404);
  const business = typeof body.business === 'string' ? body.business.trim() : '';
  if (!invite) {
    if (!business || business.length > 100) return send({ error: 'Enter your business’s name, up to 100 characters.' }, 400);
    const named = await db.execute({ sql: 'SELECT name FROM organization WHERE lower(name) = lower(?)', args: [business] });
    if (named.rows.length) return send({ error: `${String(named.rows[0].name)} is already in Consign. Ask its owner for an invite link.` }, 409);
  }
  const auth = (route: string, payload: Record<string, string>) => {
    const headers = new Headers(req.headers);
    headers.delete('content-length');
    return handle(new Request(new URL(`/auth/email-otp/${route}`, req.url), { method: 'POST', headers, body: JSON.stringify(payload) }), db, server);
  };
  const now = new Date().toISOString();
  if (path === '/signup/code') {
    if (!(await signupAllowed(db, req))) return send({ error: 'Too many tries. Wait a minute and try again.' }, 429);
    await db.execute({ sql: 'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, ?2, ?2, 0, ?3, ?3) ON CONFLICT (email) DO NOTHING', args: [crypto.randomUUID(), email, now] });
    return auth('send-verification-otp', { email, type: 'forget-password' });
  }
  const { otp, password } = body;
  if (typeof otp !== 'string' || typeof password !== 'string') return send({ error: INVALID }, 400);
  const checked = await auth('check-verification-otp', { email, type: 'forget-password', otp });
  if (!checked.ok) return checked;
  const org = invite?.org ?? crypto.randomUUID();
  const elsewhere = async () => {
    const rs = await db.execute({
      sql: 'SELECT o.name FROM member m JOIN user u ON u.id = m.userId JOIN organization o ON o.id = m.organizationId WHERE u.email = ? AND m.organizationId != ? LIMIT 1',
      args: [email, org],
    });
    return rs.rows.length ? send({ error: `${email} already has an account with ${String(rs.rows[0].name)}. Sign in instead.` }, 409) : undefined;
  };
  const taken = await elsewhere();
  if (taken) return taken;
  if (invite) {
    const claimed = await db.execute({
      sql: "UPDATE invitation SET status = 'accepted', email = ?2 WHERE id = ?1 AND email = '' AND status = 'pending' AND expiresAt > ?3",
      args: [invite.id, email, new Date().toISOString()],
    });
    if (!claimed.rowsAffected) return send({ error: NO_INVITE }, 404);
  }
  const release = async () => {
    if (invite) await db.execute({ sql: "UPDATE invitation SET status = 'pending', email = '' WHERE id = ? AND email = ? AND status = 'accepted'", args: [invite.id, email] });
  };
  const reset = await auth('reset-password', { email, otp, password });
  if (!reset.ok) {
    await release();
    return reset;
  }
  const added = await db.batch(
    [
      ...(invite
        ? []
        : [
            {
              sql: `INSERT INTO organization (id, name, slug, createdAt) SELECT ?1, ?2, ?1, ?3
                    WHERE NOT EXISTS (SELECT 1 FROM organization WHERE lower(name) = lower(?2))
                      AND NOT EXISTS (SELECT 1 FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ?4)`,
              args: [org, business, now, email],
            },
            { sql: 'INSERT OR IGNORE INTO name_checks (org_id, at) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM organization WHERE id = ?1)', args: [org, Date.now()] },
          ]),
      {
        sql: `INSERT INTO member (id, organizationId, userId, role, createdAt)
              SELECT ?1, ?2, u.id, CASE WHEN EXISTS (SELECT 1 FROM member WHERE organizationId = ?2) THEN 'member' ELSE 'owner' END, ?4 FROM user u
              WHERE u.email = ?3 AND EXISTS (SELECT 1 FROM organization WHERE id = ?2) AND NOT EXISTS (SELECT 1 FROM member m WHERE m.userId = u.id)`,
        args: [crypto.randomUUID(), org, email, now],
      },
    ],
    'write',
  ).then(() => true, () => false);
  const member = added ? await db.execute({ sql: 'SELECT 1 FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? AND m.organizationId = ?', args: [email, org] }) : undefined;
  if (member?.rows.length) return send({ ok: true });
  await release();
  if (!added) return send({ error: 'The server had a problem. Try again.' }, 500);
  return (await elsewhere()) ?? send({ error: `${business} is already in Consign. Ask its owner for an invite link.` }, 409);
}

export type Server = {
  auth: Auth;
  // The old shared code, still accepted from builds already on phones, as Off By One; unset turns it off.
  teamCode?: string;
  // The one person who sees every store's Clover data (and, later, the admin screen).
  adminEmail?: string;
  mail: Mail;
  later: (task: () => Promise<void>) => void;
  site?: string;
};

// Who sent a request: a session token from email sign-in, or the old team code. Both arrive as
// `Authorization: Bearer …`. A session acts for one organization the person belongs to.
type Who = { org: string; admin: boolean };
async function signedIn(req: Request, db: Client, { auth, teamCode, adminEmail }: Server): Promise<Who | undefined> {
  const given = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  if (teamCode && timingSafeEqual(sha(given), sha(teamCode))) return { org: OFF_BY_ONE, admin: false };
  if (!given) return undefined;
  const s = await auth.api.getSession({ headers: new Headers({ authorization: `Bearer ${given}` }) });
  if (!s) return undefined;
  // Checked on every request, so removing someone from a business takes effect at once.
  // shortcut: someone in several businesses acts for their chosen (active) one, else their first; add a switcher when vendors join a second.
  const m = await db.execute({
    sql: 'SELECT organizationId FROM member WHERE userId = ? ORDER BY organizationId = ? DESC, createdAt LIMIT 1',
    args: [s.user.id, s.session.activeOrganizationId ?? ''],
  });
  if (!m.rows.length) return undefined;
  return { org: String(m.rows[0].organizationId), admin: !!adminEmail && s.user.email === adminEmail.toLowerCase() };
}

export async function handle(req: Request, db: Client, server: Server): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  // Expo Hosting mounts the API at /api; the local server at the root.
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api(?=\/)/, '');
  const apiBase = `${url.origin}${path === url.pathname ? '' : '/api'}`;
  if (path === '/health') return new Response('ok');
  const signing = server.auth.options.secret;
  if (req.method === 'GET' && (path === '/square/connect' || path === '/square/callback')) return square(req, path, db, server);
  if (req.method === 'GET' && (path === '/clover/connect' || path === '/clover/callback')) return clover(req, path, db, server);
  if (req.method === 'POST' && path === '/square/webhook') return squareWebhook(req, db);
  if (req.method === 'POST' && path === '/clover/webhook') return cloverWebhook(req, db);
  if (req.method === 'POST' && (path === '/signup/code' || path === '/signup')) return signUp(req, path, db, server);
  if (req.method === 'GET' && path.startsWith('/invites/')) {
    const invite = await invited(db, path.slice('/invites/'.length));
    return invite ? send({ business: invite.name }) : send({ error: NO_INVITE }, 404);
  }
  // Sign-in, sign-out and account deletion: Better Auth's own endpoints, at the path it's configured for.
  // Without cookies either way: the bearer token is the only session, so no page can ride on one (CSRF).
  // One way in: a password. An emailed code only sets one (/auth/email-otp/reset-password).
  if (path === '/auth/sign-in/email-otp') return send({ error: 'Sign in with your password.' }, 404);
  if (path.startsWith('/auth/')) {
    const headers = new Headers(req.headers);
    headers.delete('cookie');
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
    // Deleting an account always takes its password, even on a session from the last hour.
    if (path === '/auth/delete-user') {
      const given = (() => { try { return JSON.parse(new TextDecoder().decode(body)).password; } catch { return undefined; } })();
      if (typeof given !== 'string' || !given) return send({ error: 'Enter your password to delete your account.', code: 'INVALID_PASSWORD' }, 400);
    }
    const res = await server.auth.handler(new Request(new URL(path + url.search, url.origin), { method: req.method, headers, body }));
    if (res.status === 429) return send({ error: 'Too many tries. Wait a minute and try again.', code: 'RATE_LIMITED' }, 429);
    const out = new Response(res.body, res);
    out.headers.delete('set-cookie');
    for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
    return out;
  }
  const who = await signedIn(req, db, server);
  // The same words as before, which builds already on phones look for.
  if (!who) return send({ error: 'Wrong team code.', reason: 'signed_out' }, 401);
  const { org } = who;

  const [, list, id, sub, subId] = path.split('/');
  const isList = list === 'products' || list === 'stores';
  // Such as `DELETE :list/:id` for DELETE /stores/4.
  const route = `${req.method} ${isList ? ':list' : list}${id ? '/:id' : ''}${sub ? `/${sub}` : ''}`;
  const json = req.method === 'POST' ? await req.json().catch(() => null) : null;
  const body = json !== null && typeof json === 'object' ? json : {};
  if (list === 'orgs') return who.admin ? orgs(db, req.method, body, server.adminEmail ?? '', server.site ?? url.origin, id, sub, subId) : send({ error: 'Only the admin can manage businesses.' }, 403);
  const old = new URL(req.url).searchParams.get('ids') !== 'text';

  switch (route) {
    // What a connected Clover store's register shows: GET /clover/<merchant ID>?days=7 (1 to 90, Clover's limit).
    // Only the admin: it is a whole store's catalog and sales, every vendor's. Vendors' own matched items come with #49.
    case 'GET clover/:id': {
      if (!who.admin) return send({ error: 'Only the admin can read a store’s Clover data.' }, 403);
      const days = Number(new URL(req.url).searchParams.get('days') ?? 7);
      if (!isKey(id) || !Number.isInteger(days) || days < 1 || days > 90) return send({ error: INVALID }, 400);
      try {
        const token = await cloverToken(db, id);
        return token ? send(await readClover(token, id, days)) : send({ error: 'That Clover store isn’t connected.' }, 404);
      } catch {
        return send({ error: 'Clover didn’t answer. If it keeps failing, the store needs to open the approve link again.' }, 502);
      }
    }
    case 'GET me':
      return send({ admin: who.admin });
    case 'GET sales': {
      const [from, to] = ['from', 'to'].map((k) => Number(url.searchParams.get(k) || NaN));
      const store = url.searchParams.get('store') ?? '';
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to || (store !== '' && !isKey(store))) return send({ error: INVALID }, 400);
      const mine = "FROM sales s LEFT JOIN products p ON p.id = s.product_id AND p.org_id = s.org_id WHERE s.org_id = ?1 AND s.at >= ?2 AND s.at < ?3 AND instr(s.id, ':cancel:') = 0 AND (?4 = '' OR s.store_id = ?4)";
      const storeName = "coalesce((SELECT name FROM stores WHERE id = s.store_id), '')";
      const args = [org, from, to, store];
      const [rows, totals, products, stores] = await db.batch(
        [
          { sql: `SELECT s.id, s.at, s.quantity, s.price_cents, coalesce(p.name, '') AS product, ${storeName} AS store ${mine} ORDER BY s.at DESC, s.id DESC LIMIT ${SALES_SHOWN}`, args },
          { sql: `SELECT count(*) AS n, coalesce(sum(s.quantity < 0), 0) AS refunds, coalesce(sum(s.quantity), 0) AS units, coalesce(sum(s.price_cents), 0) AS cents ${mine}`, args },
          { sql: `SELECT s.product_id AS id, coalesce(max(p.name), '') AS name, sum(s.quantity) AS units, sum(s.price_cents) AS cents ${mine} GROUP BY s.product_id ORDER BY cents DESC, name`, args },
          { sql: `SELECT s.store_id AS id, ${storeName} AS name, sum(s.quantity) AS units, sum(s.price_cents) AS cents ${mine} GROUP BY s.store_id ORDER BY cents DESC, name`, args },
        ],
        'read',
      );
      const sum = totals.rows[0];
      const rollup = (r: Record<string, unknown>) => ({ id: String(r.id), name: String(r.name), units: Number(r.units), cents: Number(r.cents) });
      return send({
        sales: rows.rows.map((r) => ({ id: String(r.id), at: Number(r.at), store: String(r.store), product: String(r.product), units: Number(r.quantity), cents: Number(r.price_cents) })),
        count: Number(sum?.n ?? 0),
        refunds: Number(sum?.refunds ?? 0),
        units: Number(sum?.units ?? 0),
        cents: Number(sum?.cents ?? 0),
        products: products.rows.map(rollup),
        stores: stores.rows.map(rollup),
      });
    }
    case 'GET requests': {
      const rs = await db.execute({
        sql: 'SELECT id, store, owner_name, owner_email, owner_phone, register, status, reason, store_id, at FROM store_requests WHERE org_id = ? ORDER BY at DESC, rowid DESC',
        args: [org],
      });
      return send(
        rs.rows.map((r) => ({
          id: String(r.id),
          store: String(r.store),
          ownerName: String(r.owner_name),
          ownerEmail: String(r.owner_email),
          ownerPhone: String(r.owner_phone),
          register: String(r.register),
          status: String(r.status),
          reason: String(r.reason),
          storeId: r.store_id === null ? '' : String(r.store_id),
          at: Number(r.at),
        })),
      );
    }
    case 'GET request-names': {
      const q = (url.searchParams.get('q') ?? '').trim();
      if (q.length < 2) return send([]);
      const rs = await db.execute({ sql: `SELECT s.name, ${CONNECTED_REGISTER} AS register FROM stores s WHERE instr(lower(s.name), lower(?1)) > 0 ORDER BY lower(s.name) = lower(?1) DESC, s.name LIMIT 5`, args: [q] });
      return send(rs.rows.map((r) => ({ name: String(r.name), connected: r.register !== null })));
    }
    case 'POST requests': {
      const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
      const [named, ownerName, ownerEmail, ownerPhone, { register }] = [text(body.store), text(body.ownerName), text(body.ownerEmail).toLowerCase(), text(body.ownerPhone), body];
      if (!named || named.length > 100) return send({ error: 'Enter the store’s name.' }, 400);
      const live = (
        await db.execute({ sql: `SELECT s.id, s.name, ${CONNECTED_REGISTER} AS register FROM stores s WHERE lower(s.name) = lower(?) ORDER BY register IS NULL, s.id LIMIT 1`, args: [named] })
      ).rows[0];
      const requestId = crypto.randomUUID();
      if (live && live.register !== null) {
        const [storeId, store] = [String(live.id), String(live.name)];
        const unlinked = `NOT EXISTS (SELECT 1 FROM store_requests r JOIN org_stores l ON l.org_id = r.org_id AND l.store_id = r.store_id WHERE r.org_id = ?2 AND r.store_id = ?5 AND r.status IN ('connected', 'manual'))`;
        const asked = `org_id = ?2 AND (lower(store) = lower(?3) OR store_id = ?5) AND ${OPEN}`;
        const [inserted, answered] = await db.batch(
          [
            {
              sql: `INSERT INTO store_requests (id, org_id, store, owner_name, owner_email, register, status, store_id, at) SELECT ?1, ?2, ?3, '', '', ?4, 'connected', ?5, ?6
                    WHERE ${unlinked} AND NOT EXISTS (SELECT 1 FROM store_requests WHERE ${asked})`,
              args: [requestId, org, store, String(live.register), storeId, Date.now()],
            },
            { sql: `UPDATE store_requests SET store = ?3, status = 'connected', store_id = ?5 WHERE ${asked} AND ${unlinked} RETURNING id`, args: [requestId, org, store, String(live.register), storeId, Date.now()] },
            { sql: "INSERT OR IGNORE INTO org_stores SELECT org_id, store_id FROM store_requests WHERE org_id = ? AND store_id = ? AND status = 'connected'", args: [org, storeId] },
          ],
          'write',
        );
        const [kept] = answered.rows;
        if (kept) return send({ ok: true, id: String(kept.id) }, 201);
        return inserted.rowsAffected ? send({ ok: true, id: requestId }, 201) : send({ error: `You already get updates from “${store}”.` }, 409);
      }
      const reachable = (ownerEmail !== '' || ownerPhone !== '') && (ownerEmail === '' || isEmail(ownerEmail)) && (ownerPhone === '' || isPhone(ownerPhone));
      if (!ownerName || ownerName.length > 100 || !reachable || typeof register !== 'string' || !REGISTERS.includes(register)) {
        return send({ error: 'Enter the owner’s name, an email or phone number to reach them, and what the store rings up sales on.' }, 400);
      }
      const [, res] = await db.batch(
        [
          { sql: 'INSERT INTO stores (id, name) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM stores WHERE lower(name) = lower(?2))', args: [crypto.randomUUID(), named] },
          {
            sql: `INSERT INTO store_requests (id, org_id, store, owner_name, owner_email, owner_phone, register, status, store_id, at)
                  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'requested', (SELECT id FROM stores WHERE lower(name) = lower(?3) ORDER BY id LIMIT 1), ?8
                  WHERE NOT EXISTS (SELECT 1 FROM store_requests WHERE org_id = ?2 AND lower(store) = lower(?3) AND ${OPEN})`,
            args: [requestId, org, named, ownerName, ownerEmail, ownerPhone, register, Date.now()],
          },
          { sql: 'INSERT OR IGNORE INTO org_stores SELECT org_id, store_id FROM store_requests WHERE id = ?', args: [requestId] },
        ],
        'write',
      );
      return res.rowsAffected ? send({ ok: true, id: requestId }, 201) : send({ error: `You already asked for “${named}”.` }, 409);
    }
    case 'GET queue': {
      if (!who.admin) return send({ error: ADMIN_QUEUE }, 403);
      const rs = await db.execute(
        `SELECT r.id, coalesce(o.name, '') AS org_name, r.store, r.owner_name, r.owner_email, r.owner_phone, r.register, r.status, r.reason, r.at,
           coalesce((SELECT s.id FROM stores s WHERE s.id = r.store_id), (SELECT s.id FROM stores s WHERE lower(s.name) = lower(r.store) ORDER BY s.id LIMIT 1)) AS live
         FROM store_requests r LEFT JOIN organization o ON o.id = r.org_id
         ORDER BY r.${OPEN} DESC, r.at DESC, r.rowid DESC`,
      );
      return send(
        rs.rows.map((r) => {
          const link = r.live === null ? '' : encodeURIComponent(makeLink(signing, String(r.live)));
          return {
            id: String(r.id),
            orgName: String(r.org_name),
            store: String(r.store),
            ownerName: String(r.owner_name),
            ownerEmail: String(r.owner_email),
            ownerPhone: String(r.owner_phone),
            register: String(r.register),
            status: String(r.status),
            reason: String(r.reason),
            at: Number(r.at),
            links: { square: link && `/square/connect?link=${link}`, clover: link && `/clover/connect?link=${link}` },
            square: link && `${apiBase}/square/connect?link=${link}`,
            clover: link && `${apiBase}/clover/connect?link=${link}`,
          };
        }),
      );
    }
    case 'POST queue/:id': {
      if (!who.admin) return send({ error: ADMIN_QUEUE }, 403);
      const { status } = body;
      if (!isKey(id) || typeof status !== 'string' || !STATUSES.includes(status)) return send({ error: INVALID }, 400);
      const reason = status === 'declined' && typeof body.reason === 'string' ? body.reason.trim() : '';
      if (status === 'declined' && (!reason || reason.length > 500)) return send({ error: 'Say why, in 500 characters or fewer, so the business can fix it and ask again.' }, 400);
      const asked = await db.execute({ sql: 'SELECT store FROM store_requests WHERE id = ?', args: [id] });
      if (!asked.rows.length) return removed();
      const name = String(asked.rows[0].store);
      const own = '(SELECT store_id FROM store_requests WHERE id = ?1)';
      const named = `coalesce((SELECT id FROM stores WHERE id = ${own}), (SELECT id FROM stores WHERE lower(name) = lower(?2) ORDER BY id LIMIT 1))`;
      const needsStore = status === 'link_sent' || status === 'connected' || status === 'manual';
      await db.batch(
        [
          ...(needsStore
            ? [
                { sql: `INSERT INTO stores (id, name) SELECT ?3, ?2 WHERE ${named} IS NULL`, args: [id, name, crypto.randomUUID()] },
                { sql: `UPDATE store_requests SET store_id = ${named} WHERE id = ?1`, args: [id, name] },
              ]
            : []),
          ...(status === 'connected' || status === 'manual'
            ? [{ sql: 'INSERT OR IGNORE INTO org_stores SELECT org_id, store_id FROM store_requests WHERE id = ? AND store_id IS NOT NULL', args: [id] }]
            : []),
          ...(status === 'declined'
            ? [
                {
                  sql: `DELETE FROM stores WHERE id = ${own}
                          AND NOT EXISTS (SELECT 1 FROM org_stores WHERE store_id = stores.id)
                          AND NOT EXISTS (SELECT 1 FROM store_requests WHERE store_id = stores.id AND id != ?1 AND status != 'declined')
                          AND register IS NULL`,
                  args: [id],
                },
              ]
            : []),
          { sql: 'UPDATE store_requests SET status = ?, reason = ? WHERE id = ?', args: [status, reason, id] },
        ],
        'write',
      );
      return send({ ok: true });
    }
    case 'GET store-names': {
      const q = (url.searchParams.get('q') ?? '').trim();
      if (q.length < 2) return send([]);
      const rs = await db.execute({
        sql: 'SELECT name FROM stores WHERE instr(lower(name), lower(?1)) > 0 AND id NOT IN (SELECT store_id FROM org_stores WHERE org_id = ?2) ORDER BY name LIMIT 5',
        args: [q, org],
      });
      return send(rs.rows.map((r) => String(r.name)));
    }
    case 'GET :list': {
      const rows = await names(db, list === 'stores' ? 'stores' : 'products', old, org);
      if (list === 'stores' && rows.some((r) => r.toConfirm !== 0))
        announce(db, server, {
          sql: `SELECT l.org_id, l.store_id FROM org_stores l JOIN stores s ON s.id = l.store_id WHERE l.org_id = ?1 AND s.register IS NOT NULL AND ${toRecount(Date.now() - CLAIM_MS)}`,
          args: [org],
        });
      return send(rows.map((r) => (r.toConfirm === null ? { ...r, toConfirm: 0 } : r)));
    }
    // An add from a build already on a phone, which has no ID of its own: the next number.
    // Numbered above every number used, deleted ones too (`retired`): a tap still waiting for a deleted
    // store or product would otherwise land on the new one that took its number.
    case 'POST :list': {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 100) return send({ error: 'Enter a name of up to 100 characters.' }, 400);
      const own = list === 'products' ? ' AND org_id = ?3' : '';
      const [res, linked] = await db.batch(
        [
          {
            // Numbers stay unique across organizations; a product's name only within its own.
            sql: `INSERT INTO ${list} (id, name${own ? ', org_id' : ''}) SELECT 1 + max(
                    (SELECT coalesce(max(CAST(id AS INTEGER)), 0) FROM ${list} WHERE id NOT GLOB '*[^0-9]*'),
                    (SELECT coalesce(max(n), 0) FROM retired WHERE list = ?2)), ?1${own ? ', ?3' : ''}
                  WHERE NOT EXISTS (SELECT 1 FROM ${list} WHERE lower(name) = lower(?1)${own})`,
            args: own ? [name, list, org] : [name, list],
          },
          ...(list === 'stores' ? [{ sql: LINK_NAMED, args: [org, name] }] : []),
        ],
        'write',
      );
      if (res.rowsAffected === 0 && !linked?.rowsAffected) {
        const same = await db.execute({ sql: `SELECT name FROM ${list} WHERE lower(name) = lower(?1)${own} LIMIT 1`, args: own ? [name, list, org] : [name] });
        return send({ error: taken(String(same.rows[0]?.name ?? name)) }, 409);
      }
      return send({ ok: true }, 201);
    }
    // Deleting a product deletes its stock counts too; only the signed-in organization's own.
    case 'DELETE :list/:id': {
      if (!isKey(id)) return send({ error: INVALID }, 400);
      if (list === 'products' && !(await db.execute({ sql: 'SELECT 1 FROM products WHERE id = ? AND org_id = ?', args: [id, org] })).rows.length) return send({ ok: true });
      const gone = list === 'stores' ? ' AND NOT EXISTS (SELECT 1 FROM org_stores WHERE store_id = ?2) AND register IS NULL' : '';
      await db.batch(
        [
          ...(list === 'stores'
            ? [
                { sql: 'DELETE FROM org_stores WHERE org_id = ?1 AND store_id = ?2', args: [org, id] },
                { sql: `DELETE FROM store_requests WHERE org_id = ?1 AND store_id = ?2 AND ${OPEN}`, args: [org, id] },
                { sql: 'UPDATE to_confirm SET items = NULL, version = version + 1 WHERE org_id = ?1 AND store_id = ?2', args: [org, id] },
              ]
            : []),
          { sql: `DELETE FROM ${list} WHERE id = ?2${gone}`, args: [org, id] },
          ...(list === 'products'
            ? [
                {
                  sql: 'UPDATE to_confirm SET items = NULL, version = version + 1 WHERE store_id IN (SELECT store_id FROM register_items WHERE org_id = ?1 AND product_id = ?2) AND NOT EXISTS (SELECT 1 FROM products WHERE id = ?2)',
                  args: [org, id],
                },
                { sql: 'DELETE FROM register_items WHERE org_id = ?1 AND product_id = ?2 AND NOT EXISTS (SELECT 1 FROM products WHERE id = ?2)', args: [org, id] },
              ]
            : []),
          // Keeps the highest number deleted, so an old build's add never takes it again.
          { sql: `INSERT INTO retired SELECT ?1, CAST(?2 AS INTEGER) WHERE ?2 NOT GLOB '*[^0-9]*' AND NOT EXISTS (SELECT 1 FROM ${list} WHERE id = ?2) ON CONFLICT DO UPDATE SET n = max(n, excluded.n)`, args: [list, id] },
          { sql: `DELETE FROM stock WHERE ${list === 'stores' ? 'store_id' : 'product_id'} = ?1 AND NOT EXISTS (SELECT 1 FROM ${list} WHERE id = ?1)`, args: [id] },
          ...(list === 'stores' ? [{ sql: 'DELETE FROM store_aliases WHERE store_id = ?2 AND (org_id = ?1 OR NOT EXISTS (SELECT 1 FROM stores WHERE id = ?2))', args: [org, id] }] : []),
        ],
        'write',
      );
      return send({ ok: true });
    }
    case 'GET :list/:id/connect': {
      if (list !== 'stores' || !isKey(id)) break;
      if (!who.admin) return send({ error: 'Only the admin can sync a store.' }, 403);
      if (!(await db.execute({ sql: 'SELECT 1 FROM stores WHERE id = ?', args: [id] })).rows.length) return removed();
      const link = encodeURIComponent(makeLink(signing, id));
      return send({ clover: `/clover/connect?link=${link}`, square: `/square/connect?link=${link}` });
    }
    case 'GET :list/:id/matches': {
      if (list !== 'stores' || !isKey(id)) break;
      if (!(await db.execute({ sql: 'SELECT 1 FROM org_stores WHERE org_id = ? AND store_id = ?', args: [org, id] })).rows.length) return removed();
      const m = await recount(db, org, id, await countVersion(db, org, id));
      const asked = (
        await db.execute({ sql: 'SELECT name, status FROM name_requests WHERE org_id = ? AND store_id = ? ORDER BY at DESC LIMIT 1', args: [org, id] })
      ).rows[0];
      const counted = (
        await db.execute({ sql: 'SELECT p.id, p.name, coalesce(s.count, 0) AS count FROM products p LEFT JOIN stock s ON s.product_id = p.id AND s.store_id = ? WHERE p.org_id = ?', args: [id, org] })
      ).rows.map((r) => ({ id: String(r.id), name: String(r.name), count: Number(r.count) }));
      return send({
        state: m.state,
        items: m.items.map((i) => {
          const product = counted.find((p) => p.id === m.confirmed.get(i.id)) ?? counted.find((p) => sqlLower(p.name) === sqlLower(i.name.trim()));
          return { id: i.id, name: i.name, confirmed: m.confirmed.has(i.id), productId: product?.id ?? '', count: product?.count ?? 0 };
        }),
        asked: asked ? { name: String(asked.name), status: String(asked.status) } : null,
        counts: m.state === 'ready' ? counted.map((p) => ({ productId: p.id, count: p.count })) : [],
      });
    }
    case 'POST :list/:id/matches': {
      if (list !== 'stores' || !isKey(id)) break;
      if (!(await db.execute({ sql: 'SELECT 1 FROM org_stores WHERE org_id = ? AND store_id = ?', args: [org, id] })).rows.length) return removed();
      const picks = records(body.items);
      if (!picks.length || picks.length > 200) return send({ error: INVALID }, 400);
      const m = await matched(db, org, id);
      if (m.state !== 'ready') return send({ error: 'This store’s products can’t be matched yet.' }, 409);
      const open = new Map(m.items.filter((i) => !m.confirmed.has(i.id)).map((i) => [i.id, i]));
      const own = (await db.execute({ sql: 'SELECT id, name FROM products WHERE org_id = ? ORDER BY id', args: [org] })).rows.map((r) => ({ id: String(r.id), name: sqlLower(String(r.name)) }));
      const counts = new Map<string, number>();
      const writes = [];
      const now = Date.now();
      const linked = 'EXISTS (SELECT 1 FROM org_stores WHERE org_id = ?3 AND store_id = ?1)';
      for (const pick of picks) {
        const item = typeof pick.itemId === 'string' ? open.get(pick.itemId) : undefined;
        const { count } = pick;
        if (!item || (count !== null && (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > MAX_COUNT))) return send({ error: INVALID }, 400);
        open.delete(item.id);
        const chosen = typeof pick.productId === 'string' ? pick.productId : '';
        if (chosen && !own.some((p) => p.id === chosen)) return send({ error: REMOVED }, 409);
        const name = item.name.trim() || 'Product';
        if (!chosen && name.length > MAX_NAME) return send({ error: `Pick a product for “${name.slice(0, 40).trim()}…”. Its name is too long to add as a new product.` }, 400);
        const target = chosen || own.find((p) => p.name === sqlLower(name))?.id || `new/${sqlLower(name)}`;
        if (count !== null && (counts.get(target) ?? count) !== count) return send({ error: 'Two of these items go to the same product with different counts. Give them the same count.' }, 400);
        if (count !== null) counts.set(target, count);
        const product = chosen
          ? '(SELECT id FROM products WHERE id = ?4 AND org_id = ?3)'
          : '(SELECT id FROM products WHERE org_id = ?3 AND lower(name) = lower(?4) ORDER BY id LIMIT 1)';
        const key = chosen || name;
        writes.push(
          ...(chosen
            ? []
            : [
                {
                  sql: `INSERT INTO products (id, name, org_id) SELECT ?2, ?4, ?3 WHERE ${linked} AND NOT EXISTS (SELECT 1 FROM products WHERE org_id = ?3 AND lower(name) = lower(?4))`,
                  args: [id, crypto.randomUUID(), org, name],
                },
              ]),
          { sql: `INSERT INTO register_items (store_id, item_id, org_id, product_id, confirmed_at) SELECT ?1, ?2, ?3, ${product}, ?5 WHERE ${linked}`, args: [id, item.id, org, key, now] },
          {
            sql: `INSERT INTO stock SELECT ?1, ${product}, coalesce(?2, 0) WHERE ${linked} ON CONFLICT DO UPDATE SET count = ${count === null ? 'count' : 'excluded.count'}`,
            args: [id, count, org, key],
          },
        );
      }
      writes.push(
        { sql: `UPDATE to_confirm SET items = max(0, items - ?2) WHERE org_id = ?3 AND store_id = ?1 AND ${linked}`, args: [id, picks.length, org] },
        { sql: `UPDATE to_confirm SET items = NULL, version = version + 1 WHERE org_id != ?3 AND store_id = ?1 AND ${linked}`, args: [id, picks.length, org] },
      );
      const done = await db.batch(writes, 'write').then((rs) => rs.some((r) => r.rowsAffected > 0), () => null);
      if (done === false) return removed();
      return done ? send({ ok: true }) : send({ error: 'Someone confirmed some of these products already. The list is up to date now.' }, 409);
    }
    case 'POST :list/:id/name': {
      if (list !== 'stores' || !isKey(id)) break;
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > MAX_NAME) return send({ error: 'Enter the name the store uses for you, up to 100 characters.' }, 400);
      const res = await db.execute({
        sql: `INSERT INTO name_requests (id, org_id, store_id, name, status, at) SELECT ?1, ?2, ?3, ?4, 'waiting', ?5
              WHERE EXISTS (SELECT 1 FROM org_stores WHERE org_id = ?2 AND store_id = ?3)
                AND NOT EXISTS (SELECT 1 FROM name_requests WHERE org_id = ?2 AND store_id = ?3 AND status = 'waiting')`,
        args: [crypto.randomUUID(), org, id, name, Date.now()],
      });
      return res.rowsAffected ? send({ ok: true }, 201) : send({ error: 'You already asked about this store. Brenden will look at it soon.' }, 409);
    }
    case 'GET names': {
      if (!who.admin) return send({ error: ADMIN_QUEUE }, 403);
      const [checks, asks] = await db.batch(
        [
          'SELECT c.org_id, o.name, c.at FROM name_checks c JOIN organization o ON o.id = c.org_id ORDER BY c.at',
          "SELECT r.id, o.name AS org_name, s.name AS store, r.name, r.at FROM name_requests r JOIN organization o ON o.id = r.org_id JOIN stores s ON s.id = r.store_id WHERE r.status = 'waiting' ORDER BY r.at",
        ],
        'read',
      );
      return send([
        ...checks.rows.map((r) => ({ id: `check.${String(r.org_id)}`, kind: 'check', business: String(r.name), store: '', name: String(r.name), at: Number(r.at) })),
        ...asks.rows.map((r) => ({ id: `name.${String(r.id)}`, kind: 'name', business: String(r.org_name), store: String(r.store), name: String(r.name), at: Number(r.at) })),
      ]);
    }
    case 'POST names/:id': {
      if (!who.admin) return send({ error: ADMIN_QUEUE }, 403);
      const { approve } = body;
      const [kind, key, ...rest] = (id ?? '').split('.');
      if (rest.length || !isKey(key) || typeof approve !== 'boolean' || (kind !== 'check' && kind !== 'name')) return send({ error: INVALID }, 400);
      if (kind === 'check') {
        if (!approve) return send({ error: INVALID }, 400);
        const [checked] = await db.batch(
          [
            { sql: 'DELETE FROM name_checks WHERE org_id = ?', args: [key] },
            { sql: 'UPDATE to_confirm SET items = NULL, version = version + 1 WHERE org_id = ?', args: [key] },
          ],
          'write',
        );
        if (checked.rowsAffected)
          announce(db, server, { sql: 'SELECT l.org_id, l.store_id FROM org_stores l JOIN stores s ON s.id = l.store_id WHERE l.org_id = ? AND s.register IS NOT NULL', args: [key] });
      } else {
        const [answered] = await db.batch(
          [
            { sql: "UPDATE name_requests SET status = ? WHERE id = ? AND status = 'waiting'", args: [approve ? 'approved' : 'declined', key] },
            {
              sql: "UPDATE to_confirm SET items = NULL, version = version + 1 WHERE EXISTS (SELECT 1 FROM name_requests r WHERE r.id = ? AND r.status = 'approved' AND r.org_id = to_confirm.org_id AND r.store_id = to_confirm.store_id)",
              args: [key],
            },
          ],
          'write',
        );
        if (approve && answered.rowsAffected)
          announce(db, server, { sql: 'SELECT l.org_id, l.store_id FROM name_requests r JOIN org_stores l ON l.org_id = r.org_id AND l.store_id = r.store_id WHERE r.id = ?', args: [key] });
      }
      return send({ ok: true });
    }
    // Every product with its count at one store; a product with no stock row counts 0.
    case 'GET :list/:id/stock': {
      if (list !== 'stores' || !isKey(id)) break;
      if (!(await db.execute({ sql: 'SELECT 1 FROM org_stores WHERE org_id = ? AND store_id = ?', args: [org, id] })).rows.length) return removed();
      const asked = new URL(req.url).searchParams.get('waiting');
      const waiting = (asked ?? '').split(',').filter(isKey).slice(0, 200);
      const [rs, seen] = await db.batch(
        [
          {
            sql: 'SELECT p.id, p.name, coalesce(s.count, 0) AS count FROM products p LEFT JOIN stock s ON s.product_id = p.id AND s.store_id = ? WHERE p.org_id = ? ORDER BY p.name',
            args: [id, org],
          },
          { sql: `SELECT id FROM stock_changes WHERE store_id = ? AND id IN (${waiting.map(() => '?').join(', ') || "''"})`, args: [id, ...waiting] },
        ],
        'read',
      );
      const lines = forOld(rs.rows.map((r) => ({ id: r.id, name: String(r.name), count: Number(r.count) })), old);
      return send(asked === null ? lines : { lines, applied: seen.rows.map((r) => String(r.id)) });
    }
    // A typed count from a build already on a phone, which sends the number itself.
    case 'POST set': {
      const { count } = body;
      const [storeId, productId] = [keyOf(body.storeId), keyOf(body.productId)];
      if (!storeId || !productId || !Number.isInteger(count) || count < 0 || count > MAX_COUNT) return send({ error: INVALID }, 400);
      const res = await db.execute({
        sql: `INSERT INTO stock SELECT ?1, ?2, ?3 WHERE ${bothExist(4)} ON CONFLICT DO UPDATE SET count = ?3`,
        args: [storeId, productId, count, org],
      });
      return res.rowsAffected === 0 ? removed() : send({ ok: true });
    }
    // A +/− from a build already on a phone, one at a time (before POST /changes); `changeId` when it
    // was queued, so a resend counts once.
    case 'POST adjust': {
      const { storeId, productId, delta, changeId } = body;
      if (keyOf(storeId) === undefined || keyOf(productId) === undefined) return send({ error: INVALID }, 400);
      const a = await applyChange(db, { id: changeId ?? crypto.randomUUID(), kind: 'adjust', storeId, productId, delta }, who);
      return a.r === 'applied' ? send({ ok: true }) : a.r === 'refused' && a.error === REMOVED ? removed() : send({ error: INVALID }, 400);
    }
    // A batch of outbox changes, applied in order. It stops at a change the device must keep and
    // resend, so later changes (which may depend on it) wait too.
    // shortcut: one database round trip per change; put them in one db.batch if catching up gets slow.
    case 'POST changes': {
      const { changes } = body;
      if (!Array.isArray(changes) || changes.length < 1 || changes.length > 100) return send({ error: INVALID }, 400);
      const results = [];
      for (const c of changes) {
        const a: Applied = c !== null && typeof c === 'object' ? await applyChange(db, c, who) : { r: 'refused', error: INVALID };
        const id = c?.id;
        if (a.r === 'unknown') {
          results.push({ id, ok: false, retry: true, error: 'This server can’t take that change yet.' });
          break;
        }
        results.push(a.r === 'applied' ? { id, ok: true } : { id, ok: false, error: a.error });
      }
      return send({ results });
    }
  }
  return send({ error: isList ? 'Invalid request.' : 'Not found.' }, isList ? 400 : 404);
}
