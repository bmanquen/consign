import { defineChange, defineQuery, on, refuse, type AdapterTx } from 'exact-sync';
import { z } from 'zod';

export const MAX_COUNT = 1_000_000;
// The vendor that owned everything before sign-in, and the organization the old team code signs in as.
export const OFF_BY_ONE = 'offbyone';
export const TEAM = 'team';
export const REMOVED = 'That product or store was removed. The list is up to date now.';
export const INVALID = 'Invalid request.';
export const taken = (name: string) => `“${name}” is already on the list.`;

const int = z.number().int();
const ItemSchema = z.object({ id: z.string(), name: z.string(), out: int, low: int });
const LineSchema = z.object({ id: z.string(), name: z.string(), count: int });
export type Item = z.output<typeof ItemSchema>;
export type Line = z.output<typeof LineSchema>;
// A change's ID, and a store's or product's: a UUID a phone made, or a number from before (as text).
const Key = z.string().regex(/^[\w-]{1,64}$/);
export const isKey = (k: unknown): k is string => Key.safeParse(k).success;

export const stores = defineQuery('stores', { params: z.object({}), get: () => '/stores?ids=text', rows: z.array(ItemSchema) });
export const products = defineQuery('products', { params: z.object({}), get: () => '/products?ids=text', rows: z.array(ItemSchema) });
export const stock = defineQuery('stock', {
  params: z.object({ storeId: z.string() }),
  get: ({ storeId }) => `/stores/${encodeURIComponent(storeId)}/stock?ids=text`,
  rows: z.array(LineSchema),
});

const clamp = (n: number) => Math.min(MAX_COUNT, Math.max(0, n));
const byName = <T extends { name: string }>(xs: T[]) => xs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
const withItem = (items: Item[], item: Item) => (items.some((i) => i.id === item.id) ? items : byName([...items, item]));

async function orgOf(tx: AdapterTx, user: string) {
  if (user === TEAM) return OFF_BY_ONE;
  const row = await tx.get('SELECT m.organizationId AS org FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? ORDER BY m.createdAt LIMIT 1', [user]);
  if (typeof row?.org !== 'string') throw refuse('You’re no longer in this business, so this change wasn’t saved.');
  return row.org;
}

// A product belongs to the signed-in organization (`org`): another organization's products are never
// found, so changing one is refused as removed. Stores are shared for now (issue #21).
export async function applyAdjust(tx: AdapterTx, org: string, id: string, c: { storeId: string; productId: string; delta: number }) {
  // The count and its history row change together, and only if this ID was never applied.
  if (await tx.get('SELECT 1 FROM stock_changes WHERE id = ?', [id])) return;
  const both = await tx.get('SELECT EXISTS (SELECT 1 FROM stores WHERE id = ?1) AND EXISTS (SELECT 1 FROM products WHERE id = ?2 AND org_id = ?3) AS ok', [c.storeId, c.productId, org]);
  if (Number(both?.ok) !== 1) throw refuse(REMOVED);
  await tx.run('INSERT INTO stock VALUES (?1, ?2, max(0, ?3)) ON CONFLICT DO UPDATE SET count = min(?4, max(0, count + ?3))', [c.storeId, c.productId, c.delta, MAX_COUNT]);
  await tx.run('INSERT INTO stock_changes VALUES (?, ?, ?, ?, ?)', [id, c.storeId, c.productId, c.delta, Date.now()]);
}

export async function applyAdd(tx: AdapterTx, org: string, c: { list: 'products' | 'stores'; id: string; name: string }) {
  const name = c.name.trim();
  if (!name || name.length > 100) throw refuse('Enter a name of up to 100 characters.');
  // shortcut: SQLite's lower() folds A–Z only, so "Café" and "CAFÉ" both get in; fine for store and product names.
  // shortcut: a resend after the item was deleted adds it again; keep added IDs if that ever happens.
  // A product's name is taken only within its organization: two farms can both sell "Eggs".
  const own = c.list === 'products' ? ' AND org_id = ?3' : '';
  const args = c.list === 'products' ? [c.id, name, org] : [c.id, name];
  // Named as it's stored ("Downtown"), not as typed ("downtown"), so people see which row matches.
  const same = await tx.get(`SELECT id, name FROM ${c.list} WHERE id = ?1 OR (lower(name) = lower(?2)${own}) ORDER BY id = ?1 DESC LIMIT 1`, args);
  // A resend of this add, not another row that happens to have its ID.
  if (same && String(same.id) === c.id) {
    if (String(same.name).toLowerCase() !== name.toLowerCase()) throw refuse(INVALID);
    return;
  }
  if (same) throw refuse(taken(String(same.name)));
  await tx.run(`INSERT INTO ${c.list} (id, name${own && ', org_id'}) VALUES (?1, ?2${own && ', ?3'})`, args);
}

export const adjust = defineChange('stock.adjust', 1, {
  payload: z.object({ storeId: Key, productId: Key, delta: int.min(-MAX_COUNT).max(MAX_COUNT) }),
  optimistic: (c) => [
    on(stock, { storeId: c.storeId }, (lines) =>
      lines.some((l) => l.id === c.productId)
        ? lines.map((l) => (l.id === c.productId ? { ...l, count: clamp(l.count + c.delta) } : l))
        : [...lines, { id: c.productId, name: '', count: clamp(c.delta) }]),
  ],
  apply: async (tx, c, { user, id }) => applyAdjust(tx, await orgOf(tx, user), id, c),
});

export const add = defineChange('names.add', 1, {
  payload: z.object({ list: z.enum(['products', 'stores']), id: Key, name: z.string() }),
  optimistic: (c) => [on(c.list === 'products' ? products : stores, {}, (items) => withItem(items, { id: c.id, name: c.name.trim(), out: 0, low: 0 }))],
  apply: async (tx, c, { user }) => applyAdd(tx, await orgOf(tx, user), c),
});

export const kinds = [adjust, add];
