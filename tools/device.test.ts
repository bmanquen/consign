import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

mock.module('@exact/background', () => ({ registerSync: async () => {} }));
mock.module('@exact/clipboard', () => ({ writeText: async () => {} }));
const { answer } = await import(new URL('../app.ts', import.meta.url).href);

let database: Database;
let paused: Promise<void> | undefined;
let storage: { sqlite: { open: () => Promise<unknown> } };
let products: (auth: string) => Promise<Response>;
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
      return String(url).includes('/products') ? products('') : Response.json({ ok: true });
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

const signIn = async (token: string, old = '') => {
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      asked.push(path);
      if (path === '/auth/sign-in/email') return Response.json({ token });
      return path === '/products' ? products(String(new Headers(init?.headers).get('authorization'))) : Response.json({ ok: true });
    },
    { preconnect: fetched.preconnect },
  );
  return answer('signIn', ['vendor@example.com', 'password', old], undefined, storage, undefined);
};
const refused = () => new Response(JSON.stringify({ error: 'Wrong team code.' }), { status: 401 });

test('signing in forgets the last account’s lists but keeps the dropped notice, and the last account’s late load isn’t saved', async () => {
  const late = Promise.withResolvers<Response>();
  products = (auth: string) => (auth === 'Bearer old' ? late.promise : Promise.resolve(Response.json([{ id: 'p1', name: 'House Blend', out: 0, low: 0 }])));
  await signIn('old');
  database.run("INSERT INTO seen VALUES ('stores', '[]'), ('dropped', '\"That product or store was removed.\"')");
  const old = answer('loadProducts', ['old'], undefined, storage, undefined);
  await Bun.sleep(0);
  await signIn('new', 'old');
  expect(kept().seen).toEqual([{ key: 'dropped' }]);
  late.resolve(Response.json([{ id: 'p9', name: 'Old Blend', out: 0, low: 0 }]));
  await old;
  expect(kept().seen).toEqual([{ key: 'dropped' }]);
});

test('a refused read leaves the session able to save once the server takes it again', async () => {
  let refuse = true;
  products = async () => (refuse ? refused() : Response.json([{ id: 'p1', name: 'House Blend', out: 0, low: 0 }]));
  await signIn('member');
  await answer('loadProducts', ['member'], undefined, storage, undefined);
  refuse = false;
  await answer('loadProducts', ['member'], undefined, storage, undefined);
  expect(kept().seen).toEqual([{ key: 'products' }]);
});

test('a tap started on the old code just before signing in still moves to the new session', async () => {
  await signIn('old');
  const held = Promise.withResolvers<void>();
  const open = storage.sqlite.open;
  storage.sqlite.open = async () => {
    storage.sqlite.open = open;
    await held.promise;
    return open();
  };
  const tap = answer('adjustStock', ['old', 's1', 'p1', 1], undefined, storage, undefined);
  await Bun.sleep(0);
  const signing = signIn('new', 'old');
  await Bun.sleep(0);
  held.resolve();
  await Promise.all([tap, signing]);
  expect(database.query('SELECT code FROM pending').all()).toEqual([{ code: 'new' }]);
});

test('a change refused after signing in again still says why it was dropped', async () => {
  await signIn('old');
  await answer('sendWaiting', ['old'], undefined, storage, undefined);
  database.run(`INSERT INTO pending (id, code, kind, payload) VALUES ('c1', 'old', 'adjust', '{"storeId":"s1","productId":"p1","delta":1}')`);
  const reply = Promise.withResolvers<Response>();
  const sentWith = fetched;
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === '/changes') return reply.promise;
      if (path === '/auth/sign-in/email') return Response.json({ token: 'new' });
      return Response.json({ ok: true });
    },
    { preconnect: sentWith.preconnect },
  );
  const sending = answer('sendWaiting', ['old'], undefined, storage, undefined);
  await Bun.sleep(0);
  await answer('signIn', ['vendor@example.com', 'password', 'old'], undefined, storage, undefined);
  reply.resolve(Response.json({ results: [{ id: 'c1', ok: false, error: 'That product or store was removed.' }] }));
  await sending;
  expect(kept()).toEqual({ seen: [{ key: 'dropped' }], pending: [] });
});

