import type { Change } from 'exact-sync';
import type { Storage, SyncClient } from 'exact-sync/client';
import { add, adjust } from './sync';

const OLD_OUTBOX = 'app:/data/outbox.db';

const field = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? Reflect.get(v, key) : undefined);
const code = (e: unknown) => field(e, 'code');

const oldChange = (kind: unknown, id: string, payload: unknown): Change | undefined => {
  const [storeId, productId, delta, list, name] = ['storeId', 'productId', 'delta', 'list', 'name'].map((k) => field(payload, k));
  const tap = adjust.payload.safeParse({ storeId, productId, delta });
  if (kind === 'adjust' && tap.success) return adjust(tap.data);
  const added = add.payload.safeParse({ list, id, name });
  if (kind === 'add' && added.success) return add(added.data);
  return undefined;
};

export async function moveOldOutbox(storage: Storage, sync: SyncClient, token: string) {
  let db;
  try {
    db = await storage.sqlite.open(OLD_OUTBOX);
  } catch (e) {
    if (code(e) === 'agent' || code(e) === 'unsupported') return;
    throw e;
  }
  try {
    const tables = (await db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('outbox', 'pending')")).rows.map(([name]) => name);
    if (!tables.length) return;
    const older = tables.includes('outbox') ? (await db.query('SELECT id, store, product, delta FROM outbox WHERE code = ? ORDER BY seq', [token])).rows : [];
    const newer = tables.includes('pending') ? (await db.query('SELECT id, kind, payload FROM pending WHERE code = ? ORDER BY seq', [token])).rows : [];
    const changes = [
      ...older.map(([id, store, product, delta]) => ({ id: String(id), change: oldChange('adjust', String(id), { storeId: String(store), productId: String(product), delta: Number(delta) }) })),
      ...newer.map(([id, kind, payload]) => ({ id: String(id), change: oldChange(kind, String(id), JSON.parse(String(payload))) })),
    ];
    const waiting = new Set((await sync.pending()).map((w) => w.id));
    for (const { id, change } of changes) if (change && !waiting.has(id)) await sync.enqueue(change, { id });
    await db.transaction(['outbox', 'pending', 'seen'].map((table) => ({ sql: `DROP TABLE IF EXISTS ${table}` })));
  } finally {
    await db.close();
  }
}
