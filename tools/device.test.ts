import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

mock.module('@exact/background', () => ({ registerSync: async () => {} }));
mock.module('@exact/clipboard', () => ({ writeText: async () => {} }));
const { answer } = await import(new URL('../app.ts', import.meta.url).href);

let database: Database;
let paused: Promise<void> | undefined;
let storage: { sqlite: { open: () => Promise<unknown> } };
let products: () => Promise<Response>;
let asked: string[];
const fetched = globalThis.fetch;

beforeEach(() => {
  database = new Database(':memory:');
  paused = undefined;
  asked = [];
  products = async () => Response.json([{ id: 'p1', name: 'House Blend', out: 0, low: 0 }]);
  const connection = {
    query: async (sql: string, params: string[] = []) => {
      const wait = paused;
      paused = undefined;
      await wait;
      return { rows: database.prepare(sql).values(...params) };
    },
    execute: async (sql: string, params: string[] = []) => database.prepare(sql).run(...params),
    transaction: async (statements: { sql: string; params?: string[] }[]) =>
      database.transaction(() => statements.map(({ sql, params = [] }) => database.prepare(sql).run(...params)))(),
    close: async () => {},
  };
  storage = { sqlite: { open: async () => connection } };
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request) => {
      asked.push(new URL(String(url)).pathname);
      return String(url).includes('/products') ? products() : Response.json({ ok: true });
    },
    { preconnect: fetched.preconnect },
  );
});
afterEach(() => {
  globalThis.fetch = fetched;
  database.close();
});

const kept = () => ({
  seen: database.query('SELECT key FROM seen').all(),
  pending: database.query('SELECT id FROM pending').all(),
});
const signOut = (code: string) => answer('clearDevice', [code], undefined, storage, undefined);

test('a list that arrives after sign-out is not kept on the device', async () => {
  const reply = Promise.withResolvers<Response>();
  products = () => reply.promise;
  const loading = answer('loadProducts', ['session-1'], undefined, storage, undefined);
  await Bun.sleep(0);
  await signOut('session-1');
  reply.resolve(Response.json([{ id: 'p1', name: 'House Blend', out: 0, low: 0 }]));
  await loading;
  expect(kept().seen).toEqual([]);
});

test('a list whose load started before sign-out is not kept, wherever the load had got to', async () => {
  const held = Promise.withResolvers<void>();
  await answer('loadProducts', ['session-z'], undefined, storage, undefined);
  expect(kept().seen).toEqual([{ key: 'products' }]);
  database.run('DELETE FROM seen');
  paused = held.promise;
  const loading = answer('loadProducts', ['session-2'], undefined, storage, undefined);
  const out = signOut('session-2');
  held.resolve();
  await Promise.all([loading, out]);
  expect(kept().seen).toEqual([]);
});

test('a store added while signing out is neither kept on the device nor sent', async () => {
  const held = Promise.withResolvers<void>();
  await answer('loadProducts', ['session-z'], undefined, storage, undefined);
  database.run('DELETE FROM seen');
  paused = held.promise;
  asked = [];
  const adding = answer('addName', ['session-3', 'stores', 'Farm Stand'], undefined, storage, undefined);
  const out = signOut('session-3');
  held.resolve();
  await Promise.all([adding, out]);
  expect(kept()).toEqual({ seen: [], pending: [] });
  expect(asked.filter((path) => path !== '/auth/sign-out')).toEqual([]);
});
