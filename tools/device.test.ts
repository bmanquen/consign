import { Database } from 'bun:sqlite';
import { expect, mock, test } from 'bun:test';

mock.module('@exact/background', () => ({ registerSync: async () => {} }));
mock.module('@exact/clipboard', () => ({ writeText: async () => {} }));
const { answer } = await import(new URL('../app.ts', import.meta.url).href);

test('a list that arrives after sign-out is not kept on the device', async () => {
  const database = new Database(':memory:');
  const connection = {
    query: async (sql: string, params: string[] = []) => ({ rows: database.prepare(sql).values(...params) }),
    execute: async (sql: string, params: string[] = []) => database.prepare(sql).run(...params),
    transaction: async (statements: { sql: string; params?: string[] }[]) =>
      database.transaction(() => statements.map(({ sql, params = [] }) => database.prepare(sql).run(...params)))(),
    close: async () => {},
  };
  const storage = { sqlite: { open: async () => connection } };
  const asked = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  const fetched = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request) => {
      if (String(url).includes('/products')) {
        asked.resolve();
        return reply.promise;
      }
      return Response.json({ ok: true });
    },
    { preconnect: fetched.preconnect },
  );
  try {
    const loading = answer('loadProducts', ['session-a'], undefined, storage, undefined);
    await asked.promise;
    await answer('clearDevice', ['session-a'], undefined, storage, undefined);
    reply.resolve(Response.json([{ id: 'p1', name: 'House Blend', out: 0, low: 0 }]));
    await loading;
    expect(database.query('SELECT key FROM seen').all()).toEqual([]);
  } finally {
    globalThis.fetch = fetched;
    database.close();
  }
});
