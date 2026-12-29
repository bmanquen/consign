// The REST API (src/server/api.ts) on its own, on an in-memory database: `bun test tools/`.
// The UI tests (app.test.contract) cover the paths the app takes; these cover the server's refusals.
import { createClient } from '@libsql/client';
import { createHmac } from 'node:crypto';
import { beforeEach, expect, setSystemTime, test } from 'bun:test';
import { handle, type Server } from '../src/server/api.ts';
import { codeMail, makeAuth, resend } from '../src/server/auth.ts';
import { SCHEMA, migrate, migrateAccounts } from '../src/server/db.ts';
import { seal, sealTokens, unseal } from '../src/server/tokens.ts';

const TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.TOKEN_ENCRYPTION_KEY = TOKEN_ENCRYPTION_KEY;

let db: ReturnType<typeof createClient>;
let server: Server;
// Codes sent by email, by address; every code is the last one sent there.
let mail: Record<string, string>;
let emails: { to: string[]; subject: string; text: string }[];
let later: Promise<void>[];
const settled = () => Promise.all(later.splice(0));
let adminToken: string;
const serverOn = (d: typeof db): Server => ({
  auth: makeAuth(d, { secret: 'test-secret-test-secret-test-secret', send: async (email, code) => void (mail[email] = code) }),
  teamCode: 'team',
  adminEmail: 'admin@example.com',
  mail: async (to, subject, text) => void emails.push({ to, subject, text }),
  later: (task) => void later.push(task()),
});
beforeEach(async () => {
  db = createClient({ url: ':memory:' });
  mail = {};
  emails = [];
  later = [];
  adminToken = '';
  server = serverOn(db);
  await db.batch(SCHEMA, 'write');
  await migrateAccounts(db, server.auth, server.adminEmail);
});

const call = (method: string, path: string, body?: unknown, code = 'team') =>
  handle(new Request(`http://x/api${path}`, { method, headers: { 'content-type': 'application/json', ...(code && { authorization: `Bearer ${code}` }) }, body: body ? JSON.stringify(body) : undefined }), db, server);
// A fetch the API's calls to Square and Clover reach instead of the network.
const asFetch = (f: (url: string, init?: RequestInit) => Promise<Response>) =>
  Object.assign((input: RequestInfo | URL, init?: RequestInit) => f(String(input), init), { preconnect: fetch.preconnect });
const json = async (method: string, path: string, body?: unknown, code?: string) => (await call(method, path, body, code)).json();
const PASSWORD = 'correct horse battery';
// Signs in with a password, as the app does, and returns the session token it then sends as the bearer.
const signIn = async (email: string, password = PASSWORD) => {
  const res = await call('POST', '/auth/sign-in/email', { email, password }, '');
  return res.ok ? String((await res.json()).token) : '';
};
// A first password (or a forgotten one), set with the code emailed to the address.
const setPassword = async (email: string, password = PASSWORD) => {
  expect((await call('POST', '/auth/email-otp/send-verification-otp', { email, type: 'forget-password' }, '')).status).toBe(200);
  return (await call('POST', '/auth/email-otp/reset-password', { email, otp: mail[email] ?? 'none', password }, '')).status;
};
const admin = async () => {
  if (!adminToken) {
    await setPassword('admin@example.com');
    adminToken = await signIn('admin@example.com');
  }
  return adminToken;
};
const addStore = async (name: string) => call('POST', '/stores', { name }, await admin());

test('only the team code gets in', async () => {
  expect((await call('GET', '/stores', undefined, 'nope')).status).toBe(401);
  expect((await call('GET', '/stores', undefined, '')).status).toBe(401);
  expect((await call('GET', '/stores')).status).toBe(200);
});

test('a store counts its products out (0) and low (1 to 3)', async () => {
  await addStore('Downtown');
  for (const name of ['A', 'B', 'C', 'D']) await call('POST', '/products', { name });
  await call('POST', '/set', { storeId: 1, productId: 2, count: 3 });
  await call('POST', '/set', { storeId: 1, productId: 3, count: 4 });
  // A has no stock row (0, out), B is 3 (low), C is 4 (neither), D is set to 0 (out).
  await call('POST', '/set', { storeId: 1, productId: 4, count: 0 });
  expect(await json('GET', '/stores')).toEqual([{ id: 1, name: 'Downtown', out: 2, low: 1, status: 'unsynced', toConfirm: 0, matched: 0, connected: false }]);
});

test('+/− never goes below 0, and adds up when two people tap at once', async () => {
  await addStore('Downtown');
  await call('POST', '/products', { name: 'Decaf' });
  await call('POST', '/adjust', { storeId: 1, productId: 1, delta: -2 });
  await Promise.all([1, 1, 1].map((delta) => call('POST', '/adjust', { storeId: 1, productId: 1, delta })));
  expect(await json('GET', '/stores/1/stock')).toEqual([{ id: 1, name: 'Decaf', count: 3 }]);
});

test('a queued change sent twice counts once and is kept in the history', async () => {
  await addStore('Downtown');
  await call('POST', '/products', { name: 'Decaf' });
  const change = { storeId: 1, productId: 1, delta: 2, changeId: 'phone-a-1' };
  // Two sends at once (a retry racing its lost reply) and one later: all answered OK, applied once.
  const sends = await Promise.all([call('POST', '/adjust', change), call('POST', '/adjust', change)]);
  expect(sends.map((r) => r.status)).toEqual([200, 200]);
  expect((await call('POST', '/adjust', change)).status).toBe(200);
  await call('POST', '/adjust', { ...change, delta: -5, changeId: 'phone-b-1' });
  expect(await json('GET', '/stores/1/stock')).toEqual([{ id: 1, name: 'Decaf', count: 0 }]);
  const history = (await db.execute('SELECT id, delta FROM stock_changes ORDER BY id')).rows.map((r) => [r.id, r.delta]);
  expect(history).toEqual([['phone-a-1', 2], ['phone-b-1', -5]]);
  // A new change for a removed store is refused, so the device can drop it; a bad ID never gets in.
  await call('DELETE', '/stores/1', undefined, await admin());
  expect((await call('POST', '/adjust', { ...change, changeId: 'phone-a-2' })).status).toBe(409);
  expect((await call('POST', '/adjust', { ...change, changeId: 'no spaces' })).status).toBe(400);
  expect((await db.execute('SELECT count(*) AS n FROM stock_changes')).rows[0].n).toBe(2);
});

test('a batch of changes applies in order, once each, and stops at a kind it does not know', async () => {
  await addStore('Downtown');
  await call('POST', '/products', { name: 'Decaf' });
  const tap = (id: string, delta: number, productId = 1) => ({ id, kind: 'adjust', storeId: 1, productId, delta });
  const batch = async (changes: unknown[]) => (await json('POST', '/changes', { changes })).results;
  // -5 at 0 stays 0, then +3: order matters. The resend of c1 and a tap on a missing product apply nothing.
  expect(await batch([tap('c1', -5), tap('c2', 3), tap('c1', -5), tap('c3', 1, 9), { id: 'c4', kind: 'adjust' }])).toEqual([
    { id: 'c1', ok: true },
    { id: 'c2', ok: true },
    { id: 'c1', ok: true },
    { id: 'c3', ok: false, error: 'That product or store was removed. The list is up to date now.' },
    { id: 'c4', ok: false, error: 'Invalid request.' },
  ]);
  // A kind from a newer app: kept for later, and nothing after it runs.
  expect(await batch([{ id: 'c5', kind: 'rename' }, tap('c6', 1)])).toEqual([{ id: 'c5', ok: false, retry: true, error: 'This server can’t take that change yet.' }]);
  expect(await json('GET', '/stores/1/stock')).toEqual([{ id: 1, name: 'Decaf', count: 3 }]);
  // A tap sent one at a time by an older build counts once against the same history.
  expect((await call('POST', '/adjust', { storeId: 1, productId: 1, delta: 1, changeId: 'c2' })).status).toBe(200);
  expect((await db.execute('SELECT id FROM stock_changes ORDER BY id')).rows.map((r) => r.id)).toEqual(['c1', 'c2']);
  expect((await call('POST', '/changes', { changes: [] })).status).toBe(400);
});

test('a stock read says which of the waiting changes it already counts', async () => {
  await addStore('Downtown');
  await call('POST', '/products', { name: 'Decaf' });
  await addStore('Uptown');
  await json('POST', '/changes', { changes: [{ id: 'c1', kind: 'adjust', storeId: 1, productId: 1, delta: 2 }, { id: 'c2', kind: 'adjust', storeId: 2, productId: 1, delta: 1 }] });
  expect(await json('GET', '/stores/1/stock?ids=text&waiting=c1,c2,c9,bad%20id')).toEqual({ lines: [{ id: '1', name: 'Decaf', count: 2 }], applied: ['c1'] });
  expect(await json('GET', '/stores/1/stock?ids=text&waiting=')).toEqual({ lines: [{ id: '1', name: 'Decaf', count: 2 }], applied: [] });
  expect(await json('GET', '/stores/1/stock?ids=text')).toEqual([{ id: '1', name: 'Decaf', count: 2 }]);
});

test('a store or product added on a phone keeps its UUID, and a name already on the list is refused', async () => {
  const batch = async (changes: unknown[]) => (await json('POST', '/changes', { changes })).results;
  const add = (id: string, list: string, name: string) => ({ id, kind: 'add', list, name });
  const tap = (id: string, storeId: unknown, productId: unknown, delta: number) => ({ id, kind: 'adjust', storeId, productId, delta });
  const p = '6f1c2a9e-0000-4000-8000-000000000001';
  const st = '6f1c2a9e-0000-4000-8000-000000000002';
  // Phone A adds both, then taps the new product at the new store: +2, then a typed 7 sent as +5.
  expect((await json('POST', '/changes', { changes: [add(p, 'products', 'Oat milk'), add(st, 'stores', 'Uptown'), tap('t1', st, p, 2), tap('t2', st, p, 5)] }, await admin())).results).toEqual([
    { id: p, ok: true },
    { id: st, ok: true },
    { id: 't1', ok: true },
    { id: 't2', ok: true },
  ]);
  // Phone B added the same name offline under its own UUID: refused, and its tap on it finds nothing.
  // A resend of A's add is the same row.
  expect(await batch([add('b-1', 'products', ' oat MILK '), tap('t3', st, 'b-1', 1), add(p, 'products', 'Oat milk')])).toEqual([
    { id: 'b-1', ok: false, error: '“Oat milk” is already on the list.' },
    { id: 't3', ok: false, error: 'That product or store was removed. The list is up to date now.' },
    { id: p, ok: true },
  ]);
  expect(await json('GET', '/products?ids=text')).toEqual([{ id: p, name: 'Oat milk', out: 0, low: 0 }]);
  expect(await json('GET', `/stores/${st}/stock?ids=text`)).toEqual([{ id: p, name: 'Oat milk', count: 7 }]);
  // A build already on a phone sees only numbered rows, as numbers; its adds take the next number.
  expect(await json('GET', '/products')).toEqual([]);
  expect((await call('POST', '/products', { name: 'Decaf' })).status).toBe(201);
  expect(await json('GET', '/products')).toEqual([{ id: 1, name: 'Decaf', out: 0, low: 0 }]);
  expect((await call('POST', '/adjust', { storeId: st, productId: 1, delta: 3 })).status).toBe(200);
  expect(await json('GET', `/stores/${st}/stock?ids=text`)).toEqual([
    { id: '1', name: 'Decaf', count: 3 },
    { id: p, name: 'Oat milk', count: 7 },
  ]);
  // A bad list or name never gets in, and deleting by UUID deletes the row and its counts.
  expect(await batch([add('x1', 'vendors', 'A'), add('x2', 'stores', ' ')])).toEqual([
    { id: 'x1', ok: false, error: 'Enter a name of up to 100 characters.' },
    { id: 'x2', ok: false, error: 'Enter a name of up to 100 characters.' },
  ]);
  expect((await call('DELETE', `/products/${p}`)).status).toBe(200);
  expect(await json('GET', `/stores/${st}/stock?ids=text`)).toEqual([{ id: '1', name: 'Decaf', count: 3 }]);
});

test('a deleted number is never reused, so a late tap for it never lands on another item', async () => {
  await addStore('Downtown');
  await call('POST', '/products', { name: 'Decaf' });
  await call('POST', '/products', { name: 'Oat milk' });
  await call('DELETE', '/products/2');
  await call('POST', '/products', { name: 'Chai' });
  expect(await json('GET', '/products')).toEqual([
    { id: 3, name: 'Chai', out: 0, low: 0 },
    { id: 1, name: 'Decaf', out: 0, low: 0 },
  ]);
  // A tap queued for Oat milk before it was deleted arrives late: refused, and Chai stays at 0.
  expect((await call('POST', '/adjust', { storeId: 1, productId: 2, delta: 5, changeId: 'late-1' })).status).toBe(409);
  expect(await json('GET', '/stores/1/stock')).toEqual([
    { id: 3, name: 'Chai', count: 0 },
    { id: 1, name: 'Decaf', count: 0 },
  ]);
  // An add whose ID is another row's is refused, not taken as a resend of it.
  expect((await json('POST', '/changes', { changes: [{ id: '1', kind: 'add', list: 'products', name: 'Brand new' }] })).results).toEqual([
    { id: '1', ok: false, error: 'Invalid request.' },
  ]);
  // Old builds' store totals count only the products they see: Decaf and Chai, not a phone-added Mocha.
  await json('POST', '/changes', { changes: [{ id: 'u-1', kind: 'add', list: 'products', name: 'Mocha' }] });
  expect(await json('GET', '/stores')).toEqual([{ id: 1, name: 'Downtown', out: 2, low: 0, status: 'unsynced', toConfirm: 0, matched: 0, connected: false }]);
  expect(await json('GET', '/stores?ids=text')).toEqual([{ id: '1', name: 'Downtown', out: 3, low: 0, status: 'unsynced', toConfirm: 0, matched: 0, connected: false }]);
});

test('a database from before text IDs keeps its rows, numbered as before', async () => {
  db = createClient({ url: ':memory:' });
  server = serverOn(db);
  await db.batch(
    [
      'CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)',
      'CREATE TABLE stores (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)',
      'CREATE TABLE stock (store_id INTEGER NOT NULL, product_id INTEGER NOT NULL, count INTEGER NOT NULL CHECK (count >= 0), PRIMARY KEY (store_id, product_id))',
      "INSERT INTO stores (name) VALUES ('Downtown'), ('Airport'), ('Closed')",
      "DELETE FROM stores WHERE name = 'Closed'",
      "INSERT INTO products (name) VALUES ('Decaf')",
      'INSERT INTO stock VALUES (2, 1, 4)',
    ],
    'write',
  );
  await migrate(db);
  await migrate(db); // a second start changes nothing
  await migrateAccounts(db, server.auth, server.adminEmail);
  expect(await json('GET', '/stores/2/stock')).toEqual([{ id: 1, name: 'Decaf', count: 4 }]);
  expect((await call('POST', '/adjust', { storeId: 2, productId: 1, delta: 1, changeId: 'c1' })).status).toBe(200);
  expect(await json('GET', '/stores?ids=text')).toEqual([
    { id: '2', name: 'Airport', out: 0, low: 0, status: 'unsynced', toConfirm: 0, matched: 0, connected: false },
    { id: '1', name: 'Downtown', out: 1, low: 0, status: 'unsynced', toConfirm: 0, matched: 0, connected: false },
  ]);
  expect((await db.execute("SELECT typeof(store_id) AS t, count FROM stock")).rows.map((r) => [r.t, r.count])).toEqual([['text', 5]]);
  expect((await addStore('Uptown')).status).toBe(201);
  // Store 3 was deleted before the move, so it's never handed out again.
  expect((await db.execute("SELECT id FROM stores WHERE name = 'Uptown'")).rows[0].id).toBe('4');
});

test('a count for a removed store is refused, and removing a store removes its counts', async () => {
  await addStore('Downtown');
  await call('POST', '/products', { name: 'Decaf' });
  await call('POST', '/set', { storeId: 1, productId: 1, count: 5 });
  expect((await call('DELETE', '/stores/1', undefined, await admin())).status).toBe(200);
  expect((await db.execute('SELECT count(*) AS n FROM stock')).rows[0].n).toBe(0);
  expect((await call('POST', '/adjust', { storeId: 1, productId: 1, delta: 1 })).status).toBe(409);
  expect((await db.execute('SELECT count(*) AS n FROM stock')).rows[0].n).toBe(0);
});

test('bad input is refused', async () => {
  await addStore('Downtown');
  await call('POST', '/products', { name: 'Decaf' });
  expect((await addStore('x'.repeat(101))).status).toBe(400);
  expect((await addStore('   ')).status).toBe(400);
  // A name already there, in any case, is refused; the same name in the other list is fine.
  const dup = await addStore(' downtown ');
  expect(dup.status).toBe(409);
  expect((await dup.json()).error).toBe('“Downtown” is already on the list.');
  expect((await call('POST', '/products', { name: 'Downtown' })).status).toBe(201);
  expect((await call('POST', '/set', { storeId: 1, productId: 1, count: 1_000_001 })).status).toBe(400);
  expect((await call('POST', '/set', { storeId: 1, productId: 1, count: 1.5 })).status).toBe(400);
  expect((await call('DELETE', '/stores/1.5')).status).toBe(400);
  expect((await call('GET', '/stores/1.5/stock')).status).toBe(400);
  expect((await call('POST', '/changes', { changes: [{ id: 'c9', kind: 'adjust', storeId: 1, productId: 1, delta: 1.5 }] })).status).toBe(200);
  expect((await call('GET', '/nowhere')).status).toBe(404);
});

const tokens = async (table: string) =>
  Promise.all(
    (await db.execute(`SELECT merchant_id, access_token, refresh_token, store_id FROM ${table} ORDER BY merchant_id`)).rows.map(async (r) => {
      expect([String(r.access_token).slice(0, 3), String(r.refresh_token).slice(0, 3)]).toEqual(['v1.', 'v1.']);
      return [r.merchant_id, await unseal(TOKEN_ENCRYPTION_KEY, String(r.access_token)), await unseal(TOKEN_ENCRYPTION_KEY, String(r.refresh_token)), r.store_id];
    }),
  );
const registers = async () =>
  (await db.execute('SELECT name, register, register_merchant_id, register_location_id FROM stores WHERE register IS NOT NULL ORDER BY name')).rows.map((r) => Array.from(r));
type Location = { id: string; name: string; status: string };
const squareAnswers = (locations: Location[], sent: unknown[] = []) =>
  asFetch(async (url, init) => {
    if (url.endsWith('/v2/locations')) {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer a1');
      return Response.json({ locations });
    }
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ merchant_id: 'M1', access_token: 'a1', refresh_token: 'r1', expires_at: '2027-01-02T00:00:00Z' });
  });
const CO_OP: Location = { id: 'L1', name: 'Co-op', status: 'ACTIVE' };
const syncedBySquare = (store: string) =>
  db.batch(
    [
      { sql: "INSERT INTO square_connections VALUES ('m1', 'a', 'r', '2030-01-01', 0, ?)", args: [store] },
      { sql: "UPDATE stores SET register = 'square', register_merchant_id = 'm1' WHERE id = ?", args: [store] },
    ],
    'write',
  );

const connectLinks = async () => {
  await addStore('Co-op');
  expect((await call('GET', '/stores/1/connect')).status).toBe(403);
  expect((await call('GET', '/stores/9/connect', undefined, await admin())).status).toBe(409);
  const res = await call('GET', '/stores/1/connect', undefined, await admin());
  expect(res.status).toBe(200);
  const links: { clover: string; square: string } = await res.json();
  return links;
};

test('a store owner approves read-only Square access, and only their own browser can finish it', async () => {
  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const links = await connectLinks();
  expect(links.square.startsWith('/square/connect?link=')).toBe(true);
  expect((await get('/square/connect')).status).toBe(400);
  expect((await get(links.square.replace('link=1', 'link=other'))).status).toBe(400);
  const start = await get(links.square);
  expect(start.status).toBe(302);
  const to = new URL(start.headers.get('location')!);
  expect(to.origin + to.pathname).toBe('https://connect.squareup.com/oauth2/authorize');
  expect(to.searchParams.get('scope')!.split(' ').every((s) => s.endsWith('_READ'))).toBe(true);
  expect(to.searchParams.has('session')).toBe(false);
  const state = to.searchParams.get('state')!;
  const cookie = start.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(cookie.startsWith(`square_state=${state}.`)).toBe(true);

  const sent: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = squareAnswers([CO_OP], sent);
  try {
    // No cookie, a wrong state, or a decline never reaches Square.
    expect((await get(`/square/callback?code=c&state=${state}`)).status).toBe(400);
    expect((await get('/square/callback?code=c&state=other', cookie)).status).toBe(400);
    expect((await get(`/square/callback?code=c&state=${state}`, `square_state=${state}`)).status).toBe(400);
    expect((await get('/square/callback?error=access_denied', cookie)).status).toBe(200);
    expect(sent).toEqual([]);
    const stub = globalThis.fetch;
    globalThis.fetch = asFetch(() => Promise.reject(new Error('offline')));
    expect((await get(`/square/callback?code=c&state=${state}`, cookie)).status).toBe(502);
    globalThis.fetch = stub;
    const done = await get(`/square/callback?code=c&state=${state}`, `a=b; ${cookie}`);
    expect(done.status).toBe(200);
    expect(sent).toEqual([{ client_id: 'app', client_secret: 'secret', code: 'c', grant_type: 'authorization_code' }]);
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(await tokens('square_connections')).toEqual([['M1', 'a1', 'r1', '1']]);
  expect(await registers()).toEqual([['Co-op', 'square', 'M1', 'L1']]);
});

test('a Square account with several locations sets the linked store’s and adds a store of its own for each other, once', async () => {
  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const links = await connectLinks();
  await addStore('Airport');
  await db.execute("INSERT INTO store_requests VALUES ('q1', 'offbyone', 'Airport', 'Ann', 'ann@example.com', '', 'square', 'link_sent', '', '2', 0)");
  const approve = async (locations: Location[]) => {
    const start = await get(links.square);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    const realFetch = globalThis.fetch;
    globalThis.fetch = squareAnswers(locations);
    try {
      return (await get(`/square/callback?code=c&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '')).status;
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const downtown = { id: 'L0', name: 'Downtown', status: 'ACTIVE' };
  const airport = { id: 'L2', name: 'airport', status: 'ACTIVE' };
  const closed = { id: 'L3', name: 'Closed', status: 'INACTIVE' };
  const otherCoOp = { id: 'L4', name: 'co-op ', status: 'ACTIVE' };
  expect(await approve([downtown, otherCoOp, CO_OP, airport, closed])).toBe(200);
  const expected = [
    ['Co-op', 'square', 'M1', 'L1'],
    ['Downtown', 'square', 'M1', 'L0'],
    ['airport 2', 'square', 'M1', 'L2'],
    ['co-op 2', 'square', 'M1', 'L4'],
  ];
  expect(await registers()).toEqual(expected);
  expect((await db.execute("SELECT status FROM store_requests WHERE id = 'q1'")).rows[0].status).toBe('link_sent');
  expect(await approve([downtown, otherCoOp, CO_OP, airport, closed])).toBe(200);
  expect(await approve([airport, downtown, CO_OP, otherCoOp])).toBe(200);
  expect(await registers()).toEqual(expected);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(5);
  expect((await db.execute("SELECT count(*) AS n FROM org_stores WHERE store_id IN (SELECT id FROM stores WHERE name = 'Downtown')")).rows[0].n).toBe(0);
  const downtownId = String((await db.execute("SELECT id FROM stores WHERE name = 'Downtown'")).rows[0].id);
  expect((await addStore('Downtown')).status).toBe(201);
  expect((await call('DELETE', `/stores/${downtownId}`, undefined, await admin())).status).toBe(200);
  expect((await call('POST', '/requests', { store: 'Downtown' }, await admin())).status).toBe(201);
  expect((await db.execute('SELECT store_id FROM org_stores WHERE store_id = ?', [downtownId])).rows.length).toBe(1);
  expect(await approve([])).toBe(409);
  expect(await approve([airport, closed])).toBe(409);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(5);
  const long = 'L'.repeat(100);
  expect(await approve([downtown, CO_OP, airport, otherCoOp, { id: 'L5', name: long, status: 'ACTIVE' }, { id: 'L6', name: long, status: 'ACTIVE' }])).toBe(200);
  const names = (await db.execute("SELECT name FROM stores WHERE register_location_id IN ('L5', 'L6') ORDER BY register_location_id")).rows.map((r) => String(r.name));
  expect(names).toEqual([long, `${'L'.repeat(98)} 2`]);
  expect((await call('POST', '/requests', { store: names[1], ownerName: 'Ann', ownerEmail: 'ann@example.com', register: 'square' }, await admin())).status).toBe(201);
  expect(await approve([downtown, CO_OP, airport, otherCoOp, { id: 'L7', name: `${'A'.repeat(99)} B`, status: 'ACTIVE' }])).toBe(200);
  expect((await db.execute("SELECT name FROM stores WHERE register_location_id = 'L7'")).rows[0].name).toBe('A'.repeat(99));
});

const approveAtOnce = async (stores: string[], answer: (code: string) => { merchant: string; locations: Location[] }) => {
  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  for (const name of stores) await addStore(name);
  const starts = await Promise.all(
    stores.map(async (_, n) => {
      const links: { square: string } = await json('GET', `/stores/${n + 1}/connect`, undefined, await admin());
      const start = await get(links.square);
      return { state: new URL(start.headers.get('location') ?? '').searchParams.get('state'), cookie: start.headers.get('set-cookie')?.split(';')[0] ?? '' };
    }),
  );
  let arrived = 0;
  let allAsked = () => {};
  const all = new Promise<void>((resolve) => (allAsked = resolve));
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (url, init) => {
    const code = new Headers(init?.headers).get('authorization')?.slice('Bearer a'.length) ?? JSON.parse(String(init?.body)).code;
    if (url.endsWith('/v2/locations')) {
      if (++arrived === stores.length) allAsked();
      await all;
      return Response.json({ locations: answer(code).locations });
    }
    return Response.json({ merchant_id: answer(code).merchant, access_token: `a${code}`, refresh_token: 'r', expires_at: '2027-01-02T00:00:00Z' });
  });
  try {
    return (await Promise.all(starts.map((s, n) => get(`/square/callback?code=${n + 1}&state=${s.state}`, s.cookie)))).map((r) => r.status);
  } finally {
    globalThis.fetch = realFetch;
  }
};

test('Square accounts approved at once never make two stores with one name, and each gets all its locations', async () => {
  const statuses = await approveAtOnce(['Co-op', 'Market', 'Bakery', 'Deli'], (code) => ({
    merchant: `M${code}`,
    locations: [
      { id: `own${code}`, name: ['Co-op', 'Market', 'Bakery', 'Deli'][Number(code) - 1], status: 'ACTIVE' },
      { id: `down${code}`, name: 'Downtown', status: 'ACTIVE' },
    ],
  }));
  expect(statuses).toEqual([200, 200, 200, 200]);
  expect((await db.execute("SELECT name FROM stores WHERE register_location_id LIKE 'down%' ORDER BY name")).rows.map((r) => String(r.name))).toEqual(['Downtown', 'Downtown 2', 'Downtown 3', 'Downtown 4']);
});

test('a store whose location another approval filed under a new store claims it back through its own link', async () => {
  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const coOp = await connectLinks();
  await addStore('Airport');
  await db.execute("INSERT INTO store_requests VALUES ('q1', 'offbyone', 'Airport', 'Ann', 'ann@example.com', '', 'square', 'link_sent', '', '2', 0)");
  const airportLinks: { square: string } = await json('GET', '/stores/2/connect', undefined, await admin());
  const approve = async (link: string, locations: Location[]) => {
    const start = await get(link);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    const realFetch = globalThis.fetch;
    globalThis.fetch = squareAnswers(locations);
    try {
      return (await get(`/square/callback?code=c&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '')).status;
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const airport = { id: 'L2', name: 'Airport', status: 'ACTIVE' };
  expect(await approve(coOp.square, [CO_OP, airport])).toBe(200);
  expect(await registers()).toEqual([['Airport 2', 'square', 'M1', 'L2'], ['Co-op', 'square', 'M1', 'L1']]);
  expect(await approve(airportLinks.square, [CO_OP, airport])).toBe(200);
  expect(await registers()).toEqual([['Airport', 'square', 'M1', 'L2'], ['Co-op', 'square', 'M1', 'L1']]);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(2);
  expect((await db.execute("SELECT status FROM store_requests WHERE id = 'q1'")).rows[0].status).toBe('connected');
  expect(await approve(coOp.square, [CO_OP, airport])).toBe(200);
  expect(await registers()).toEqual([['Airport', 'square', 'M1', 'L2'], ['Co-op', 'square', 'M1', 'L1']]);
});

test('a store that knew only its Square merchant claims its location back, and a numbered store it replaces stays retired', async () => {
  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const coOp = await connectLinks();
  await addStore('Terminal');
  await addStore('Airport');
  const link = async (id: string) => ((await json('GET', `/stores/${id}/connect`, undefined, await admin())) satisfies { square: string }).square;
  const approve = async (square: string, locations: Location[]) => {
    const start = await get(square);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    const realFetch = globalThis.fetch;
    globalThis.fetch = squareAnswers(locations);
    try {
      return (await get(`/square/callback?code=c&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '')).status;
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  await db.execute("UPDATE stores SET register = 'square', register_merchant_id = 'M1' WHERE id = '1'");
  const terminal = { id: 'L2', name: 'Terminal', status: 'ACTIVE' };
  expect(await approve(await link('2'), [CO_OP, terminal])).toBe(200);
  expect(await registers()).toEqual([['Co-op', 'square', 'M1', null], ['Co-op 2', 'square', 'M1', 'L1'], ['Terminal', 'square', 'M1', 'L2']]);
  expect(await approve(coOp.square, [CO_OP, terminal])).toBe(200);
  expect(await registers()).toEqual([['Co-op', 'square', 'M1', 'L1'], ['Terminal', 'square', 'M1', 'L2']]);

  const airport = { id: 'L3', name: 'Airport', status: 'ACTIVE' };
  expect(await approve(await link('3'), [airport])).toBe(200);
  expect((await call('DELETE', '/stores/3', undefined, await admin())).status).toBe(200);
  await db.execute("UPDATE stores SET register_location_id = NULL WHERE id = '2'");
  expect(await approve(await link('2'), [airport])).toBe(200);
  expect(await registers()).toEqual([['Co-op', 'square', 'M1', 'L1'], ['Terminal', 'square', 'M1', 'L3']]);
  expect((await addStore('Unrelated')).status).toBe(201);
  expect((await db.execute("SELECT id FROM stores WHERE name = 'Unrelated'")).rows[0].id).toBe('4');
});

test('a location filed under a store a business already uses stays there', async () => {
  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const coOp = await connectLinks();
  await addStore('Airport');
  const airportLinks: { square: string } = await json('GET', '/stores/2/connect', undefined, await admin());
  const approve = async (link: string) => {
    const start = await get(link);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    const realFetch = globalThis.fetch;
    globalThis.fetch = squareAnswers([CO_OP, { id: 'L2', name: 'Airport', status: 'ACTIVE' }]);
    try {
      return (await get(`/square/callback?code=c&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '')).status;
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  expect(await approve(coOp.square)).toBe(200);
  expect((await call('POST', '/requests', { store: 'Airport 2' })).status).toBe(201);
  expect(await approve(airportLinks.square)).toBe(409);
  expect(await registers()).toEqual([['Airport 2', 'square', 'M1', 'L2'], ['Co-op', 'square', 'M1', 'L1']]);
});

test('a store deleted while Square answers gets no connection and adds no stores', async () => {
  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const links = await connectLinks();
  const start = await get(links.square);
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  const answer = squareAnswers([CO_OP, { id: 'L2', name: 'Downtown', status: 'ACTIVE' }]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (url, init) => {
    if (url.endsWith('/v2/locations')) expect((await call('DELETE', '/stores/1', undefined, await admin())).status).toBe(200);
    return answer(url, init);
  });
  try {
    expect((await get(`/square/callback?code=c&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '')).status).toBe(400);
  } finally {
    globalThis.fetch = realFetch;
  }
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(0);
  expect((await db.execute('SELECT count(*) AS n FROM square_connections')).rows[0].n).toBe(0);
});

test('one Square location approved from two stores at once goes to one of them, and the other is refused', async () => {
  const statuses = await approveAtOnce(['Co-op', 'Market'], () => ({ merchant: 'M1', locations: [CO_OP] }));
  expect(statuses.toSorted()).toEqual([200, 409]);
  expect(await registers()).toEqual([[statuses[0] === 200 ? 'Co-op' : 'Market', 'square', 'M1', 'L1']]);
});

test('tokens saved before encryption are sealed once, and their stores learn their register', async () => {
  await addStore('Co-op');
  await addStore('Airport');
  await db.batch(
    [
      "INSERT INTO square_connections VALUES ('M1', 'a1', 'r1', '2027-01-02T00:00:00Z', 0, '1')",
      "INSERT INTO clover_connections VALUES ('M2', 'a2', '', 0, 0, '2')",
      'ALTER TABLE stores DROP COLUMN register',
      'ALTER TABLE stores DROP COLUMN register_merchant_id',
      'ALTER TABLE stores DROP COLUMN register_location_id',
    ],
    'write',
  );
  await migrateAccounts(db, server.auth, server.adminEmail);
  await sealTokens(db, TOKEN_ENCRYPTION_KEY);
  const once = (await db.execute('SELECT access_token FROM clover_connections')).rows[0].access_token;
  await sealTokens(db, TOKEN_ENCRYPTION_KEY);
  expect((await db.execute('SELECT access_token FROM clover_connections')).rows[0].access_token).toBe(once);
  expect(await tokens('square_connections')).toEqual([['M1', 'a1', 'r1', '1']]);
  expect(await tokens('clover_connections')).toEqual([['M2', 'a2', '', '2']]);
  expect(await registers()).toEqual([
    ['Airport', 'clover', 'M2', null],
    ['Co-op', 'square', 'M1', null],
  ]);
  expect((await json('GET', '/stores?ids=text')).map((s: { status: string }) => s.status)).toEqual(['synced', 'synced']);
});

test('an approve link works only as signed, until it expires, and while its store exists', async () => {
  Object.assign(process.env, { CLOVER_APP_ID: 'app', CLOVER_APP_SECRET: 'secret', SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', CLOVER_ENV: '', SQUARE_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const links = await connectLinks();
  const signature = links.clover.slice(links.clover.lastIndexOf('.') + 1);
  const flipped = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
  expect((await get(links.clover.replace(signature, flipped))).status).toBe(400);
  expect((await get(links.clover.replace(/link=1\.\d+/, `link=1.${Date.now() + 365 * 86_400_000}`))).status).toBe(400);
  try {
    setSystemTime(new Date(Date.now() + 31 * 86_400_000));
    expect((await get(links.clover)).status).toBe(400);
    expect((await get(links.square)).status).toBe(400);
  } finally {
    setSystemTime();
  }
  const start = await get(links.clover);
  expect(start.status).toBe(302);
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  const cookie = start.headers.get('set-cookie')?.split(';')[0] ?? '';
  const squareStart = await get(links.square);
  const squareState = new URL(squareStart.headers.get('location') ?? '').searchParams.get('state');
  const squareCookie = squareStart.headers.get('set-cookie')?.split(';')[0] ?? '';
  const realFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = asFetch(async (url) => (sent.push(url), Response.json({})));
  try {
    expect((await call('DELETE', '/stores/1', undefined, await admin())).status).toBe(200);
    expect((await get(`/clover/callback?code=c&merchant_id=M1&state=${state}`, cookie)).status).toBe(400);
    expect((await get(`/square/callback?code=c&state=${squareState}`, squareCookie)).status).toBe(400);
    expect((await get(links.square)).status).toBe(400);
    expect(sent).toEqual([]);
    expect((await db.execute('SELECT count(*) AS n FROM clover_connections')).rows[0].n).toBe(0);
    db.close();
    const down = await get(`/clover/callback?code=c&merchant_id=M1&state=${state}`, cookie);
    expect(down.status).toBe(502);
    expect(await down.text()).toContain('Open the approve link again.');
    expect((await get(`/square/callback?code=c&state=${squareState}`, squareCookie)).status).toBe(502);
    expect(sent).toEqual([]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a store owner approves read-only Clover access, and only their own browser can finish it', async () => {
  Object.assign(process.env, { CLOVER_APP_ID: 'app', CLOVER_APP_SECRET: 'secret', CLOVER_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const links = await connectLinks();
  expect((await get('/clover/connect')).status).toBe(400);
  const start = await get(links.clover);
  expect(start.status).toBe(302);
  const to = new URL(start.headers.get('location')!);
  expect(to.origin + to.pathname).toBe('https://www.clover.com/oauth/v2/authorize');
  const state = to.searchParams.get('state')!;
  const cookie = start.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(cookie.startsWith(`clover_state=${state}.`)).toBe(true);

  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  // The token opens merchant M1 only.
  globalThis.fetch = asFetch(async (url, init) => {
    sent.push(`${url} ${init?.body ?? new Headers(init?.headers).get('authorization')}`);
    if (url.endsWith('/oauth/v2/token')) return Response.json({ access_token: 'a1', refresh_token: 'r1', access_token_expiration: 1_900_000_000 });
    return new Response(null, { status: url.endsWith('/v3/merchants/M1') ? 200 : 401 });
  });
  const ok = `code=c&merchant_id=M1&state=${state}`;
  try {
    // No cookie, a wrong state, or a decline never reaches Clover.
    expect((await get(`/clover/callback?${ok}`)).status).toBe(400);
    expect((await get(`/clover/callback?code=c&merchant_id=M1&state=other`, cookie)).status).toBe(400);
    expect((await get(`/clover/callback?${ok}`, `clover_state=${state}`)).status).toBe(400);
    expect((await get('/clover/callback?error=access_denied', cookie)).status).toBe(200);
    expect(sent).toEqual([]);
    // A merchant_id the token doesn't open is refused.
    expect((await get(`/clover/callback?code=c&merchant_id=M2&state=${state}`, cookie)).status).toBe(502);
    sent.length = 0;
    expect((await get(`/clover/callback?${ok}`, `a=b; ${cookie}`)).status).toBe(200);
    expect(sent).toEqual([
      `https://api.clover.com/oauth/v2/token ${JSON.stringify({ client_id: 'app', client_secret: 'secret', code: 'c' })}`,
      'https://api.clover.com/v3/merchants/M1 Bearer a1',
    ]);
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(await tokens('clover_connections')).toEqual([['M1', 'a1', 'r1', '1']]);
  expect(await registers()).toEqual([['Co-op', 'clover', 'M1', null]]);
});

test('a Clover store reads as its categories, items and paid sales, refreshing an expired token first', async () => {
  Object.assign(process.env, { CLOVER_APP_ID: 'app', CLOVER_APP_SECRET: 'secret', CLOVER_ENV: 'sandbox' });
  await db.execute({ sql: "INSERT INTO clover_connections VALUES ('M1', ?, ?, 1000, 0, 's1')", args: [await seal(TOKEN_ENCRYPTION_KEY, 'old'), await seal(TOKEN_ENCRYPTION_KEY, 'r1')] });
  const auth: string[] = [];
  const realFetch = globalThis.fetch;
  // Like Clover's sandbox: a second request while one is in flight, and the first categories read, get 429.
  let [inFlight, limited] = [0, false];
  globalThis.fetch = asFetch(async (url, init) => {
    const u = new URL(url);
    expect(u.origin).toBe('https://apisandbox.dev.clover.com');
    if (inFlight++ > 0) return inFlight--, new Response(null, { status: 429 });
    await Promise.resolve();
    inFlight--;
    if (u.pathname.endsWith('/categories') && !limited) return (limited = true), new Response(null, { status: 429 });
    if (u.pathname === '/oauth/v2/refresh') {
      expect(JSON.parse(String(init?.body))).toEqual({ client_id: 'app', refresh_token: 'r1' });
      return Response.json({ access_token: 'new', refresh_token: 'r2', access_token_expiration: 1_900_000_000 });
    }
    auth.push(new Headers(init?.headers).get('authorization') ?? '');
    const offset = Number(u.searchParams.get('offset'));
    if (u.pathname.endsWith('/categories')) return Response.json({ elements: [{ id: 'C1', name: 'Jen’s Beans' }] });
    // Two pages: a full page of 1000, then the rest.
    if (u.pathname.endsWith('/items'))
      return Response.json({
        elements: offset === 0 ? Array.from({ length: 1000 }, (_, n) => ({ id: `I${n}`, name: `Item ${n}`, price: 100 })) : [{ id: 'X', name: 'Decaf', price: 1299, code: '0123', categories: { elements: [{ id: 'C1' }] } }],
      });
    expect(u.searchParams.get('filter')).toMatch(/^createdTime>=\d+$/);
    expect(u.searchParams.get('expand')).toBe('lineItems');
    return Response.json({
      elements: [
        { id: 'O1', state: 'locked', createdTime: 5, lineItems: { elements: [{ item: { id: 'X' }, name: 'Decaf', price: 1299 }, { item: { id: 'X' }, name: 'Decaf', price: 1299, refunded: true }, { name: 'Bulk', price: 800, unitQty: 2500 }] } },
        { id: 'O2', state: 'open', createdTime: 6, lineItems: { elements: [{ item: { id: 'X' }, name: 'Decaf', price: 1299 }] } },
      ],
    });
  });
  let reg;
  try {
    // A whole store's catalog and sales: never with the old team code, only for the admin.
    expect((await call('GET', '/clover/M1?days=3')).status).toBe(403);
    await setPassword('admin@example.com');
    const admin = await signIn('admin@example.com');
    expect((await call('GET', '/clover/M2', undefined, admin)).status).toBe(404);
    expect((await call('GET', '/clover/M1?days=91', undefined, admin)).status).toBe(400);
    const res = await call('GET', '/clover/M1?days=3', undefined, admin);
    expect(res.status).toBe(200);
    reg = await res.json();
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(new Set(auth)).toEqual(new Set(['Bearer new']));
  expect(reg.categories).toEqual([{ id: 'C1', name: 'Jen’s Beans' }]);
  expect(reg.items).toHaveLength(1001);
  expect(reg.items[1000]).toEqual({ id: 'X', name: 'Decaf', sku: '', barcode: '0123', cents: 1299, categoryIds: ['C1'] });
  // Only the paid order's line items count, less the refunded one; 2.5 units of $8.00 is $20.00.
  expect(reg.sales).toEqual([
    { orderId: 'O1', at: 5, itemId: 'X', name: 'Decaf', qty: 1, cents: 1299 },
    { orderId: 'O1', at: 5, itemId: '', name: 'Bulk', qty: 2.5, cents: 2000 },
  ]);
  expect(await tokens('clover_connections')).toEqual([['M1', 'new', 'r2', 's1']]);
});

// Adds a business with one person in it, as the admin screen (#22) will.
const addVendor = async (org: string, email: string) => {
  const now = new Date().toISOString();
  await db.batch(
    [
      { sql: "INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, ?1, ?1, ?2)", args: [org, now] },
      { sql: 'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, ?1, ?1, 1, ?2, ?2)', args: [email, now] },
      { sql: "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?1, 'owner', ?3)", args: [email, org, now] },
    ],
    'write',
  );
};

test('a sign-in code goes out through Resend as one email to the person who asked, and the code in it sets their password', async () => {
  const sent: { url: string; once: string | null; body: unknown }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (url, init) => {
    sent.push({ url, once: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)) });
    return Response.json({ data: [{ id: 'e1' }] });
  });
  server.auth = makeAuth(db, { secret: 'test-secret-test-secret-test-secret', send: codeMail(resend('key', 'Consign <hi@example.com>')) });
  try {
    expect((await call('POST', '/auth/email-otp/send-verification-otp', { email: 'admin@example.com', type: 'forget-password' }, '')).status).toBe(200);
    expect(sent.map((s) => [s.url, s.once])).toEqual([['https://api.resend.com/emails/batch', null]]);
    const [email] = [sent[0]?.body].flat();
    expect(email).toMatchObject({ from: 'Consign <hi@example.com>', to: ['admin@example.com'] });
    const code = /\b(\d{6}) is your Consign code\b/.exec(String(Reflect.get(Object(email), 'subject')))?.[1] ?? '';
    expect(String(Reflect.get(Object(email), 'text'))).toContain(`Your code to set your Consign password is ${code}.`);
    expect((await call('POST', '/auth/email-otp/reset-password', { email: 'admin@example.com', otp: code, password: PASSWORD }, '')).status).toBe(200);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('only people a business added can set a password and sign in; a code works once', async () => {
  // Nobody signs themselves up, and an address nobody added gets no email.
  expect((await call('POST', '/auth/sign-up/email', { email: 'stranger@example.com', password: PASSWORD, name: 'x' }, '')).status).not.toBe(200);
  expect(await setPassword('stranger@example.com')).not.toBe(200);
  expect(mail['stranger@example.com']).toBeUndefined();
  // Added by migration with no password yet: the emailed code sets the first one.
  expect(await signIn('admin@example.com')).toBe('');
  // A page's Origin needn't match the address the server sees: on Expo Hosting they differ.
  // Better Auth skips its origin check under NODE_ENV=test, so turn it back on as in production.
  const ctx = await server.auth.$context;
  expect('skipOriginCheck' in ctx).toBe(true);
  ctx.skipOriginCheck = false;
  const fromPage = await handle(new Request('http://x/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://page.example', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' }, body: JSON.stringify({ email: 'admin@example.com', password: PASSWORD }) }), db, server);
  expect((await fromPage.json()).code).toBe('INVALID_EMAIL_OR_PASSWORD');
  await call('POST', '/auth/email-otp/send-verification-otp', { email: 'admin@example.com', type: 'forget-password' }, '');
  const sent = mail['admin@example.com'];
  expect((await call('POST', '/auth/email-otp/reset-password', { email: 'admin@example.com', otp: sent === '000000' ? '111111' : '000000', password: PASSWORD }, '')).status).not.toBe(200);
  expect((await call('POST', '/auth/email-otp/reset-password', { email: 'admin@example.com', otp: sent, password: 'short' }, '')).status).not.toBe(200);
  // Three tries in 10 seconds is the limit, which also stops guessing; later, the right code works.
  expect((await call('POST', '/auth/email-otp/reset-password', { email: 'admin@example.com', otp: sent, password: PASSWORD }, '')).status).toBe(429);
  await db.execute('DELETE FROM rate_limit');
  expect((await call('POST', '/auth/email-otp/reset-password', { email: 'admin@example.com', otp: sent, password: PASSWORD }, '')).status).toBe(200);
  expect((await call('POST', '/auth/email-otp/reset-password', { email: 'admin@example.com', otp: sent, password: 'someone else 123' }, '')).status).not.toBe(200);
  // The code can't sign in by itself: a password is the one way in.
  expect((await call('POST', '/auth/sign-in/email-otp', { email: 'admin@example.com', otp: sent }, '')).status).toBe(404);
  expect(await signIn('admin@example.com', 'wrong password!')).toBe('');
  const token = await signIn('admin@example.com');
  expect(token).not.toBe('');
  // The origin check is off because no cookie session can exist: api.ts drops set-cookie going out and
  // cookie coming in, so a cookie Better Auth itself issued signs nobody in through it.
  const direct = await server.auth.handler(new Request('http://x/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.com', password: PASSWORD }) }));
  const cookie = direct.headers.get('set-cookie')?.split(';')[0] ?? '';
  expect(cookie).toContain('session_token=');
  await db.execute('DELETE FROM rate_limit');
  const viaApi = await call('POST', '/auth/sign-in/email', { email: 'admin@example.com', password: PASSWORD }, '');
  expect([viaApi.status, viaApi.headers.get('set-cookie')]).toEqual([200, null]);
  const viaCookie = await handle(new Request('http://x/api/auth/get-session', { headers: { cookie } }), db, server);
  expect(await viaCookie.json()).toBeNull();
  expect((await call('GET', '/stores', undefined, token)).status).toBe(200);
  expect((await call('GET', '/stores', undefined, `${token}x`)).status).toBe(401);
  // Signing out ends that token.
  expect((await call('POST', '/auth/sign-out', {}, token)).status).toBe(200);
  expect((await call('GET', '/stores', undefined, token)).status).toBe(401);
  // A reset ends every session, in case the old password was the problem.
  const other = await signIn('admin@example.com');
  await db.execute('DELETE FROM rate_limit');
  expect(await setPassword('admin@example.com', 'a brand new password')).toBe(200);
  expect((await call('GET', '/stores', undefined, other)).status).toBe(401);
  expect(await signIn('admin@example.com')).toBe('');
});

test('deleting an account takes its password and removes everything that names the person', async () => {
  const now = new Date().toISOString();
  expect(await setPassword('admin@example.com')).toBe(200);
  const token = await signIn('admin@example.com');
  const other = await signIn('admin@example.com');
  // Things that name the person: an invitation they sent, one sent to them, and an unused emailed code.
  await db.batch(
    [
      { sql: "INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) SELECT 'i1', ?1, 'new@example.com', 'member', 'pending', ?2, ?2, id FROM user", args: ['offbyone', now] },
      { sql: "INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) SELECT 'i2', ?1, 'admin@example.com', 'member', 'pending', ?2, ?2, id FROM user", args: ['offbyone', now] },
    ],
    'write',
  );
  await call('POST', '/auth/email-otp/send-verification-otp', { email: 'admin@example.com', type: 'forget-password' }, '');
  const count = async (table: string) => Number((await db.execute(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
  expect(await count('verification')).toBe(1);
  // Never without the password, even on a session from a minute ago; a wrong one deletes nothing.
  for (const [body, path] of [[{}, '/auth/delete-user'], [{ password: '' }, '/auth/delete-user'], [{}, '/auth/delete-user/'], [{ password: 'wrong password!' }, '/auth/delete-user']] as const) {
    expect((await call('POST', path, body, token)).status).not.toBe(200);
  }
  expect(await count('user')).toBe(1);
  // Even a session signed in days ago deletes with the password.
  await db.execute({ sql: 'UPDATE session SET createdAt = ?', args: [new Date(Date.now() - 2 * 86400e3).toISOString()] });
  expect((await call('POST', '/auth/delete-user', { password: PASSWORD }, token)).status).toBe(200);
  for (const table of ['user', 'session', 'account', 'member', 'invitation', 'verification']) expect([table, await count(table)]).toEqual([table, 0]);
  expect((await call('GET', '/stores', undefined, other)).status).toBe(401);
  // The business's products stay, and the next server start doesn't add the admin back.
  await migrateAccounts(db, server.auth, server.adminEmail);
  expect(await count('user')).toBe(0);
  expect(await count('organization')).toBe(1);
  // Only the deleted person's own codes go: `_` in an address matches no one else's.
  await addVendor('farm', 'j_n@example.com');
  await addVendor('dairy', 'jan@example.com');
  await db.execute('DELETE FROM rate_limit');
  expect(await setPassword('j_n@example.com')).toBe(200);
  await call('POST', '/auth/email-otp/send-verification-otp', { email: 'jan@example.com', type: 'forget-password' }, '');
  expect((await call('POST', '/auth/delete-user', { password: PASSWORD }, await signIn('j_n@example.com'))).status).toBe(200);
  expect((await db.execute('SELECT identifier FROM verification')).rows.map((r) => r.identifier)).toEqual(['forget-password-otp-jan@example.com']);
});

test('a vendor sees and changes only its own products, and the old team code is Off By One', async () => {
  await addStore('Co-op');
  await call('POST', '/products', { name: 'Decaf' });
  await call('POST', '/set', { storeId: 1, productId: 1, count: 0 });
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  const farmJson = (method: string, path: string, body?: unknown) => json(method, path, body, farm);
  await db.execute("INSERT INTO org_stores VALUES ('farm', '1')");
  // Same name as Off By One's product: a different business may use it.
  expect((await call('POST', '/changes', { changes: [{ id: 'f1', kind: 'add', list: 'products', name: 'Decaf' }] }, farm)).status).toBe(200);
  expect(await farmJson('GET', '/products?ids=text')).toEqual([{ id: 'f1', name: 'Decaf', out: 0, low: 0 }]);
  await call('POST', '/changes', { changes: [{ id: 'f2', kind: 'adjust', storeId: '1', productId: 'f1', delta: 2 }] }, farm);
  // The shared store counts only the signed-in vendor's products: Off By One's Decaf is out, the farm's is low.
  expect(await farmJson('GET', '/stores?ids=text')).toEqual([{ id: '1', name: 'Co-op', out: 0, low: 1, status: 'unsynced', toConfirm: 0, matched: 0, connected: false }]);
  expect(await json('GET', '/stores?ids=text')).toEqual([{ id: '1', name: 'Co-op', out: 1, low: 0, status: 'unsynced', toConfirm: 0, matched: 0, connected: false }]);
  expect(await farmJson('GET', '/stores/1/stock?ids=text')).toEqual([{ id: 'f1', name: 'Decaf', count: 2 }]);
  // Every write to Off By One's product is refused as if it were gone, and changes nothing.
  expect((await call('POST', '/set', { storeId: 1, productId: 1, count: 9 }, farm)).status).toBe(409);
  expect((await call('POST', '/adjust', { storeId: 1, productId: 1, delta: 9 }, farm)).status).toBe(409);
  expect((await farmJson('POST', '/changes', { changes: [{ id: 'f3', kind: 'adjust', storeId: '1', productId: '1', delta: 9 }] })).results[0].ok).toBe(false);
  await call('DELETE', '/products/1', undefined, farm);
  expect(await json('GET', '/stores/1/stock')).toEqual([{ id: 1, name: 'Decaf', count: 0 }]);
  // Off By One can't touch the farm's either.
  expect((await call('POST', '/adjust', { storeId: '1', productId: 'f1', delta: 5 })).status).toBe(409);
  // Taken out of the business, the farm's session stops working at once.
  await db.execute("DELETE FROM member WHERE userId = 'farm@example.com'");
  expect((await call('GET', '/products', undefined, farm)).status).toBe(401);
});

test("linking a store under another store's ID moves nobody's counts", async () => {
  await addStore('Co-op');
  await addStore('Uptown');
  await call('POST', '/products', { name: 'Decaf' });
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  await db.execute("INSERT INTO org_stores VALUES ('farm', '1')");
  await call('POST', '/changes', { changes: [{ id: 'f1', kind: 'add', list: 'products', name: 'Eggs' }] }, farm);
  await call('POST', '/changes', { changes: [{ id: '1', kind: 'add', list: 'stores', name: 'uptown' }] }, farm);
  await call('POST', '/changes', { changes: [{ id: 't1', kind: 'adjust', storeId: '1', productId: '1', delta: 2 }] });
  await call('POST', '/changes', { changes: [{ id: 't2', kind: 'adjust', storeId: '1', productId: 'f1', delta: 3 }] }, farm);
  const counts = await db.execute('SELECT store_id, product_id, count FROM stock ORDER BY product_id');
  expect(counts.rows.map((r) => [r.store_id, r.product_id, r.count])).toEqual([
    ['1', '1', 2],
    ['1', 'f1', 3],
  ]);
});

test('a vendor reaches only its own stores; adding or deleting one changes only its own list', async () => {
  await addStore('Co-op');
  await addStore('Uptown');
  await call('POST', '/products', { name: 'Decaf' });
  await call('POST', '/set', { storeId: 2, productId: 1, count: 4 });
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  const ids = async (code?: string) => (await json('GET', '/stores?ids=text', undefined, code)).map((s: { id: string }) => s.id);
  await db.execute("INSERT INTO org_stores VALUES ('farm', '1')");
  await call('POST', '/changes', { changes: [{ id: 'f1', kind: 'add', list: 'products', name: 'Eggs' }] }, farm);
  expect(await json('GET', '/stores?ids=text', undefined, farm)).toEqual([{ id: '1', name: 'Co-op', out: 1, low: 0, status: 'unsynced', toConfirm: 0, matched: 0, connected: false }]);
  expect((await call('GET', '/stores/2/stock', undefined, farm)).status).toBe(409);
  expect((await call('POST', '/set', { storeId: 2, productId: 'f1', count: 3 }, farm)).status).toBe(409);
  expect((await call('POST', '/adjust', { storeId: 2, productId: 'f1', delta: 3 }, farm)).status).toBe(409);
  expect((await json('POST', '/changes', { changes: [{ id: 'f2', kind: 'adjust', storeId: '2', productId: 'f1', delta: 3 }] }, farm)).results[0].ok).toBe(false);
  expect((await json('POST', '/changes', { changes: [{ id: 's1', kind: 'add', list: 'stores', name: 'Farm stand' }, { id: 's2', kind: 'add', list: 'stores', name: 'uptown' }] }, farm)).results).toEqual([
    { id: 's1', ok: true },
    { id: 's2', ok: true },
  ]);
  expect(await ids(farm)).toEqual(['1', 's1', '2']);
  expect(await ids()).toEqual(['1', '2']);
  expect(await json('GET', '/stores/2/stock?ids=text', undefined, farm)).toEqual([{ id: 'f1', name: 'Eggs', count: 0 }]);
  expect((await json('POST', '/changes', { changes: [{ id: 's2', kind: 'add', list: 'stores', name: 'uptown' }, { id: 't1', kind: 'adjust', storeId: 's2', productId: 'f1', delta: 3 }, { id: 't1', kind: 'adjust', storeId: 's2', productId: 'f1', delta: 3 }] }, farm)).results).toEqual([
    { id: 's2', ok: true },
    { id: 't1', ok: true },
    { id: 't1', ok: true },
  ]);
  expect(await json('GET', '/stores/2/stock?ids=text', undefined, farm)).toEqual([{ id: 'f1', name: 'Eggs', count: 3 }]);
  expect((await json('POST', '/changes', { changes: [{ id: 's3', kind: 'add', list: 'stores', name: 'Uptown' }] }, farm)).results[0].ok).toBe(false);
  await call('POST', '/adjust', { storeId: 's1', productId: 'f1', delta: 2 }, farm);
  expect((await call('DELETE', '/stores/2', undefined, farm)).status).toBe(200);
  expect(await ids(farm)).toEqual(['1', 's1']);
  expect(await ids()).toEqual(['1', '2']);
  expect((await db.execute("SELECT count FROM stock WHERE store_id = '2' ORDER BY count")).rows.map((r) => r.count)).toEqual([3, 4]);
  expect((await call('DELETE', '/stores/s1', undefined, farm)).status).toBe(200);
  expect((await db.execute("SELECT count(*) AS n FROM stores WHERE id = 's1'")).rows[0].n).toBe(0);
  expect((await db.execute("SELECT count(*) AS n FROM stock WHERE store_id = 's1'")).rows[0].n).toBe(0);
  expect((await call('DELETE', '/stores/1')).status).toBe(200);
  expect(await ids()).toEqual(['2']);
  expect(await ids(farm)).toEqual(['1']);
});

test('Off By One is linked to every store once, so a store it leaves stays left', async () => {
  db = createClient({ url: ':memory:' });
  server = serverOn(db);
  await db.batch([...SCHEMA, "INSERT INTO stores VALUES ('1', 'Co-op'), ('2', 'Uptown')"], 'write');
  await migrateAccounts(db, server.auth, server.adminEmail);
  expect((await json('GET', '/stores')).map((s: { id: number }) => s.id)).toEqual([1, 2]);
  await db.execute("DELETE FROM org_stores WHERE store_id = '2'");
  await migrateAccounts(db, server.auth, server.adminEmail);
  expect((await json('GET', '/stores')).map((s: { id: number }) => s.id)).toEqual([1]);
});

test('the admin adds a business and a person, links its stores, and removing the person ends their access', async () => {
  await addStore('Co-op');
  await addStore('Uptown');
  const token = await admin();
  const adminJson = (method: string, path: string, body?: unknown) => json(method, path, body, token);
  expect(await adminJson('GET', '/me')).toEqual({ admin: true });
  expect((await adminJson('POST', '/orgs', { name: '  Sheets Farm ' })).ok).toBe(true);
  expect((await call('POST', '/orgs', { name: 'sheets farm' }, token)).status).toBe(409);
  const farm = (await adminJson('GET', '/orgs')).orgs.find((o: { name: string }) => o.name === 'Sheets Farm');
  expect(farm).toEqual({ id: farm.id, name: 'Sheets Farm', people: [], stores: [] });
  expect((await call('POST', `/orgs/${farm.id}/people`, { email: 'not an email', role: 'owner' }, token)).status).toBe(400);
  expect((await call('POST', `/orgs/${farm.id}/people`, { email: 'jo@farm.example', role: 'boss' }, token)).status).toBe(400);
  expect((await call('POST', `/orgs/${farm.id}/people`, { email: ' Jo@Farm.example ', role: 'owner' }, token)).status).toBe(200);
  expect((await call('POST', `/orgs/${farm.id}/people`, { email: 'jo@farm.example', role: 'owner' }, token)).status).toBe(200);
  expect((await call('POST', '/orgs/offbyone/people', { email: 'jo@farm.example', role: 'member' }, token)).status).toBe(409);
  expect((await call('POST', `/orgs/${farm.id}/stores`, { storeId: '2' }, token)).status).toBe(200);
  expect((await call('POST', `/orgs/${farm.id}/stores`, { storeId: '9' }, token)).status).toBe(409);
  expect((await call('POST', '/orgs/nobody/people', { email: 'x@y.example', role: 'member' }, token)).status).toBe(409);
  const got = await adminJson('GET', '/orgs');
  expect(got.stores).toEqual([{ id: '1', name: 'Co-op' }, { id: '2', name: 'Uptown' }]);
  const listed = got.orgs.find((o: { id: string }) => o.id === farm.id);
  expect(listed.people.map((p: { email: string; role: string }) => [p.email, p.role])).toEqual([['jo@farm.example', 'owner']]);
  expect(listed.stores).toEqual(['2']);
  expect(await setPassword('jo@farm.example')).toBe(200);
  const jo = await signIn('jo@farm.example');
  expect(await json('GET', '/me', undefined, jo)).toEqual({ admin: false });
  expect(await json('GET', '/products?ids=text', undefined, jo)).toEqual([]);
  expect((await json('GET', '/stores?ids=text', undefined, jo)).map((s: { name: string }) => s.name)).toEqual(['Uptown']);
  expect((await call('DELETE', `/orgs/${farm.id}/stores/2`, undefined, token)).status).toBe(200);
  expect(await json('GET', '/stores?ids=text', undefined, jo)).toEqual([]);
  expect((await call('DELETE', `/orgs/${farm.id}/people/${listed.people[0].id}`, undefined, token)).status).toBe(200);
  expect((await call('GET', '/stores', undefined, jo)).status).toBe(401);
  const self = got.orgs.find((o: { id: string }) => o.id === 'offbyone').people[0];
  expect((await call('DELETE', `/orgs/offbyone/people/${self.id}`, undefined, token)).status).toBe(400);
  expect((await call('GET', '/orgs', undefined, token)).status).toBe(200);
});

test('nobody but the admin reaches the admin endpoints', async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  for (const code of ['team', farm]) {
    expect(await json('GET', '/me', undefined, code)).toEqual({ admin: false });
    const cases: [string, string, unknown?][] = [['GET', '/orgs'], ['POST', '/orgs', { name: 'Mine' }], ['POST', '/orgs/farm/people', { email: 'x@y.example', role: 'owner' }], ['DELETE', '/orgs/farm/people/farm@example.com'], ['POST', '/orgs/farm/stores', { storeId: '1' }], ['DELETE', '/orgs/farm/stores/1'], ['POST', '/orgs/farm/invite']];
    for (const [method, path, body] of cases) {
      expect([method, path, (await call(method, path, body, code)).status]).toEqual([method, path, 403]);
    }
  }
  expect((await db.execute("SELECT count(*) AS n FROM organization")).rows[0].n).toBe(2);
  expect((await db.execute("SELECT count(*) AS n FROM member WHERE organizationId = 'farm'")).rows[0].n).toBe(1);
});

test('a store suggests itself by name to a business that has not added it, and adding it puts it on the list', async () => {
  await addStore('Conscious Community Co-op');
  await addStore('Uptown');
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  const suggest = (q: string, code = farm) => json('GET', `/store-names?q=${encodeURIComponent(q)}`, undefined, code);
  expect(await suggest('c')).toEqual([]);
  expect(await suggest('co-OP')).toEqual(['Conscious Community Co-op']);
  expect(await suggest('co-op', 'team')).toEqual([]);
  expect((await json('POST', '/changes', { changes: [{ id: 's1', kind: 'add', list: 'stores', name: 'conscious community co-op' }] }, farm)).results).toEqual([{ id: 's1', ok: true }]);
  expect((await json('GET', '/stores?ids=text', undefined, farm)).map((s: { id: string }) => s.id)).toEqual(['1']);
  expect(await suggest('co-op')).toEqual([]);
  expect((await call('POST', '/stores', { name: 'UPTOWN' }, farm)).status).toBe(201);
  expect((await call('POST', '/stores', { name: 'Uptown' }, farm)).status).toBe(409);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(2);
});

test('a vendor asks for a store, the admin marks it connected, and a second vendor asking for it joins the same store', async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  await addVendor('dairy', 'dairy@example.com');
  await setPassword('dairy@example.com');
  const dairy = await signIn('dairy@example.com');
  const token = await admin();
  const ask = (code: string, store: string, register = 'square') =>
    call('POST', '/requests', { store, ownerName: 'Pat Owner', ownerEmail: 'pat@coop.example', register }, code);
  const mark = (id: string, status: string) => call('POST', `/queue/${id}`, { status }, token);
  const storeNames = async (code: string) => (await json('GET', '/stores?ids=text', undefined, code)).map((s: { name: string }) => s.name);

  expect((await ask(farm, '  Green Co-op ')).status).toBe(201);
  expect((await ask(farm, 'green co-op')).status).toBe(409);
  expect((await ask(dairy, 'GREEN CO-OP', 'unsure')).status).toBe(201);
  expect(await json('GET', '/requests', undefined, farm)).toEqual([
    { id: expect.any(String), store: 'Green Co-op', ownerName: 'Pat Owner', ownerEmail: 'pat@coop.example', ownerPhone: '', register: 'square', status: 'requested', reason: '', storeId: expect.any(String), at: expect.any(Number) },
  ]);
  expect((await json('GET', '/requests', undefined, dairy)).map((r: { register: string }) => r.register)).toEqual(['unsure']);

  const queue = await json('GET', '/queue', undefined, token);
  expect(queue.map((r: { orgName: string; store: string; status: string }) => [r.orgName, r.store, r.status])).toEqual([
    ['dairy', 'GREEN CO-OP', 'requested'],
    ['farm', 'Green Co-op', 'requested'],
  ]);
  const [dairyAsk, farmAsk] = queue;

  expect(await storeNames(farm)).toEqual(['Green Co-op']);
  expect(await storeNames(dairy)).toEqual(['Green Co-op']);
  expect((await mark(farmAsk.id, 'link_sent')).status).toBe(200);
  const sent = (await json('GET', '/queue', undefined, token)).find((r: { id: string }) => r.id === farmAsk.id);
  expect(sent.status).toBe('link_sent');
  expect(sent.links.square).toMatch(/^\/square\/connect\?link=/);
  expect(sent.links.clover).toMatch(/^\/clover\/connect\?link=/);

  expect((await mark(farmAsk.id, 'connected')).status).toBe(200);
  expect(await storeNames(farm)).toEqual(['Green Co-op']);
  expect((await json('GET', '/requests', undefined, farm))[0].status).toBe('connected');

  const linkedStore = (link: string) => decodeURIComponent(link.split('link=')[1] ?? '').split('.')[0];
  const dairyLinks = (await json('GET', '/queue', undefined, token)).find((r: { id: string }) => r.id === dairyAsk.id).links;
  expect(linkedStore(dairyLinks.clover)).toBe(linkedStore(sent.links.square));
  expect((await mark(dairyAsk.id, 'manual')).status).toBe(200);
  expect(await storeNames(dairy)).toEqual(['Green Co-op']);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(1);
  expect((await ask(farm, 'green co-op')).status).toBe(201);
});

test('a declined request leaves the store on the list, unsynced, and nobody but the admin reads or changes the queue', async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  const token = await admin();
  expect((await call('POST', '/requests', { store: 'Farm Stand', ownerName: 'Sam', ownerEmail: 'sam@stand.example', register: 'clover' }, farm)).status).toBe(201);
  const [ask] = await json('GET', '/requests', undefined, farm);
  for (const code of ['team', farm]) {
    expect((await call('GET', '/queue', undefined, code)).status).toBe(403);
    expect((await call('POST', `/queue/${ask.id}`, { status: 'connected' }, code)).status).toBe(403);
  }
  expect(await json('GET', '/requests')).toEqual([]);
  expect((await call('POST', `/queue/${ask.id}`, { status: 'done' }, token)).status).toBe(400);
  expect((await call('POST', '/queue/nope', { status: 'connected' }, token)).status).toBe(409);
  expect((await call('POST', `/queue/${ask.id}`, { status: 'link_sent' }, token)).status).toBe(200);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(1);
  expect((await call('POST', `/queue/${ask.id}`, { status: 'declined', reason: 'No owner reply.' }, token)).status).toBe(200);
  expect((await json('GET', '/stores?ids=text', undefined, farm)).map((s: { name: string; status: string }) => [s.name, s.status])).toEqual([['Farm Stand', 'unsynced']]);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(1);
  await addVendor('dairy', 'dairy@example.com');
  await setPassword('dairy@example.com');
  const dairy = await signIn('dairy@example.com');
  for (const code of [farm, dairy]) await call('POST', '/requests', { store: 'Farm Stand', ownerName: 'Sam', ownerEmail: 'sam@stand.example', register: 'clover' }, code);
  const open = (await json('GET', '/queue', undefined, token)).filter((r: { status: string }) => r.status === 'requested');
  for (const r of open) await call('POST', `/queue/${r.id}`, { status: 'link_sent' }, token);
  await call('POST', `/queue/${open[0].id}`, { status: 'connected' }, token);
  await call('POST', `/queue/${open[1].id}`, { status: 'declined', reason: 'No owner reply.' }, token);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(1);
  expect((await json('GET', '/requests', undefined, farm))[0].status).toBe('declined');
  for (const body of [
    { store: '', ownerName: 'Sam', ownerEmail: 'sam@stand.example', register: 'clover' },
    { store: 'x'.repeat(101), ownerName: 'Sam', ownerEmail: 'sam@stand.example', register: 'clover' },
    { store: 'Stand', ownerName: ' ', ownerEmail: 'sam@stand.example', register: 'clover' },
    { store: 'Stand', ownerName: 'Sam', ownerEmail: 'not an email', register: 'clover' },
    { store: 'Stand', ownerName: 'Sam', ownerEmail: 'sam@stand.example', register: 'toast' },
  ]) {
    expect((await call('POST', '/requests', body, farm)).status).toBe(400);
  }
});

test('declining needs a reason, which the business reads before asking again', async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  const token = await admin();
  const ask = () => call('POST', '/requests', { store: 'Farm Stand', ownerName: 'Sam', ownerPhone: '555-010-2030', register: 'clover' }, farm);
  expect((await ask()).status).toBe(201);
  const [first] = await json('GET', '/queue', undefined, token);
  for (const reason of [undefined, '   ', 'x'.repeat(501), 7]) {
    expect((await call('POST', `/queue/${first.id}`, { status: 'declined', reason }, token)).status).toBe(400);
  }
  expect((await json('GET', '/requests', undefined, farm))[0].status).toBe('requested');
  expect((await call('POST', `/queue/${first.id}`, { status: 'declined', reason: '  That number rings a fax machine. ' }, token)).status).toBe(200);
  expect((await json('GET', '/requests', undefined, farm)).map((r: { status: string; reason: string }) => [r.status, r.reason])).toEqual([['declined', 'That number rings a fax machine.']]);
  expect((await json('GET', '/queue', undefined, token))[0].reason).toBe('That number rings a fax machine.');
  expect((await ask()).status).toBe(201);
  expect((await json('GET', '/requests', undefined, farm)).map((r: { status: string; reason: string }) => [r.status, r.reason])).toEqual([
    ['requested', ''],
    ['declined', 'That number rings a fax machine.'],
  ]);
});

test('a business asking for a store whose register is connected gets it at once, with no owner details', async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  await addVendor('cafe', 'cafe@example.com');
  await setPassword('cafe@example.com');
  const cafe = await signIn('cafe@example.com');
  const token = await admin();
  expect((await call('POST', '/requests', { store: 'Green Co-op', ownerName: 'Pat', ownerEmail: 'pat@coop.example', ownerPhone: '(555) 010-2030', register: 'square' }, farm)).status).toBe(201);
  const [ask] = await json('GET', '/queue', undefined, token);
  expect(ask.ownerPhone).toBe('(555) 010-2030');
  await call('POST', `/queue/${ask.id}`, { status: 'link_sent' }, token);
  const names = (q: string, code: string) => json('GET', `/request-names?q=${encodeURIComponent(q)}`, undefined, code);
  expect(await names('green', cafe)).toEqual([{ name: 'Green Co-op', connected: false }]);
  expect((await call('POST', '/requests', { store: 'green co-op', register: 'unsure' }, cafe)).status).toBe(400);
  const [store] = (await db.execute('SELECT id FROM stores')).rows;
  await syncedBySquare(String(store.id));
  await call('POST', `/queue/${ask.id}`, { status: 'connected' }, token);
  expect(await names('green', farm)).toEqual([{ name: 'Green Co-op', connected: true }]);
  expect(await names('green', cafe)).toEqual([{ name: 'Green Co-op', connected: true }]);
  expect((await call('POST', '/requests', { store: 'green co-op' }, cafe)).status).toBe(201);
  expect(await json('GET', '/requests', undefined, cafe)).toEqual([
    { id: expect.any(String), store: 'Green Co-op', ownerName: '', ownerEmail: '', ownerPhone: '', register: 'square', status: 'connected', reason: '', storeId: String(store.id), at: expect.any(Number) },
  ]);
  expect((await json('GET', '/stores?ids=text', undefined, cafe)).map((s: { name: string }) => s.name)).toEqual(['Green Co-op']);
  expect((await call('POST', '/requests', { store: 'Green Co-op' }, cafe)).status).toBe(409);
  await call('DELETE', '/orgs/cafe/stores/' + String(store.id), undefined, token);
  expect((await call('POST', '/requests', { store: 'Green Co-op' }, cafe)).status).toBe(201);
  expect((await json('GET', '/stores?ids=text', undefined, cafe)).map((s: { name: string }) => s.name)).toEqual(['Green Co-op']);
  expect((await call('POST', '/requests', { store: 'Farm Stand', ownerName: 'Sam', ownerEmail: 'sam@stand.example', ownerPhone: 'call me', register: 'clover' }, cafe)).status).toBe(400);
  expect((await call('POST', '/requests', { store: 'Farm Stand', ownerName: 'Sam', register: 'clover' }, cafe)).status).toBe(400);
  expect((await call('POST', '/requests', { store: 'Farm Stand', ownerName: 'Sam', ownerEmail: 'not an email', ownerPhone: '555-010-2030', register: 'clover' }, cafe)).status).toBe(400);
  expect((await call('POST', '/requests', { store: 'Farm Stand', ownerName: 'Sam', ownerPhone: '555-010-2030', register: 'clover' }, cafe)).status).toBe(201);
  expect((await json('GET', '/requests', undefined, cafe)).find((r: { store: string }) => r.store === 'Farm Stand')).toMatchObject({ ownerEmail: '', ownerPhone: '555-010-2030' });
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(2);
});

test('asking to sync puts the store on the list at once as pending; declining keeps it unsynced; the owner approving syncs it', async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  await addVendor('dairy', 'dairy@example.com');
  await setPassword('dairy@example.com');
  const dairy = await signIn('dairy@example.com');
  const token = await admin();
  const statuses = async (code: string) => (await json('GET', '/stores?ids=text', undefined, code)).map((s: { name: string; status: string }) => [s.name, s.status]);
  const ask = (code: string, store: string) => call('POST', '/requests', { store, ownerName: 'Sam', ownerPhone: '555-010-2030', register: 'square' }, code);

  expect((await call('POST', '/stores', { name: 'Corner Shop' }, farm)).status).toBe(201);
  expect(await statuses(farm)).toEqual([['Corner Shop', 'unsynced']]);
  expect((await ask(farm, 'Farm Stand')).status).toBe(201);
  expect((await ask(farm, 'corner shop')).status).toBe(201);
  expect(await statuses(farm)).toEqual([['Corner Shop', 'pending'], ['Farm Stand', 'pending']]);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(2);
  const [stand] = (await db.execute("SELECT id FROM stores WHERE name = 'Farm Stand'")).rows;
  const mine = await json('GET', '/requests', undefined, farm);
  expect(mine.find((r: { store: string }) => r.store === 'Farm Stand').storeId).toBe(String(stand.id));

  expect((await ask(dairy, 'FARM STAND')).status).toBe(201);
  expect(await statuses(dairy)).toEqual([['Farm Stand', 'pending']]);
  expect((await db.execute('SELECT count(*) AS n FROM stores')).rows[0].n).toBe(2);

  const queue = await json('GET', '/queue', undefined, token);
  const corner = queue.find((r: { store: string }) => r.store === 'corner shop');
  expect((await call('POST', `/queue/${corner.id}`, { status: 'declined', reason: 'No answer.' }, token)).status).toBe(200);
  expect(await statuses(farm)).toEqual([['Corner Shop', 'unsynced'], ['Farm Stand', 'pending']]);

  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const standAsk = queue.find((r: { store: string; orgName: string }) => r.store === 'Farm Stand' && r.orgName === 'farm');
  await call('POST', `/queue/${standAsk.id}`, { status: 'link_sent' }, token);
  const link = (await json('GET', '/queue', undefined, token)).find((r: { id: string }) => r.id === standAsk.id).links.square;
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const start = await get(link);
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  const cookie = start.headers.get('set-cookie')?.split(';')[0] ?? '';
  const realFetch = globalThis.fetch;
  const answers = squareAnswers([{ id: 'L1', name: 'Farm Stand', status: 'ACTIVE' }]);
  const catalog = {
    objects: [
      { type: 'CATEGORY', id: 'K1', category_data: { name: 'farm' } },
      { type: 'ITEM', id: 'T1', item_data: { name: 'Eggs', categories: [{ id: 'K1' }], variations: [{ id: 'V1', item_variation_data: { name: 'Regular' } }] } },
    ],
  };
  globalThis.fetch = asFetch(async (url, init) => (url.includes('/v2/catalog/list') ? Response.json(catalog) : answers(url, init)));
  try {
    expect((await get(`/square/callback?code=c&state=${state}`, cookie)).status).toBe(200);
    await settled();
    expect(emails.map((e) => [e.to, e.text.split('\n')[0]])).toEqual([[['farm@example.com'], 'Farm Stand is synced. 1 product is ready to confirm.']]);
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(await statuses(farm)).toEqual([['Corner Shop', 'unsynced'], ['Farm Stand', 'synced']]);
  expect(await statuses(dairy)).toEqual([['Farm Stand', 'synced']]);
  expect((await json('GET', '/queue', undefined, token)).filter((r: { store: string }) => r.store.toLowerCase() === 'farm stand').map((r: { status: string }) => r.status)).toEqual(['connected', 'connected']);
});

test('removing a store withdraws the business’s open request for it, so it can ask again', async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  await addVendor('dairy', 'dairy@example.com');
  await setPassword('dairy@example.com');
  const dairy = await signIn('dairy@example.com');
  const token = await admin();
  const ask = (code: string) => call('POST', '/requests', { store: 'Corner Mart', ownerName: 'Dana', ownerEmail: 'dana@example.com', register: 'square' }, code);
  expect((await ask(farm)).status).toBe(201);
  expect((await ask(dairy)).status).toBe(201);
  const [store] = await json('GET', '/stores?ids=text', undefined, farm);

  expect((await call('DELETE', `/stores/${store.id}?ids=text`, undefined, farm)).status).toBe(200);
  expect(await json('GET', '/requests', undefined, farm)).toEqual([]);
  expect((await json('GET', '/queue', undefined, token)).map((r: { orgName: string }) => r.orgName)).toEqual(['dairy']);
  expect((await json('GET', '/stores?ids=text', undefined, dairy)).map((s: { status: string }) => s.status)).toEqual(['pending']);

  expect((await ask(farm)).status).toBe(201);
  expect((await json('GET', '/stores?ids=text', undefined, farm)).map((s: { id: string; status: string }) => [s.id, s.status])).toEqual([[store.id, 'pending']]);
});

test('open requests from before stores were linked at once show up on the business’s list as pending', async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  const [{ id: org }] = (await db.execute("SELECT id FROM organization WHERE name = 'farm'")).rows;
  await addStore('Old Mill');
  const [{ id: mill }] = (await db.execute("SELECT id FROM stores WHERE name = 'Old Mill'")).rows;
  await db.batch(
    [
      { sql: "INSERT INTO store_requests (id, org_id, store, owner_name, owner_email, register, status, at) VALUES ('r1', ?, 'Corner Mart', 'Dana', 'd@example.com', 'square', 'requested', 1)", args: [org] },
      { sql: "INSERT INTO store_requests (id, org_id, store, owner_name, owner_email, register, status, at) VALUES ('r2', ?, 'corner mart', 'Dana', 'd@example.com', 'square', 'declined', 2)", args: [org] },
      { sql: "INSERT INTO store_requests (id, org_id, store, owner_name, owner_email, register, status, store_id, at) VALUES ('r3', ?, 'Old Mill', 'Lee', 'l@example.com', 'clover', 'link_sent', ?, 3)", args: [org, mill] },
    ],
    'write',
  );

  await migrateAccounts(db, server.auth, server.adminEmail);
  await migrateAccounts(db, server.auth, server.adminEmail);

  expect((await json('GET', '/stores?ids=text', undefined, farm)).map((s: { name: string; status: string }) => [s.name, s.status])).toEqual([['Corner Mart', 'pending'], ['Old Mill', 'pending']]);
  expect((await db.execute("SELECT count(*) AS n FROM stores WHERE lower(name) = 'corner mart'")).rows[0].n).toBe(1);
  expect((await db.execute("SELECT id, store_id IS NULL AS unset FROM store_requests ORDER BY id")).rows.map((r) => [r.id, r.unset])).toEqual([['r1', 0], ['r2', 1], ['r3', 0]]);
});

test('a synced store always suggests itself by its exact name, and joining it answers the business’s open request', async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  for (const name of ['A Market', 'B Market', 'C Market', 'D Market', 'E Market', 'Market']) await addStore(name);
  const market = String((await db.execute("SELECT id FROM stores WHERE name = 'Market'")).rows[0].id);
  expect((await call('POST', '/requests', { store: 'market', ownerName: 'Pat', ownerEmail: 'pat@market.example', register: 'square' }, farm)).status).toBe(201);
  await syncedBySquare(market);
  const hits = await json('GET', '/request-names?q=Market', undefined, farm);
  expect(hits).toHaveLength(5);
  expect(hits[0]).toEqual({ name: 'Market', connected: true });
  const [open] = await json('GET', '/requests', undefined, farm);
  const joined = await call('POST', '/requests', { store: 'Market' }, farm);
  expect(joined.status).toBe(201);
  expect((await joined.json()).id).toBe(open.id);
  expect((await json('GET', '/requests', undefined, farm)).map((r: { id: string; store: string; status: string }) => [r.id, r.store, r.status])).toEqual([[open.id, 'Market', 'connected']]);
  expect((await json('GET', '/stores?ids=text', undefined, farm)).map((s: { id: string }) => s.id)).toEqual([market]);
  expect((await call('POST', '/requests', { store: 'Market' }, farm)).status).toBe(409);
});

const signUp = async (email: string, details: { business: string } | { invite: string }, password = PASSWORD) => {
  const asked = await call('POST', '/signup/code', { email, ...details }, '');
  if (!asked.ok) return asked;
  return call('POST', '/signup', { email, otp: mail[email] ?? 'none', password, ...details }, '');
};
test('a business signs up with an emailed code and syncs stores straight away', async () => {
  await addStore('Green Co-op');
  const green = String((await db.execute("SELECT id FROM stores WHERE name = 'Green Co-op'")).rows[0].id);
  await syncedBySquare(green);
  expect((await call('POST', '/signup/code', { email: 'not an email', business: 'Sheets Farm' }, '')).status).toBe(400);
  expect((await call('POST', '/signup/code', { email: 'jo@farm.example', business: ' ' }, '')).status).toBe(400);
  expect((await call('POST', '/signup/code', { email: 'jo@farm.example', business: 'off by one' }, '')).status).toBe(409);
  expect(mail['jo@farm.example']).toBeUndefined();
  expect((await call('POST', '/signup/code', { email: ' Jo@Farm.example ', business: ' Sheets Farm ' }, '')).status).toBe(200);
  const sent = mail['jo@farm.example'];
  expect(sent).toMatch(/^\d{6}$/);
  const wrong = await call('POST', '/signup', { email: 'jo@farm.example', otp: sent === '000000' ? '111111' : '000000', password: PASSWORD, business: 'Sheets Farm' }, '');
  expect([wrong.status, (await wrong.json()).code]).toEqual([400, 'INVALID_OTP']);
  expect((await db.execute("SELECT count(*) AS n FROM organization WHERE name = 'Sheets Farm'")).rows[0].n).toBe(0);
  expect((await call('POST', '/signup', { email: 'jo@farm.example', otp: sent, password: PASSWORD, business: 'Sheets Farm' }, '')).status).toBe(200);
  const jo = await signIn('jo@farm.example');
  expect(await json('GET', '/me', undefined, jo)).toEqual({ admin: false });
  expect((await call('POST', '/requests', { store: 'Green Co-op' }, jo)).status).toBe(201);
  expect((await json('POST', '/changes', { changes: [{ id: 'p1', kind: 'add', list: 'products', name: 'Eggs' }, { id: 'c1', kind: 'adjust', storeId: green, productId: 'p1', delta: 4 }] }, jo)).results).toEqual([{ id: 'p1', ok: true }, { id: 'c1', ok: true }]);
  expect(await json('GET', '/stores?ids=text', undefined, jo)).toEqual([{ id: green, name: 'Green Co-op', out: 0, low: 0, status: 'synced', toConfirm: 0, matched: 0, connected: true }]);
  expect((await call('POST', '/requests', { store: 'Farm Stand', ownerName: 'Sam', ownerPhone: '555-010-2030', register: 'clover' }, jo)).status).toBe(201);
  const token = await admin();
  expect((await json('GET', '/orgs', undefined, token)).orgs.find((o: { name: string }) => o.name === 'Sheets Farm')).toMatchObject({ people: [{ email: 'jo@farm.example', role: 'owner' }] });
});

test('an email that already belongs to a business makes no new business and joins no other, and keeps its password', async () => {
  await addVendor('farm', 'farm@example.com');
  expect(await setPassword('farm@example.com')).toBe(200);
  const token = await admin();
  await json('POST', '/orgs', { name: 'Sheets Farm' }, token);
  const sheets = (await json('GET', '/orgs', undefined, token)).orgs.find((o: { name: string }) => o.name === 'Sheets Farm');
  const invite = await json('POST', `/orgs/${sheets.id}/invite`, {}, token);
  await db.execute('DELETE FROM rate_limit');
  for (const details of [{ business: 'Second Farm' }, { invite: invite.id }]) {
    const refused = await signUp('farm@example.com', details, 'a different password');
    expect([refused.status, (await refused.json()).error]).toEqual([409, 'farm@example.com already has an account with farm. Sign in instead.']);
  }
  expect((await db.execute("SELECT count(*) AS n FROM organization WHERE name = 'Second Farm'")).rows[0].n).toBe(0);
  expect((await db.execute("SELECT organizationId FROM member WHERE userId = 'farm@example.com'")).rows.map((r) => r.organizationId)).toEqual(['farm']);
  expect(await signIn('farm@example.com', 'a different password')).toBe('');
  expect(await signIn('farm@example.com')).not.toBe('');
  expect((await call('POST', '/auth/sign-up/email', { email: 'x@example.com', password: PASSWORD, name: 'x' }, '')).status).not.toBe(200);
});

test('asking for sign-up codes is limited per address, and a refused ask creates no account', async () => {
  const ask = (n: number, ip: string) => handle(new Request('http://x/api/signup/code', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify({ email: `spam${n}@example.com`, business: `Spam ${n}` }) }), db, server);
  const statuses = [];
  for (const n of [1, 2, 3, 4, 5]) statuses.push((await ask(n, '203.0.113.7')).status);
  expect(statuses).toEqual([200, 200, 200, 429, 429]);
  expect((await ask(6, '198.51.100.2')).status).toBe(200);
  expect((await db.execute("SELECT email FROM user WHERE email LIKE 'spam%' ORDER BY email")).rows.map((r) => r.email)).toEqual(['spam1@example.com', 'spam2@example.com', 'spam3@example.com', 'spam6@example.com']);
  setSystemTime(new Date(Date.now() + 61_000));
  try {
    expect((await ask(7, '203.0.113.7')).status).toBe(200);
  } finally {
    setSystemTime();
  }
});

test('an invite link lets one person join its business, once, until it expires', async () => {
  const token = await admin();
  await json('POST', '/orgs', { name: 'Sheets Farm' }, token);
  const farm = (await json('GET', '/orgs', undefined, token)).orgs.find((o: { name: string }) => o.name === 'Sheets Farm');
  const invite = await json('POST', `/orgs/${farm.id}/invite`, {}, token);
  expect(invite.id).toMatch(/^[\w-]{20,}$/);
  expect(await json('GET', `/invites/${invite.id}`, undefined, '')).toEqual({ business: 'Sheets Farm' });
  expect((await call('GET', '/invites/nope', undefined, '')).status).toBe(404);
  for (const email of ['jo@farm.example', 'sam@farm.example']) expect((await call('POST', '/signup/code', { email, invite: invite.id }, '')).status).toBe(200);
  const finish = (email: string, password: string) => call('POST', '/signup', { email, otp: mail[email], password, invite: invite.id }, '');
  const both = await Promise.all([finish('jo@farm.example', PASSWORD), finish('sam@farm.example', 'sam farm password')]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
  const [joined, late] = both[0].status === 200 ? ['jo@farm.example', 'sam@farm.example'] : ['sam@farm.example', 'jo@farm.example'];
  expect((await json('GET', '/orgs', undefined, token)).orgs.find((o: { id: string }) => o.id === farm.id).people.map((p: { email: string; role: string }) => [p.email, p.role])).toEqual([[joined, 'owner']]);
  expect(await signIn(late, late === 'jo@farm.example' ? PASSWORD : 'sam farm password')).toBe('');
  expect((await call('GET', `/invites/${invite.id}`, undefined, '')).status).toBe(404);
  const used = await call('POST', '/signup/code', { email: 'third@farm.example', invite: invite.id }, '');
  expect([used.status, (await used.json()).error]).toEqual([404, 'This invite link was already used or has expired. Ask for a new one.']);
  const fresh = await json('POST', `/orgs/${farm.id}/invite`, {}, token);
  await db.execute('DELETE FROM rate_limit');
  expect((await call('POST', '/signup/code', { email: late, invite: fresh.id }, '')).status).toBe(200);
  const wrong = await call('POST', '/signup', { email: late, otp: mail[late] === '000000' ? '111111' : '000000', password: PASSWORD, invite: fresh.id }, '');
  expect(wrong.status).toBe(400);
  expect(await json('GET', `/invites/${fresh.id}`, undefined, '')).toEqual({ business: 'Sheets Farm' });
  expect((await call('POST', '/signup', { email: late, otp: mail[late], password: PASSWORD, invite: fresh.id }, '')).status).toBe(200);
  expect(await json('GET', '/me', undefined, await signIn(late))).toEqual({ admin: false });
  const unused = await json('POST', `/orgs/${farm.id}/invite`, {}, token);
  setSystemTime(new Date(Date.now() + 8 * 86_400_000));
  try {
    expect((await call('GET', `/invites/${unused.id}`, undefined, '')).status).toBe(404);
    expect((await call('POST', '/signup/code', { email: 'late@farm.example', invite: unused.id }, '')).status).toBe(404);
    expect(mail['late@farm.example']).toBeUndefined();
  } finally {
    setSystemTime();
  }
});

test("a business owner can't rename, delete or invite through Better Auth's own organization endpoints", async () => {
  await addVendor('farm', 'farm@example.com');
  await setPassword('farm@example.com');
  const farm = await signIn('farm@example.com');
  for (const [path, body] of [
    ['/auth/organization/update', { organizationId: 'farm', data: { name: 'off by one' } }],
    ['/auth/organization/delete', { organizationId: 'farm' }],
    ['/auth/organization/create', { name: 'Second', slug: 'second' }],
    ['/auth/organization/invite-member', { organizationId: 'farm', email: 'x@y.example', role: 'owner' }],
  ] satisfies [string, unknown][]) {
    expect([path, (await call('POST', path, body, farm)).status]).toEqual([path, 404]);
  }
  expect((await db.execute('SELECT id, name FROM organization ORDER BY id')).rows.map((r) => [r.id, r.name])).toEqual([['farm', 'farm'], ['offbyone', 'Off By One']]);
});

test('an invite stays usable when adding the person to its business fails', async () => {
  const token = await admin();
  await json('POST', '/orgs', { name: 'Sheets Farm' }, token);
  const farm = (await json('GET', '/orgs', undefined, token)).orgs.find((o: { name: string }) => o.name === 'Sheets Farm');
  const invite = await json('POST', `/orgs/${farm.id}/invite`, {}, token);
  expect((await call('POST', '/signup/code', { email: 'jo@farm.example', invite: invite.id }, '')).status).toBe(200);
  await db.execute("CREATE TRIGGER fail_member BEFORE INSERT ON member BEGIN SELECT RAISE(ABORT, 'down'); END");
  expect((await call('POST', '/signup', { email: 'jo@farm.example', otp: mail['jo@farm.example'], password: PASSWORD, invite: invite.id }, '')).status).toBe(500);
  await db.execute('DROP TRIGGER fail_member');
  expect(await json('GET', `/invites/${invite.id}`, undefined, '')).toEqual({ business: 'Sheets Farm' });
  expect((await call('POST', '/signup/code', { email: 'jo@farm.example', invite: invite.id }, '')).status).toBe(200);
  expect((await call('POST', '/signup', { email: 'jo@farm.example', otp: mail['jo@farm.example'], password: PASSWORD, invite: invite.id }, '')).status).toBe(200);
  expect(await json('GET', '/me', undefined, await signIn('jo@farm.example'))).toEqual({ admin: false });
});

test('someone added to a business while finishing a sign-up gets no empty business, and the name stays free', async () => {
  const token = await admin();
  expect((await call('POST', '/signup/code', { email: 'jo@farm.example', business: 'Race Farm' }, '')).status).toBe(200);
  const batch = db.batch.bind(db);
  let raced = false;
  db.batch = async (...args: Parameters<typeof batch>) => {
    if (!raced) {
      raced = true;
      expect((await call('POST', '/orgs/offbyone/people', { email: 'jo@farm.example', role: 'member' }, token)).status).toBe(200);
    }
    return batch(...args);
  };
  const finished = await call('POST', '/signup', { email: 'jo@farm.example', otp: mail['jo@farm.example'], password: PASSWORD, business: 'Race Farm' }, '');
  db.batch = batch;
  expect([finished.status, (await finished.json()).error]).toEqual([409, 'jo@farm.example already has an account with Off By One. Sign in instead.']);
  expect((await db.execute("SELECT count(*) AS n FROM organization WHERE name = 'Race Farm'")).rows[0].n).toBe(0);
  await db.execute('DELETE FROM rate_limit');
  expect((await signUp('sam@farm.example', { business: 'Race Farm' })).status).toBe(200);
});

const cloverStore = async (orgs: string[], items: { id: string; name: string; categories: string[] }[]) => {
  Object.assign(process.env, { CLOVER_APP_ID: 'app', CLOVER_APP_SECRET: 'secret', CLOVER_ENV: '' });
  await addStore('Co-op');
  await db.batch(
    [
      { sql: "INSERT INTO clover_connections VALUES ('M1', ?, ?, 0, 0, '1')", args: [await seal(TOKEN_ENCRYPTION_KEY, 'tok'), await seal(TOKEN_ENCRYPTION_KEY, '')] },
      "UPDATE stores SET register = 'clover', register_merchant_id = 'M1' WHERE id = '1'",
      ...orgs.map((o) => ({ sql: "INSERT INTO org_stores VALUES (?, '1')", args: [o] })),
    ],
    'write',
  );
  const categories = [...new Set(items.flatMap((i) => i.categories))];
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/categories')) return Response.json({ elements: categories.map((name, n) => ({ id: `C${n}`, name })) });
    if (u.pathname.endsWith('/items'))
      return Response.json({ elements: items.map((i) => ({ id: i.id, name: i.name, categories: { elements: i.categories.map((c) => ({ id: `C${categories.indexOf(c)}` })) } })) });
    return new Response(null, { status: 404 });
  });
  return () => (globalThis.fetch = realFetch);
};
const vendorToken = async (org: string, email: string) => {
  await addVendor(org, email);
  await db.execute('DELETE FROM rate_limit');
  await setPassword(email);
  return signIn(email);
};
const matchIds = async (token: string) => ((await json('GET', '/stores/1/matches', undefined, token)).items ?? []).map((i: { id: string }) => i.id);

test('a vendor matches only register items whose category is its name, ignoring case and extra spaces', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const bakery = await vendorToken('Sunrise Bakery', 'bakery@example.com');
  const [farmOrg, bakeryOrg] = ['Sunrise Farm', 'Sunrise Bakery'];
  const restore = await cloverStore([farmOrg, bakeryOrg], [
    { id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] },
    { id: 'I2', name: 'Honey', categories: ['sunrise  farm', 'Other Co'] },
    { id: 'I3', name: 'Bread', categories: ['Sunrise'] },
    { id: 'I4', name: 'Jam', categories: [] },
  ]);
  try {
    expect(await matchIds(farm)).toEqual(['I1', 'I2']);
    expect(await matchIds(bakery)).toEqual([]);
    expect((await call('GET', '/stores/1/matches', undefined, await vendorToken('Outsider', 'out@example.com'))).status).toBe(409);
  } finally {
    restore();
  }
});

test('a business that signed up sees no matches until the admin checks its name once', async () => {
  expect((await call('POST', '/signup/code', { email: 'new@example.com', business: 'Sunrise Farm' }, '')).status).toBe(200);
  expect((await call('POST', '/signup', { email: 'new@example.com', business: 'Sunrise Farm', otp: mail['new@example.com'], password: PASSWORD }, '')).status).toBe(200);
  const token = await signIn('new@example.com');
  const org = String((await db.execute("SELECT id FROM organization WHERE name = 'Sunrise Farm'")).rows[0].id);
  const restore = await cloverStore([org], [{ id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] }]);
  try {
    expect(await json('GET', '/stores/1/matches', undefined, token)).toEqual({ state: 'checking', items: [], asked: null, counts: [] });
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I1', productId: '', count: 3 }] }, token)).status).toBe(409);
    expect((await call('GET', '/names', undefined, token)).status).toBe(403);
    const waiting = await json('GET', '/names', undefined, await admin());
    expect(waiting.map((w: { kind: string; business: string }) => [w.kind, w.business])).toEqual([['check', 'Sunrise Farm']]);
    expect((await call('POST', `/names/${encodeURIComponent(waiting[0].id)}`, { approve: true }, token)).status).toBe(403);
    expect((await call('POST', `/names/${encodeURIComponent(waiting[0].id)}`, { approve: true }, await admin())).status).toBe(200);
    expect(await matchIds(token)).toEqual(['I1']);
    expect(await json('GET', '/names', undefined, await admin())).toEqual([]);
  } finally {
    restore();
  }
});

test('confirming matches adds or links products and sets their counts, once per item', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  await call('POST', '/products', { name: 'Free-range eggs' }, farm);
  const eggs = String((await db.execute("SELECT id FROM products WHERE name = 'Free-range eggs'")).rows[0].id);
  const restore = await cloverStore(['Sunrise Farm'], [
    { id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] },
    { id: 'I2', name: 'Honey', categories: ['Sunrise Farm'] },
    { id: 'I3', name: 'Bread', categories: ['Other Co'] },
  ]);
  try {
    await call('POST', '/products', { name: 'honey' }, farm);
    const honey = String((await db.execute("SELECT id FROM products WHERE name = 'honey'")).rows[0].id);
    await call('POST', '/set', { storeId: '1', productId: honey, count: 6 }, farm);
    const before = (await json('GET', '/stores/1/matches', undefined, farm)).items;
    expect(before.map((i: { id: string; productId: string; count: number }) => [i.id, i.productId, i.count])).toEqual([['I1', '', 0], ['I2', honey, 6]]);
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I3', productId: '', count: 1 }] }, farm)).status).toBe(400);
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I1', productId: 'nope', count: 1 }] }, farm)).status).toBe(409);
    const confirm = { items: [{ itemId: 'I1', productId: eggs, count: 4 }, { itemId: 'I2', productId: '', count: 2 }] };
    expect((await call('POST', '/stores/1/matches', confirm, farm)).status).toBe(200);
    expect((await call('POST', '/stores/1/matches', confirm, farm)).status).toBe(400);
    const stock = await json('GET', '/stores/1/stock?ids=text', undefined, farm);
    expect(stock.map((l: { name: string; count: number }) => [l.name, l.count])).toEqual([['Free-range eggs', 4], ['honey', 2]]);
    const items = (await json('GET', '/stores/1/matches', undefined, farm)).items;
    expect(items.map((i: { id: string; confirmed: boolean }) => [i.id, i.confirmed])).toEqual([['I1', true], ['I2', true]]);
  } finally {
    restore();
  }
});

test('a vendor not found at a store names itself there, and matches once the admin approves the name', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const restore = await cloverStore(['Sunrise Farm'], [{ id: 'I1', name: 'Eggs', categories: ['Sunrise Farms - Ann'] }]);
  try {
    expect(await matchIds(farm)).toEqual([]);
    expect((await call('POST', '/stores/1/name', { name: 'Sunrise Farms - Ann' }, farm)).status).toBe(201);
    expect((await call('POST', '/stores/1/name', { name: 'Again' }, farm)).status).toBe(409);
    expect((await json('GET', '/stores/1/matches', undefined, farm)).asked).toEqual({ name: 'Sunrise Farms - Ann', status: 'waiting' });
    expect(await matchIds(farm)).toEqual([]);
    const [ask] = await json('GET', '/names', undefined, await admin());
    expect([ask.kind, ask.business, ask.store, ask.name]).toEqual(['name', 'Sunrise Farm', 'Co-op', 'Sunrise Farms - Ann']);
    expect((await call('POST', `/names/${encodeURIComponent(ask.id)}`, { approve: true }, await admin())).status).toBe(200);
    await settled();
    expect(emails.map((e) => e.text.split('\n')[0])).toEqual(['Co-op is synced. 1 product is ready to confirm.']);
    expect(await matchIds(farm)).toEqual(['I1']);
  } finally {
    restore();
  }
});

test('an unsynced store has nothing to match', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  await addStore('Corner');
  await db.execute("INSERT INTO org_stores VALUES ('Sunrise Farm', '1')");
  expect(await json('GET', '/stores/1/matches', undefined, farm)).toEqual({ state: 'unsynced', items: [], asked: null, counts: [] });
});

const toConfirm = async (code: string) => (await json('GET', '/stores?ids=text', undefined, code)).map((s: { name: string; toConfirm: number }) => [s.name, s.toConfirm]);

test('the owner approving a store emails each vendor found there once, and the Stores list counts what it has to confirm', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const bakery = await vendorToken('Sunrise Bakery', 'bakery@example.com');
  await addVendor('Hilltop', 'hill@example.com');
  await db.execute("UPDATE member SET organizationId = 'Sunrise Farm' WHERE userId = 'hill@example.com'");
  Object.assign(process.env, { CLOVER_APP_ID: 'app', CLOVER_APP_SECRET: 'secret', CLOVER_ENV: '' });
  const links = await connectLinks();
  await db.execute("INSERT INTO org_stores VALUES ('Sunrise Farm', '1'), ('Sunrise Bakery', '1')");
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const approve = async () => {
    const start = await get(links.clover);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    return get(`/clover/callback?code=c&merchant_id=M1&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '');
  };
  const realFetch = globalThis.fetch;
  let itemReads = 0;
  globalThis.fetch = asFetch(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/oauth/v2/token') return Response.json({ access_token: 'a1', refresh_token: 'r1', access_token_expiration: 1_900_000_000 });
    if (u.pathname.endsWith('/categories')) return Response.json({ elements: [{ id: 'C1', name: 'Sunrise Farm' }] });
    if (u.pathname.endsWith('/items')) {
      itemReads++;
      return Response.json({ elements: ['Eggs', 'Honey'].map((name, n) => ({ id: `I${n}`, name, categories: { elements: [{ id: 'C1' }] } })) });
    }
    return Response.json({});
  });
  try {
    expect(await toConfirm(farm)).toEqual([['Co-op', 0]]);
    expect((await approve()).status).toBe(200);
    await settled();
    expect(itemReads).toBe(1);
    expect(emails).toEqual([
      { to: ['farm@example.com', 'hill@example.com'], subject: 'Co-op is synced', text: 'Co-op is synced. 2 products are ready to confirm.\n\nOpen Co-op in Consign’s Stores tab to add them.' },
    ]);
    expect(await toConfirm(farm)).toEqual([['Co-op', 2]]);
    expect(await toConfirm(bakery)).toEqual([['Co-op', 0]]);
    expect((await approve()).status).toBe(200);
    await settled();
    expect(emails.length).toBe(1);
    const matched = async (code: string) => (await json('GET', '/stores?ids=text', undefined, code)).map((s: { name: string; matched: number; connected: boolean }) => [s.name, s.matched, s.connected]);
    expect(await matched(farm)).toEqual([['Co-op', 0, true]]);
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I0', productId: '', count: 5 }] }, farm)).status).toBe(200);
    expect(await toConfirm(farm)).toEqual([['Co-op', 1]]);
    expect(await matched(farm)).toEqual([['Co-op', 1, true]]);
    expect(await matched(bakery)).toEqual([['Co-op', 0, true]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a business whose name the admin checks hears once about each synced store with products waiting', async () => {
  expect((await call('POST', '/signup/code', { email: 'new@example.com', business: 'Sunrise Farm' }, '')).status).toBe(200);
  expect((await call('POST', '/signup', { email: 'new@example.com', business: 'Sunrise Farm', otp: mail['new@example.com'], password: PASSWORD }, '')).status).toBe(200);
  const token = await signIn('new@example.com');
  const org = String((await db.execute("SELECT id FROM organization WHERE name = 'Sunrise Farm'")).rows[0].id);
  const restore = await cloverStore([org], [{ id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] }]);
  try {
    expect(await toConfirm(token)).toEqual([['Co-op', 0]]);
    await settled();
    expect(await toConfirm(token)).toEqual([['Co-op', 0]]);
    const [check] = await json('GET', '/names', undefined, await admin());
    expect((await call('POST', `/names/${encodeURIComponent(check.id)}`, { approve: true }, await admin())).status).toBe(200);
    await settled();
    expect(emails.map((e) => [e.to, e.text.split('\n')[0]])).toEqual([[['new@example.com'], 'Co-op is synced. 1 product is ready to confirm.']]);
    expect(await toConfirm(token)).toEqual([['Co-op', 1]]);
  } finally {
    restore();
  }
});

test('a vendor at a synced store is counted from its Stores list once, again after leaving and rejoining, and seeing the checklist sends no email', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const bakery = await vendorToken('Sunrise Bakery', 'bakery@example.com');
  const items = [
    { id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] },
    { id: 'I2', name: 'Bread', categories: ['Sunrise Bakery'] },
  ];
  const restore = await cloverStore(['Sunrise Farm', 'Sunrise Bakery'], items);
  try {
    expect(await matchIds(bakery)).toEqual(['I2']);
    expect(await toConfirm(bakery)).toEqual([['Co-op', 1]]);
    expect(await toConfirm(farm)).toEqual([['Co-op', 0]]);
    await settled();
    expect(await toConfirm(farm)).toEqual([['Co-op', 1]]);
    const working = globalThis.fetch;
    let catalogReads = 0;
    globalThis.fetch = asFetch(async (url, init) => {
      if (url.includes('/items')) catalogReads++;
      return working(url, init);
    });
    await toConfirm(farm);
    await toConfirm(bakery);
    await settled();
    globalThis.fetch = working;
    expect(catalogReads).toBe(0);
    expect(emails.map((e) => e.to)).toEqual([['farm@example.com']]);
    expect((await call('DELETE', '/stores/1', undefined, bakery)).status).toBe(200);
    items.push({ id: 'I3', name: 'Rolls', categories: ['Sunrise Bakery'] });
    expect((await call('POST', '/stores', { name: 'Co-op' }, bakery)).status).toBe(201);
    expect(await toConfirm(bakery)).toEqual([['Co-op', 0]]);
    await settled();
    expect(await toConfirm(bakery)).toEqual([['Co-op', 2]]);
    expect(emails.length).toBe(1);
  } finally {
    restore();
  }
});

test('the count retries a catalog read that failed, and stays right through confirms at once and a deleted product', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const restore = await cloverStore(['Sunrise Farm'], [
    { id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] },
    { id: 'I2', name: 'Honey', categories: ['Sunrise Farm'] },
  ]);
  const working = globalThis.fetch;
  try {
    globalThis.fetch = asFetch(async () => new Response(null, { status: 503 }));
    expect(await toConfirm(farm)).toEqual([['Co-op', 0]]);
    await settled();
    globalThis.fetch = working;
    expect(await toConfirm(farm)).toEqual([['Co-op', 0]]);
    await settled();
    expect(await toConfirm(farm)).toEqual([['Co-op', 2]]);
    expect(emails.length).toBe(1);
    const confirm = (itemId: string) => call('POST', '/stores/1/matches', { items: [{ itemId, productId: '', count: 1 }] }, farm);
    expect((await Promise.all([confirm('I1'), confirm('I2')])).map((r) => r.status)).toEqual([200, 200]);
    expect(await toConfirm(farm)).toEqual([['Co-op', 0]]);
    const eggs = String((await db.execute("SELECT id FROM products WHERE name = 'Eggs'")).rows[0].id);
    expect((await call('DELETE', `/products/${eggs}`, undefined, farm)).status).toBe(200);
    globalThis.fetch = asFetch(async () => new Response(null, { status: 503 }));
    expect(await toConfirm(farm)).toEqual([['Co-op', 0]]);
    await settled();
    globalThis.fetch = working;
    expect(await toConfirm(farm)).toEqual([['Co-op', 0]]);
    await settled();
    expect(await toConfirm(farm)).toEqual([['Co-op', 1]]);
    expect(emails.length).toBe(1);
  } finally {
    globalThis.fetch = working;
    restore();
  }
});

const holdCountWrites = (org: string, n = 1) => {
  const batch = db.batch.bind(db);
  const gates = Array.from({ length: n }, () => {
    let release = () => {};
    let reached = () => {};
    const held = new Promise<void>((done) => (release = done));
    const counting = new Promise<void>((done) => (reached = done));
    return { held, counting, release, reached };
  });
  let next = 0;
  db.batch = async (stmts, mode) => {
    const gate = gates[next];
    if (gate && stmts.some((t) => typeof t !== 'string' && 'sql' in t && t.sql.startsWith('INSERT INTO to_confirm') && Array.isArray(t.args) && t.args[0] === org)) {
      next++;
      gate.reached();
      await gate.held;
    }
    return batch(stmts, mode);
  };
  return { gates, restore: () => (db.batch = batch) };
};
const holdCountWrite = (org: string) => {
  const { gates, restore } = holdCountWrites(org);
  return { counting: gates[0].counting, release: gates[0].release, restore };
};

test('a checklist read that overlaps a confirm never saves the item as still to confirm', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const restore = await cloverStore(['Sunrise Farm'], [{ id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] }]);
  const hold = holdCountWrite('Sunrise Farm');
  try {
    const slow = call('GET', '/stores/1/matches', undefined, farm);
    await hold.counting;
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I1', productId: '', count: 1 }] }, farm)).status).toBe(200);
    hold.release();
    expect((await slow).status).toBe(200);
    expect((await db.execute("SELECT items FROM to_confirm WHERE org_id = 'Sunrise Farm'")).rows.map((r) => r.items)).toEqual([0]);
  } finally {
    hold.restore();
    restore();
  }
});

test('a recount that started before another vendor freed an item, or before a name check, never overwrites the newer count', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const bakery = await vendorToken('bakery', 'bakery@example.com');
  await db.execute("INSERT INTO name_checks VALUES ('bakery', 0)");
  const restore = await cloverStore(['farm', 'bakery'], [{ id: 'I1', name: 'Gift Box', categories: ['farm', 'bakery'] }]);
  try {
    const checking = holdCountWrite('bakery');
    const stale = call('GET', '/stores/1/matches', undefined, bakery);
    await checking.counting;
    checking.restore();
    expect((await call('POST', '/names/check.bakery', { approve: true }, await admin())).status).toBe(200);
    await settled();
    checking.release();
    await stale;
    expect(await toConfirm(bakery)).toEqual([['Co-op', 1]]);
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I1', productId: '', count: 1 }] }, farm)).status).toBe(200);
    await toConfirm(bakery);
    await settled();
    expect(await toConfirm(bakery)).toEqual([['Co-op', 0]]);
    const freeing = holdCountWrite('bakery');
    const before = call('GET', '/stores/1/matches', undefined, bakery);
    await freeing.counting;
    freeing.restore();
    const box = String((await db.execute("SELECT id FROM products WHERE name = 'Gift Box'")).rows[0].id);
    expect((await call('DELETE', `/products/${box}`, undefined, farm)).status).toBe(200);
    freeing.release();
    await before;
    expect(await toConfirm(bakery)).toEqual([['Co-op', 1]]);
    await settled();
    expect(await toConfirm(bakery)).toEqual([['Co-op', 1]]);
  } finally {
    restore();
  }
});

test('a checking result saved after the name is approved is redone', async () => {
  await vendorToken('farm', 'farm@example.com');
  const bakery = await vendorToken('bakery', 'bakery@example.com');
  await db.execute("INSERT INTO name_checks VALUES ('bakery', 0)");
  const restore = await cloverStore(['farm', 'bakery'], [{ id: 'I1', name: 'Gift Box', categories: ['farm', 'bakery'] }]);
  try {
    const { gates, restore: unhold } = holdCountWrites('bakery', 2);
    const stale = call('GET', '/stores/1/matches', undefined, bakery);
    await gates[0].counting;
    expect((await call('POST', '/names/check.bakery', { approve: true }, await admin())).status).toBe(200);
    await gates[1].counting;
    gates[0].release();
    await stale;
    gates[1].release();
    await settled();
    unhold();
    expect(await toConfirm(bakery)).toEqual([['Co-op', 1]]);
  } finally {
    restore();
  }
});

test('a count saved after the admin approves the name a store uses for a vendor is redone', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['Farm Co'] }]);
  try {
    expect((await call('POST', '/stores/1/name', { name: 'Farm Co' }, farm)).status).toBe(201);
    const [ask] = await json('GET', '/names', undefined, await admin());
    const { gates, restore: unhold } = holdCountWrites('farm', 2);
    const stale = call('GET', '/stores/1/matches', undefined, farm);
    await gates[0].counting;
    expect((await call('POST', `/names/${encodeURIComponent(ask.id)}`, { approve: true }, await admin())).status).toBe(200);
    await gates[1].counting;
    gates[0].release();
    await stale;
    gates[1].release();
    await settled();
    unhold();
    expect(await toConfirm(farm)).toEqual([['Co-op', 1]]);
  } finally {
    restore();
  }
});

test('a vendor’s first recount at a store that another vendor frees an item at meanwhile is redone', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const bakery = await vendorToken('bakery', 'bakery@example.com');
  const restore = await cloverStore(['farm', 'bakery'], [{ id: 'I1', name: 'Gift Box', categories: ['farm', 'bakery'] }]);
  try {
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I1', productId: '', count: 1 }] }, farm)).status).toBe(200);
    expect((await db.execute("SELECT count(*) AS n FROM to_confirm WHERE org_id = 'bakery'")).rows[0].n).toBe(0);
    const first = holdCountWrite('bakery');
    const before = call('GET', '/stores/1/matches', undefined, bakery);
    await first.counting;
    first.restore();
    const box = String((await db.execute("SELECT id FROM products WHERE name = 'Gift Box'")).rows[0].id);
    expect((await call('DELETE', `/products/${box}`, undefined, farm)).status).toBe(200);
    first.release();
    await before;
    expect(await toConfirm(bakery)).toEqual([['Co-op', 1]]);
    await settled();
    expect(await toConfirm(bakery)).toEqual([['Co-op', 1]]);
  } finally {
    restore();
  }
});

test('a count saved from before the owner approved the store is redone after it syncs, and the checklist that redid it counts as telling the vendor', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  Object.assign(process.env, { CLOVER_APP_ID: 'app', CLOVER_APP_SECRET: 'secret', CLOVER_ENV: '' });
  const links = await connectLinks();
  await db.execute("INSERT INTO org_stores VALUES ('farm', '1')");
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/oauth/v2/token') return Response.json({ access_token: 'a1', refresh_token: 'r1', access_token_expiration: 1_900_000_000 });
    if (u.pathname.endsWith('/categories')) return Response.json({ elements: [{ id: 'C1', name: 'farm' }] });
    if (u.pathname.endsWith('/items')) return Response.json({ elements: [{ id: 'I1', name: 'Eggs', categories: { elements: [{ id: 'C1' }] } }] });
    return Response.json({});
  });
  const { gates, restore: unhold } = holdCountWrites('farm', 2);
  try {
    const stale = json('GET', '/stores/1/matches', undefined, farm);
    await gates[0].counting;
    const start = await get(links.clover);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    expect((await get(`/clover/callback?code=c&merchant_id=M1&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '')).status).toBe(200);
    await gates[1].counting;
    gates[0].release();
    expect((await stale).state).toBe('ready');
    gates[1].release();
    await settled();
    unhold();
    expect(await toConfirm(farm)).toEqual([['Co-op', 1]]);
    expect(emails.length).toBe(0);
  } finally {
    unhold();
    globalThis.fetch = realFetch;
  }
});

test('a business with nobody in it when its products are ready is told once someone joins', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  await db.execute("INSERT INTO name_checks VALUES ('farm', 0)");
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  try {
    await db.execute("UPDATE member SET organizationId = 'offbyone' WHERE userId = 'farm@example.com'");
    expect((await call('POST', '/names/check.farm', { approve: true }, await admin())).status).toBe(200);
    await settled();
    expect(emails.length).toBe(0);
    await db.execute("UPDATE member SET organizationId = 'farm' WHERE userId = 'farm@example.com'");
    await toConfirm(farm);
    await settled();
    expect(emails.map((e) => e.to)).toEqual([['farm@example.com']]);
  } finally {
    restore();
  }
});

const sqlOf = (t: unknown) => (typeof t === 'string' ? t : typeof t === 'object' && t !== null && 'sql' in t && typeof t.sql === 'string' ? t.sql : '');
const argsOf = (t: unknown) => (typeof t === 'object' && t !== null && 'args' in t && Array.isArray(t.args) ? t.args : []);

test('one approval that recounts several vendors never saves a vendor’s count from a catalog older than its newest one', async () => {
  await vendorToken('farm', 'farm@example.com');
  const bakery = await vendorToken('bakery', 'bakery@example.com');
  Object.assign(process.env, { CLOVER_APP_ID: 'app', CLOVER_APP_SECRET: 'secret', CLOVER_ENV: '' });
  const links = await connectLinks();
  await db.execute("INSERT INTO org_stores VALUES ('farm', '1'), ('bakery', '1')");
  const items = [{ id: 'I1', name: 'Eggs', category: 'farm' }, { id: 'I2', name: 'Bread', category: 'bakery' }];
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/oauth/v2/token') return Response.json({ access_token: 'a1', refresh_token: 'r1', access_token_expiration: 1_900_000_000 });
    if (u.pathname.endsWith('/categories')) return Response.json({ elements: [{ id: 'farm', name: 'farm' }, { id: 'bakery', name: 'bakery' }] });
    if (u.pathname.endsWith('/items')) return Response.json({ elements: items.map((i) => ({ id: i.id, name: i.name, categories: { elements: [{ id: i.category }] } })) });
    return Response.json({});
  });
  const { gates, restore: unhold } = holdCountWrites('farm', 1);
  try {
    const start = await get(links.clover);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    expect((await get(`/clover/callback?code=c&merchant_id=M1&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '')).status).toBe(200);
    await gates[0].counting;
    items.push({ id: 'I3', name: 'Rolls', category: 'bakery' });
    await json('GET', '/stores/1/matches', undefined, bakery);
    expect(await toConfirm(bakery)).toEqual([['Co-op', 2]]);
    gates[0].release();
    await settled();
    expect(await toConfirm(bakery)).toEqual([['Co-op', 2]]);
  } finally {
    unhold();
    globalThis.fetch = realFetch;
  }
});

for (const background of [true, false])
  test(`two recounts ${background ? 'in the background' : 'from the checklist'} that start from the same count keep the newer catalog’s count`, async () => {
    const farm = await vendorToken('farm', 'farm@example.com');
    const items = [{ id: 'I1', name: 'Eggs', categories: ['farm'] }];
    const restore = await cloverStore(['farm'], items);
    const { gates, restore: unhold } = holdCountWrites('farm', 2);
    try {
      const recount = async () => {
        const answered = background ? toConfirm(farm) : json('GET', '/stores/1/matches', undefined, farm);
        return background ? (await answered, settled()) : answered;
      };
      const older = recount();
      await gates[0].counting;
      items.push({ id: 'I2', name: 'Honey', categories: ['farm'] });
      const newer = recount();
      await gates[1].counting;
      gates[0].release();
      await older;
      gates[1].release();
      await newer;
      await toConfirm(farm);
      await settled();
      expect(await toConfirm(farm)).toEqual([['Co-op', 2]]);
    } finally {
      unhold();
      restore();
    }
  });

test('a recount of a store whose Clover merchant moves to another store meanwhile is neither saved nor emailed', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const catalog = globalThis.fetch;
  globalThis.fetch = asFetch(async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/oauth/v2/token') return Response.json({ access_token: 'a1', refresh_token: 'r1', access_token_expiration: 1_900_000_000 });
    if (u.pathname.endsWith('/categories') || u.pathname.endsWith('/items')) return catalog(url, init);
    return Response.json({});
  });
  await addStore('Market');
  const market = String((await db.execute("SELECT id FROM stores WHERE name = 'Market'")).rows[0].id);
  const links: { clover: string } = await json('GET', `/stores/${market}/connect`, undefined, await admin());
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const { gates, restore: unhold } = holdCountWrites('farm', 1);
  try {
    await toConfirm(farm);
    await gates[0].counting;
    const start = await get(links.clover);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    expect((await get(`/clover/callback?code=c&merchant_id=M1&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '')).status).toBe(200);
    expect((await db.execute("SELECT register FROM stores WHERE id = '1'")).rows[0].register).toBe(null);
    gates[0].release();
    await settled();
    expect(emails).toEqual([]);
    expect((await db.execute("SELECT items FROM to_confirm WHERE org_id = 'farm' AND store_id = '1'")).rows.map((r) => r.items)).not.toEqual([1]);
  } finally {
    unhold();
    globalThis.fetch = catalog;
    restore();
  }
});

test('a ready email already claimed is not sent once the store’s Clover merchant moves to another store', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const catalog = globalThis.fetch;
  globalThis.fetch = asFetch(async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/oauth/v2/token') return Response.json({ access_token: 'a1', refresh_token: 'r1', access_token_expiration: 1_900_000_000 });
    if (u.pathname.endsWith('/categories') || u.pathname.endsWith('/items')) return catalog(url, init);
    return Response.json({});
  });
  await addStore('Market');
  const market = String((await db.execute("SELECT id FROM stores WHERE name = 'Market'")).rows[0].id);
  const links: { clover: string } = await json('GET', `/stores/${market}/connect`, undefined, await admin());
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, server);
  const batch = db.batch.bind(db);
  let [reached, release] = [() => {}, () => {}];
  const looking = new Promise<void>((done) => (reached = done));
  const held = new Promise<void>((done) => (release = done));
  db.batch = async (stmts, mode) => {
    if (stmts.some((t) => sqlOf(t).startsWith('SELECT u.email'))) {
      reached();
      await held;
    }
    return batch(stmts, mode);
  };
  try {
    await toConfirm(farm);
    await looking;
    const start = await get(links.clover);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    expect((await get(`/clover/callback?code=c&merchant_id=M1&state=${state}`, start.headers.get('set-cookie')?.split(';')[0] ?? '')).status).toBe(200);
    release();
    await settled();
    expect(emails).toEqual([]);
  } finally {
    db.batch = batch;
    globalThis.fetch = catalog;
    restore();
  }
});

test('a ready email already claimed is not sent once the vendor opens the checklist', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const batch = db.batch.bind(db);
  let [reached, release] = [() => {}, () => {}];
  const looking = new Promise<void>((done) => (reached = done));
  const held = new Promise<void>((done) => (release = done));
  db.batch = async (stmts, mode) => {
    if (stmts.some((t) => sqlOf(t).startsWith('SELECT u.email'))) {
      reached();
      await held;
    }
    return batch(stmts, mode);
  };
  try {
    await toConfirm(farm);
    await looking;
    expect((await json('GET', '/stores/1/matches', undefined, farm)).state).toBe('ready');
    release();
    await settled();
    expect(emails).toEqual([]);
  } finally {
    db.batch = batch;
    restore();
  }
});

test('a checklist whose count lost to a newer one and then could not read the catalog does not count as telling the vendor', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const catalog = globalThis.fetch;
  let down = false;
  globalThis.fetch = asFetch(async (url, init) => (down ? Promise.reject(new Error('Clover down')) : catalog(url, init)));
  const { gates, restore: unhold } = holdCountWrites('farm', 1);
  const batch = db.batch.bind(db);
  let [reached, release] = [() => {}, () => {}];
  const looking = new Promise<void>((done) => (reached = done));
  const held = new Promise<void>((done) => (release = done));
  db.batch = async (stmts, mode) => {
    if (stmts.some((t) => sqlOf(t).startsWith('SELECT u.email'))) {
      reached();
      await held;
    }
    return batch(stmts, mode);
  };
  try {
    const checklist = json('GET', '/stores/1/matches', undefined, farm);
    await gates[0].counting;
    await toConfirm(farm);
    await looking;
    down = true;
    gates[0].release();
    expect((await checklist).state).toBe('unreadable');
    down = false;
    release();
    await settled();
    await toConfirm(farm);
    await settled();
    expect(emails.map((e) => e.to)).toEqual([['farm@example.com']]);
  } finally {
    db.batch = batch;
    unhold();
    globalThis.fetch = catalog;
    restore();
  }
});

test('a checklist that counted before the name check is approved does not silence the email the approval brings', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  await db.execute("INSERT INTO name_checks VALUES ('farm', 0)");
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const [execute, batch] = [db.execute.bind(db), db.batch.bind(db)];
  const gate = () => {
    let [reached, release] = [() => {}, () => {}];
    const at = new Promise<void>((done) => (reached = done));
    const held = new Promise<void>((done) => (release = done));
    return { at, held, reached, release };
  };
  const [telling, looking] = [gate(), gate()];
  const checklistTells = (t: unknown) => sqlOf(t).startsWith('UPDATE to_confirm SET told_at') && sqlOf(t).includes('told_at IS NULL');
  db.execute = async (stmt) => {
    if (checklistTells(stmt)) {
      telling.reached();
      await telling.held;
    }
    return execute(stmt);
  };
  db.batch = async (stmts, mode) => {
    if (stmts.some(checklistTells)) {
      telling.reached();
      await telling.held;
    }
    if (stmts.some((t) => sqlOf(t).startsWith('SELECT u.email'))) {
      looking.reached();
      await looking.held;
    }
    return batch(stmts, mode);
  };
  try {
    const checklist = json('GET', '/stores/1/matches', undefined, farm);
    await telling.at;
    expect((await call('POST', '/names/check.farm', { approve: true }, await admin())).status).toBe(200);
    await looking.at;
    telling.release();
    const shown = (await checklist).items.length;
    looking.release();
    await settled();
    expect(emails.map((e) => e.to)).toEqual(shown ? [] : [['farm@example.com']]);
  } finally {
    Object.assign(db, { execute, batch });
    restore();
  }
});

test('a checklist whose every count attempt loses to a newer change shows nothing it would not count as telling the vendor', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const { gates, restore: unhold } = holdCountWrites('farm', 3);
  try {
    const checklist = json('GET', '/stores/1/matches', undefined, farm);
    for (const gate of gates) {
      await gate.counting;
      await db.execute("UPDATE to_confirm SET items = NULL, version = version + 1 WHERE org_id = 'farm'");
      gate.release();
    }
    const shown = (await checklist).items.length;
    unhold();
    await toConfirm(farm);
    await settled();
    expect(emails.map((e) => e.to)).toEqual(shown ? [] : [['farm@example.com']]);
  } finally {
    unhold();
    restore();
  }
});

test('a lost database answer before the email goes out leaves it to be sent, even a day later', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const execute = db.execute.bind(db);
  let lose = true;
  db.execute = async (stmt) => {
    const answer = await execute(stmt);
    if (lose && sqlOf(stmt).includes('SET asked_at = coalesce')) {
      lose = false;
      throw new Error('answer lost');
    }
    return answer;
  };
  try {
    await toConfirm(farm);
    await settled();
    expect(emails).toEqual([]);
    setSystemTime(new Date(Date.now() + 25 * 3_600_000));
    await toConfirm(farm);
    await settled();
    expect(emails.map((e) => e.to)).toEqual([['farm@example.com']]);
  } finally {
    setSystemTime();
    db.execute = execute;
    restore();
  }
});

test('a vendor that removes a store while its recount is starting is neither counted nor emailed there', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const execute = db.execute.bind(db);
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  let reached = () => {};
  const starting = new Promise<void>((done) => (reached = done));
  let waiting = true;
  db.execute = async (stmt) => {
    if (waiting && sqlOf(stmt).startsWith('INSERT INTO to_confirm (org_id, store_id, items) VALUES') && argsOf(stmt)[0] === 'farm') {
      waiting = false;
      reached();
      await held;
    }
    return execute(stmt);
  };
  try {
    await toConfirm(farm);
    await starting;
    expect((await call('DELETE', '/stores/1', undefined, farm)).status).toBe(200);
    release();
    await settled();
    expect(emails.length).toBe(0);
    expect((await db.execute("SELECT count(*) AS n FROM to_confirm WHERE org_id = 'farm' AND items IS NOT NULL")).rows[0].n).toBe(0);
  } finally {
    db.execute = execute;
    restore();
  }
});

const loseAnswerOnce = (method: 'execute' | 'batch', lost: (sql: string) => boolean) => {
  const [execute, batch] = [db.execute.bind(db), db.batch.bind(db)];
  let waiting = true;
  const lose = () => {
    waiting = false;
    throw new Error('answer lost');
  };
  if (method === 'execute')
    db.execute = async (stmt) => {
      const done = await execute(stmt);
      return waiting && lost(sqlOf(stmt)) ? lose() : done;
    };
  else
    db.batch = async (stmts, mode) => {
      const done = await batch(stmts, mode);
      return waiting && stmts.some((t) => lost(sqlOf(t))) ? lose() : done;
    };
  return () => Object.assign(db, { execute, batch });
};
const toldInTheEnd = async (code: string) => {
  for (let tries = 0; tries < 3; tries++) {
    await toConfirm(code);
    await settled();
  }
  expect(await toConfirm(code)).toEqual([['Co-op', 1]]);
  expect(emails.map((e) => e.to)).toEqual([['farm@example.com']]);
};

test('a lost answer while finding the stores to count still ends with the vendor counted and told', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const found = loseAnswerOnce('execute', (sql) => sql.includes('FROM org_stores l JOIN stores s ON s.id = l.store_id'));
  try {
    await toldInTheEnd(farm);
  } finally {
    found();
    restore();
  }
});

test('a lost answer while claiming the email still ends with the vendor told', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const claimed = loseAnswerOnce('batch', (sql) => /SET (claim|told(_at)?) = \?3/.test(sql));
  try {
    await toldInTheEnd(farm);
  } finally {
    claimed();
    restore();
  }
});

test('an email Resend took but whose answer was lost is not sent again', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const catalog = globalThis.fetch;
  const kept = new Map<string, string>();
  let delivered = 0;
  let lose = true;
  globalThis.fetch = asFetch(async (url, init) => {
    if (!url.startsWith('https://api.resend.com/')) return catalog(url, init);
    const key = new Headers(init?.headers).get('idempotency-key') ?? '';
    const body = String(init?.body);
    const before = kept.get(key);
    if (before !== undefined) return before === body ? Response.json({ id: 'e1' }) : Response.json({ name: 'invalid_idempotent_request' }, { status: 409 });
    kept.set(key, body);
    delivered++;
    if (lose) {
      lose = false;
      throw new Error('answer lost');
    }
    return Response.json({ id: 'e1' });
  });
  server.mail = resend('key', 'Consign <hi@example.com>');
  try {
    for (let tries = 0; tries < 3; tries++) {
      await toConfirm(farm);
      await settled();
    }
    expect(delivered).toBe(1);
    expect([...kept.keys()]).toEqual(['ready/farm/1']);
    expect((await db.execute("SELECT told_at IS NOT NULL AS told FROM to_confirm WHERE org_id = 'farm'")).rows[0].told).toBe(1);
  } finally {
    globalThis.fetch = catalog;
    restore();
  }
});

test('an email whose answer was lost is not sent again a day later, after Resend forgets it', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const catalog = globalThis.fetch;
  let delivered = 0;
  globalThis.fetch = asFetch(async (url, init) => {
    if (!url.startsWith('https://api.resend.com/')) return catalog(url, init);
    delivered++;
    throw new Error('answer lost');
  });
  server.mail = resend('key', 'Consign <hi@example.com>');
  try {
    await toConfirm(farm);
    await settled();
    expect(delivered).toBe(1);
    setSystemTime(new Date(Date.now() + 25 * 3_600_000));
    for (let tries = 0; tries < 2; tries++) {
      await toConfirm(farm);
      await settled();
    }
    expect(delivered).toBe(1);
    expect((await db.execute("SELECT told_at IS NOT NULL AS told FROM to_confirm WHERE org_id = 'farm'")).rows[0].told).toBe(1);
  } finally {
    setSystemTime();
    globalThis.fetch = catalog;
    restore();
  }
});

test('a vendor who opens the checklist while the email is being sent is not emailed again after that send fails', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  let fail = () => {};
  let sending = () => {};
  const started = new Promise<void>((done) => (sending = done));
  let tries = 0;
  server.mail = async () => {
    tries++;
    if (tries > 1) return;
    sending();
    await new Promise<void>((_, reject) => (fail = () => reject(new Error('Resend down'))));
  };
  try {
    await toConfirm(farm);
    await started;
    expect((await json('GET', '/stores/1/matches', undefined, farm)).state).toBe('ready');
    fail();
    await settled().catch(() => undefined);
    await toConfirm(farm);
    await settled();
    expect(tries).toBe(1);
  } finally {
    restore();
  }
});

test('every member of a large business gets their own ready email, within Resend’s limits', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const now = new Date().toISOString();
  const people = Array.from({ length: 101 }, (_, n) => `p${n}@example.com`);
  await db.batch(
    people.flatMap((email) => [
      { sql: 'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, ?1, ?1, 1, ?2, ?2)', args: [email, now] },
      { sql: "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, 'farm', ?1, 'member', ?2)", args: [email, now] },
    ]),
    'write',
  );
  const catalog = globalThis.fetch;
  const got: string[][] = [];
  const keys: string[] = [];
  globalThis.fetch = asFetch(async (url, init) => {
    if (!url.startsWith('https://api.resend.com/')) return catalog(url, init);
    const body: unknown = JSON.parse(String(init?.body));
    const emails: unknown[] = Array.isArray(body) ? body : [body];
    const to = emails.map((e) => [typeof e === 'object' && e !== null ? Reflect.get(e, 'to') : undefined].flat().map(String));
    if (emails.length > 100 || to.some((t) => t.length > 50)) return Response.json({ name: 'validation_error' }, { status: 422 });
    got.push(...to);
    keys.push(new Headers(init?.headers).get('idempotency-key') ?? '');
    return Response.json({ data: emails.map((_, n) => ({ id: `e${n}` })) });
  });
  server.mail = resend('key', 'Consign <hi@example.com>');
  try {
    await toConfirm(farm);
    await settled();
    expect(got.every((t) => t.length === 1)).toBe(true);
    expect(got.flat().sort()).toEqual(['farm@example.com', ...people].sort());
    expect(new Set(keys).size).toBe(keys.length);
  } finally {
    globalThis.fetch = catalog;
    restore();
  }
});

test('an email Resend refused is still sent once Resend takes it, even a day later', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const catalog = globalThis.fetch;
  let [refuse, delivered] = [true, 0];
  globalThis.fetch = asFetch(async (url, init) => {
    if (!url.startsWith('https://api.resend.com/')) return catalog(url, init);
    if (refuse) return Response.json({ name: 'rate_limit_exceeded' }, { status: 429 });
    delivered++;
    return Response.json({ id: 'e1' });
  });
  server.mail = resend('key', 'Consign <hi@example.com>');
  try {
    await toConfirm(farm);
    await settled();
    setSystemTime(new Date(Date.now() + 25 * 3_600_000));
    refuse = false;
    for (let tries = 0; tries < 2; tries++) {
      await toConfirm(farm);
      await settled();
    }
    expect(delivered).toBe(1);
  } finally {
    setSystemTime();
    globalThis.fetch = catalog;
    restore();
  }
});

test('an email Resend refuses waits ten minutes before the Stores list tries it again', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const catalog = globalThis.fetch;
  let [asks, reads] = [0, 0];
  globalThis.fetch = asFetch(async (url, init) => {
    if (!url.startsWith('https://api.resend.com/')) {
      reads++;
      return catalog(url, init);
    }
    asks++;
    return Response.json({ name: 'invalid_from_address' }, { status: 403 });
  });
  server.mail = resend('key', 'Consign <hi@example.com>');
  try {
    await toConfirm(farm);
    await settled();
    const [asked, read] = [asks, reads];
    for (let polls = 0; polls < 3; polls++) {
      await toConfirm(farm);
      await settled();
    }
    expect([asks, reads]).toEqual([asked, read]);
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    await toConfirm(farm);
    await settled();
    expect(asks).toBe(asked + 1);
  } finally {
    setSystemTime();
    globalThis.fetch = catalog;
    restore();
  }
});

test('the Stores list counts what a vendor has to confirm while its email keeps failing', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  let tries = 0;
  server.mail = async () => {
    tries++;
    throw new Error('Resend down');
  };
  try {
    for (let polls = 0; polls < 3; polls++) {
      await toConfirm(farm);
      await settled();
    }
    expect(await toConfirm(farm)).toEqual([['Co-op', 1]]);
    expect(tries).toBeGreaterThan(1);
  } finally {
    restore();
  }
});

test('an email claim that neither sent nor let go is tried again once it expires', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const restore = await cloverStore(['farm'], [{ id: 'I1', name: 'Eggs', categories: ['farm'] }]);
  const [execute, batch] = [db.execute.bind(db), db.batch.bind(db)];
  let [lookup, letGo] = [true, true];
  db.batch = async (stmts, mode) => {
    if (lookup && stmts.some((t) => sqlOf(t).startsWith('SELECT u.email'))) {
      lookup = false;
      throw new Error('database down');
    }
    return batch(stmts, mode);
  };
  db.execute = async (stmt) => {
    if (letGo && /SET claim = (NULL|iif)/.test(sqlOf(stmt))) {
      letGo = false;
      throw new Error('database down');
    }
    return execute(stmt);
  };
  try {
    for (let tries = 0; tries < 3; tries++) {
      await toConfirm(farm);
      await settled();
    }
    expect(emails.length).toBe(0);
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    await toConfirm(farm);
    await settled();
    expect(emails.map((e) => e.to)).toEqual([['farm@example.com']]);
  } finally {
    setSystemTime();
    Object.assign(db, { execute, batch });
    restore();
  }
});

test('a lookup that fails before the email goes out leaves the vendor to be told on the next try', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const restore = await cloverStore(['Sunrise Farm'], [{ id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] }]);
  const batch = db.batch.bind(db);
  let failing = true;
  db.batch = async (stmts, mode) => {
    if (failing && stmts.some((t) => typeof t !== 'string' && 'sql' in t && t.sql.startsWith('SELECT u.email'))) {
      failing = false;
      throw new Error('lookup failed');
    }
    return batch(stmts, mode);
  };
  try {
    await toConfirm(farm);
    await settled();
    expect(emails.length).toBe(0);
    await toConfirm(farm);
    await settled();
    expect(emails.map((e) => e.text.split('\n')[0])).toEqual(['Co-op is synced. 1 product is ready to confirm.']);
  } finally {
    db.batch = batch;
    restore();
  }
});

test('an item both vendors match leaves the other vendor’s count once one confirms it', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const bakery = await vendorToken('Sunrise Bakery', 'bakery@example.com');
  const restore = await cloverStore(['Sunrise Farm', 'Sunrise Bakery'], [
    { id: 'I1', name: 'Gift Box', categories: ['Sunrise Farm', 'Sunrise Bakery'] },
    { id: 'I2', name: 'Bread', categories: ['Sunrise Bakery'] },
  ]);
  try {
    await toConfirm(bakery);
    await settled();
    expect(await toConfirm(bakery)).toEqual([['Co-op', 2]]);
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I1', productId: '', count: 1 }] }, farm)).status).toBe(200);
    await toConfirm(bakery);
    await settled();
    expect(await toConfirm(bakery)).toEqual([['Co-op', 1]]);
  } finally {
    restore();
  }
});

test('a vendor the admin takes off a store and puts back is counted again', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const items = [{ id: 'I1', name: 'Eggs', categories: ['farm'] }];
  const restore = await cloverStore(['farm'], items);
  try {
    await toConfirm(farm);
    await settled();
    expect(await toConfirm(farm)).toEqual([['Co-op', 1]]);
    expect((await call('DELETE', '/orgs/farm/stores/1', undefined, await admin())).status).toBe(200);
    items.push({ id: 'I2', name: 'Honey', categories: ['farm'] });
    expect((await call('POST', '/orgs/farm/stores', { storeId: '1' }, await admin())).status).toBe(200);
    await toConfirm(farm);
    await settled();
    expect(await toConfirm(farm)).toEqual([['Co-op', 2]]);
  } finally {
    restore();
  }
});

test('an item another vendor already confirmed leaves every other vendor’s list', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const bakery = await vendorToken('Sunrise Bakery', 'bakery@example.com');
  const restore = await cloverStore(['Sunrise Farm', 'Sunrise Bakery'], [
    { id: 'I1', name: 'Loaf', categories: ['Sunrise Farm', 'Sunrise Bakery'] },
    { id: 'I2', name: 'Bun', categories: ['Sunrise Bakery'] },
  ]);
  try {
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I1', productId: '', count: 1 }] }, farm)).status).toBe(200);
    expect(await matchIds(bakery)).toEqual(['I2']);
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I2', productId: '', count: 1 }] }, bakery)).status).toBe(200);
  } finally {
    restore();
  }
});

test('a product deleted after confirming frees its items, and confirming at two stores at once makes one product', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const restore = await cloverStore(['Sunrise Farm'], [{ id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] }]);
  try {
    await addStore('Market');
    await db.batch(["UPDATE stores SET register = 'clover', register_merchant_id = 'M1' WHERE id = '2'", "INSERT INTO org_stores VALUES ('Sunrise Farm', '2')"], 'write');
    const confirm = (store: string) => call('POST', `/stores/${store}/matches`, { items: [{ itemId: 'I1', productId: '', count: 3 }] }, farm);
    expect((await Promise.all([confirm('1'), confirm('2')])).map((r) => r.status)).toEqual([200, 200]);
    const products = (await db.execute("SELECT id FROM products WHERE org_id = 'Sunrise Farm'")).rows.map((r) => String(r.id));
    expect(products).toHaveLength(1);
    expect((await db.execute('SELECT DISTINCT product_id FROM register_items')).rows.map((r) => String(r.product_id))).toEqual(products);
    expect((await call('DELETE', `/products/${products[0]}`, undefined, farm)).status).toBe(200);
    expect((await json('GET', '/stores/1/matches', undefined, farm)).items).toEqual([{ id: 'I1', name: 'Eggs', confirmed: false, productId: '', count: 0 }]);
    expect((await confirm('1')).status).toBe(200);
  } finally {
    restore();
  }
});

test('a second item with a product’s name offers that product and its count, and one product takes one count', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const restore = await cloverStore(['Sunrise Farm'], [
    { id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] },
    { id: 'I2', name: 'eggs ', categories: ['Sunrise Farm'] },
    { id: 'I3', name: 'Honey', categories: ['Sunrise Farm'] },
    { id: 'I4', name: 'HONEY', categories: ['Sunrise Farm'] },
  ]);
  try {
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I1', productId: '', count: 7 }] }, farm)).status).toBe(200);
    const eggs = String((await db.execute("SELECT id FROM products WHERE name = 'Eggs'")).rows[0].id);
    const got = await json('GET', '/stores/1/matches', undefined, farm);
    const second = got.items.find((i: { id: string }) => i.id === 'I2');
    expect([second.productId, second.count]).toEqual([eggs, 7]);
    expect(got.counts).toEqual([{ productId: eggs, count: 7 }]);
    await call('POST', '/set', { storeId: '1', productId: eggs, count: 9 }, farm);
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I2', productId: second.productId, count: null }] }, farm)).status).toBe(200);
    const twice = { items: [{ itemId: 'I3', productId: '', count: 2 }, { itemId: 'I4', productId: '', count: 5 }] };
    expect((await call('POST', '/stores/1/matches', twice, farm)).status).toBe(400);
    expect((await db.execute("SELECT count(*) AS n FROM products WHERE lower(name) = 'honey'")).rows[0].n).toBe(0);
    const stock = await json('GET', '/stores/1/stock?ids=text', undefined, farm);
    expect(stock.map((l: { name: string; count: number }) => [l.name, l.count])).toEqual([['Eggs', 9]]);
  } finally {
    restore();
  }
});

test('a confirm finds products by name as the database does, and a name too long to keep needs a product picked', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const long = 'a'.repeat(100);
  const restore = await cloverStore(['Sunrise Farm'], [
    { id: 'I1', name: 'CAFÉ', categories: ['Sunrise Farm'] },
    { id: 'I2', name: 'Latte', categories: ['Sunrise Farm'] },
    { id: 'I3', name: `${long} small`, categories: ['Sunrise Farm'] },
    { id: 'I4', name: `${long} large`, categories: ['Sunrise Farm'] },
  ]);
  try {
    await call('POST', '/products', { name: 'Café' }, farm);
    await call('POST', '/products', { name: 'CAFÉ' }, farm);
    const upper = String((await db.execute("SELECT id FROM products WHERE name = 'CAFÉ'")).rows[0].id);
    const items = (await json('GET', '/stores/1/matches', undefined, farm)).items;
    expect(items.map((i: { id: string; productId: string }) => [i.id, i.productId])).toEqual([['I1', upper], ['I2', ''], ['I3', ''], ['I4', '']]);
    const clash = { items: [{ itemId: 'I1', productId: '', count: 2 }, { itemId: 'I2', productId: upper, count: 5 }] };
    expect((await call('POST', '/stores/1/matches', clash, farm)).status).toBe(400);
    const both = { items: [{ itemId: 'I3', productId: '', count: 3 }, { itemId: 'I4', productId: '', count: 3 }] };
    expect((await call('POST', '/stores/1/matches', both, farm)).status).toBe(400);
    expect((await db.execute('SELECT count(*) AS n FROM register_items')).rows[0].n).toBe(0);
  } finally {
    restore();
  }
});

test('a confirm writes nothing when the store is removed while its catalog loads', async () => {
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  const restore = await cloverStore(['Sunrise Farm'], [{ id: 'I1', name: 'Eggs', categories: ['Sunrise Farm'] }]);
  const catalog = globalThis.fetch;
  try {
    globalThis.fetch = asFetch(async (url) => {
      if (new URL(url).pathname.endsWith('/items')) await call('DELETE', '/stores/1', undefined, farm);
      return catalog(url);
    });
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'I1', productId: '', count: 3 }] }, farm)).status).toBe(409);
    const left = await db.batch(['SELECT count(*) AS n FROM products', 'SELECT count(*) AS n FROM register_items', 'SELECT count(*) AS n FROM stock'], 'read');
    expect(left.map((r) => r.rows[0].n)).toEqual([0, 0, 0]);
  } finally {
    globalThis.fetch = catalog;
    restore();
  }
});

test('businesses from before the name check wait for the admin once, and an approval survives the next start', async () => {
  await addVendor('Sunrise', 'farm@example.com');
  await db.execute('DROP TABLE name_checks');
  await migrateAccounts(db, server.auth, server.adminEmail);
  await migrateAccounts(db, server.auth, server.adminEmail);
  const waiting = await json('GET', '/names', undefined, await admin());
  expect(waiting.map((w: { kind: string; business: string }) => [w.kind, w.business])).toEqual([['check', 'Sunrise']]);
  expect((await call('POST', `/names/${encodeURIComponent(waiting[0].id)}`, { approve: true }, await admin())).status).toBe(200);
  await migrateAccounts(db, server.auth, server.adminEmail);
  expect(await json('GET', '/names', undefined, await admin())).toEqual([]);
});

test('a Square store matches its location’s items by category or reporting category, across pages, refreshing an expired token', async () => {
  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const farm = await vendorToken('Sunrise Farm', 'farm@example.com');
  await addStore('Co-op');
  await db.batch(
    [
      { sql: "INSERT INTO square_connections VALUES ('M1', ?, ?, '2020-01-01T00:00:00Z', 0, '1')", args: [await seal(TOKEN_ENCRYPTION_KEY, 'old'), await seal(TOKEN_ENCRYPTION_KEY, 'r1')] },
      "UPDATE stores SET register = 'square', register_merchant_id = 'M1', register_location_id = 'L1' WHERE id = '1'",
      "INSERT INTO org_stores VALUES ('Sunrise Farm', '1')",
    ],
    'write',
  );
  const variation = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'ITEM_VARIATION', item_variation_data: { name: 'Dozen' }, ...extra });
  const pages: Record<string, unknown> = {
    '': {
      cursor: 'p2',
      objects: [
        { id: 'A', type: 'ITEM', item_data: { name: 'Eggs', categories: [{ id: 'CAT1' }], variations: [variation('V1'), variation('V2', { absent_at_location_ids: ['L1'], item_variation_data: { name: 'Half dozen' } })] } },
        { id: 'B', type: 'ITEM', present_at_all_locations: false, present_at_location_ids: ['L2'], item_data: { name: 'Milk', categories: [{ id: 'CAT1' }], variations: [variation('V3')] } },
      ],
    },
    p2: {
      objects: [
        { id: 'CAT1', type: 'CATEGORY', category_data: { name: 'Sunrise Farm' } },
        { id: 'CAT2', type: 'CATEGORY', category_data: { name: ' sunrise   farm' } },
        { id: 'C', type: 'ITEM', item_data: { name: 'Honey', reporting_category: { id: 'CAT2' }, variations: [variation('V4')] } },
        { id: 'D', type: 'ITEM', item_data: { name: 'Bread', categories: [], variations: [variation('V5')] } },
      ],
    },
  };
  let refresh = true;
  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/oauth2/token') {
      sent.push(JSON.parse(String(init?.body)).grant_type);
      return refresh ? Response.json({ access_token: 'new', refresh_token: 'r2', expires_at: '2099-01-01T00:00:00Z' }) : new Response('{}', { status: 400 });
    }
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer new');
    return Response.json(pages[u.searchParams.get('cursor') ?? '']);
  });
  try {
    const got = await json('GET', '/stores/1/matches', undefined, farm);
    expect([got.state, ...got.items.map((i: { id: string; name: string }) => `${i.id} ${i.name}`)]).toEqual(['ready', 'V1 Eggs, Dozen', 'V4 Honey']);
    expect(sent).toEqual(['refresh_token']);
    expect(await tokens('square_connections')).toEqual([['M1', 'new', 'r2', '1']]);
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'V2', productId: '', count: 1 }] }, farm)).status).toBe(400);
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'V3', productId: '', count: 1 }] }, farm)).status).toBe(400);
    await db.execute("UPDATE square_connections SET expires_at = '2020-01-01T00:00:00Z'");
    refresh = false;
    expect((await json('GET', '/stores/1/matches', undefined, farm)).state).toBe('unreadable');
    refresh = true;
    await db.execute('UPDATE stores SET register_location_id = NULL');
    expect((await json('GET', '/stores/1/matches', undefined, farm)).state).toBe('unsynced');
    expect((await call('POST', '/stores/1/matches', { items: [{ itemId: 'V4', productId: '', count: 1 }] }, farm)).status).toBe(409);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const SQUARE_KEY = 'square-signature-key';
const CLOVER_AUTH = 'clover-auth-code';
const shelf = async () => Number((await db.execute("SELECT count FROM stock WHERE store_id = '1' AND product_id = 'p1'")).rows[0]?.count);
const salesRows = async () => (await db.execute('SELECT id, quantity, price_cents FROM sales ORDER BY id')).rows.map((r) => [r.id, r.quantity, r.price_cents]);
const sellsAt = async (register: 'square' | 'clover', expires: number | string) => {
  Object.assign(process.env, { SQUARE_WEBHOOK_SIGNATURE_KEY: SQUARE_KEY, CLOVER_WEBHOOK_AUTH_CODE: CLOVER_AUTH, CLOVER_APP_ID: 'app', CLOVER_APP_SECRET: 'secret', CLOVER_ENV: '', SQUARE_ENV: '' });
  await addVendor('farm', 'farm@example.com');
  await addStore('Co-op');
  const [access, refresh] = [await seal(TOKEN_ENCRYPTION_KEY, 'tok'), await seal(TOKEN_ENCRYPTION_KEY, 'r1')];
  await db.batch(
    [
      "INSERT INTO products (id, name, org_id) VALUES ('p1', 'Eggs', 'farm')",
      "INSERT INTO stock VALUES ('1', 'p1', 5)",
      "INSERT INTO org_stores VALUES ('farm', '1')",
      `INSERT INTO register_items VALUES ('1', '${register === 'square' ? 'V1' : 'I1'}', 'farm', 'p1', ${Date.parse('2026-06-01T00:00:00Z')})`,
      register === 'square'
        ? { sql: "INSERT INTO square_connections VALUES ('M1', ?, ?, ?, 0, '1')", args: [access, refresh, expires] }
        : { sql: "INSERT INTO clover_connections VALUES ('M1', ?, ?, ?, 0, '1')", args: [access, refresh, expires] },
      `UPDATE stores SET register = '${register}', register_merchant_id = 'M1', register_location_id = ${register === 'square' ? "'L1'" : 'NULL'} WHERE id = '1'`,
    ],
    'write',
  );
};
const squareEvent = (orderId: string, signature?: string) => {
  const body = JSON.stringify({ merchant_id: 'M1', type: 'order.updated', event_id: crypto.randomUUID(), data: { type: 'order_updated', id: orderId, object: { order_updated: { order_id: orderId, location_id: 'L1', state: 'COMPLETED' } } } });
  const sig = signature ?? createHmac('sha256', SQUARE_KEY).update('https://consign.expo.app/api/square/webhook' + body).digest('base64');
  const headers = { 'content-type': 'application/json', 'x-square-hmacsha256-signature': sig, 'x-forwarded-host': 'consign.expo.app', 'x-forwarded-proto': 'https' };
  return handle(new Request('https://consign--abc123.expo.app/api/square/webhook', { method: 'POST', headers, body }), db, server);
};
const cloverEvent = (body: unknown, auth = CLOVER_AUTH) =>
  handle(new Request('http://x/api/clover/webhook', { method: 'POST', headers: { 'content-type': 'application/json', ...(auth && { 'x-clover-auth': auth }) }, body: JSON.stringify(body) }), db, server);
const cloverOrders = (...ids: string[]) => ({ appId: 'app', merchants: { M1: ids.map((id) => ({ objectId: id, type: 'UPDATE', ts: 1 })) } });

test('a Square sale lowers its vendor’s count once, a return raises it, and nothing else does', async () => {
  await sellsAt('square', '2099-01-01T00:00:00Z');
  const after = '2026-07-01T12:00:00Z';
  const line = (uid: string, quantity: string, cents = 300) => ({ uid, catalog_object_id: 'V1', quantity, gross_sales_money: { amount: cents, currency: 'USD' } });
  const orders: Record<string, unknown> = {
    O1: { id: 'O1', location_id: 'L1', state: 'COMPLETED', closed_at: after, line_items: [line('a', '2', 600), { uid: 'b', catalog_object_id: 'V9', quantity: '1' }, { uid: 'c', quantity: '1' }] },
    O2: { id: 'O2', location_id: 'L1', state: 'COMPLETED', closed_at: after, line_items: [line('a', '4', 1200)] },
    R1: { id: 'R1', location_id: 'L1', state: 'COMPLETED', closed_at: after, returns: [{ source_order_id: 'O2', return_line_items: [{ uid: 'r', source_line_item_uid: 'a', catalog_object_id: 'V1', quantity: '1', gross_return_money: { amount: 300 } }] }] },
    LATE: { id: 'LATE', location_id: 'L1', state: 'COMPLETED', closed_at: after, returns: [{ source_order_id: 'EARLIER', return_line_items: [{ uid: 'r', source_line_item_uid: 'a', quantity: '2', gross_return_money: { amount: 600 } }] }] },
    EARLIER: { id: 'EARLIER', location_id: 'L1', state: 'COMPLETED', closed_at: after, line_items: [line('a', '2', 600)] },
    SWAP: { id: 'SWAP', location_id: 'L1', state: 'COMPLETED', closed_at: after, line_items: [line('n', '1', 300)], returns: [{ source_order_id: 'O1', return_line_items: [{ uid: 'r', source_line_item_uid: 'a', catalog_object_id: 'V1', quantity: '1', gross_return_money: { amount: 300 } }] }] },
    LOOSE: { id: 'LOOSE', location_id: 'L1', state: 'COMPLETED', closed_at: after, returns: [{ return_line_items: [{ uid: 'r', catalog_object_id: 'V1', quantity: '1', gross_return_money: { amount: 300 } }] }] },
    OPEN: { id: 'OPEN', location_id: 'L1', state: 'OPEN', line_items: [line('a', '1')] },
    ELSEWHERE: { id: 'ELSEWHERE', location_id: 'L2', state: 'COMPLETED', closed_at: after, line_items: [line('a', '1')] },
    WEIGHED: { id: 'WEIGHED', location_id: 'L1', state: 'COMPLETED', closed_at: after, line_items: [line('a', '1.5')] },
    OLD: { id: 'OLD', location_id: 'L1', state: 'COMPLETED', closed_at: '2026-05-01T12:00:00Z', line_items: [line('a', '1')] },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = squareOrders(orders);
  try {
    expect((await squareEvent('O1', 'forged')).status).toBe(403);
    expect(await shelf()).toBe(5);
    expect((await squareEvent('O1')).status).toBe(200);
    expect(await shelf()).toBe(3);
    expect((await squareEvent('O1')).status).toBe(200);
    for (const id of ['OPEN', 'ELSEWHERE', 'WEIGHED']) expect((await squareEvent(id)).status).toBe(200);
    expect(await shelf()).toBe(3);
    expect((await squareEvent('O2')).status).toBe(200);
    expect(await shelf()).toBe(0);
    expect((await squareEvent('R1')).status).toBe(200);
    expect((await squareEvent('LOOSE')).status).toBe(200);
    expect(await shelf()).toBe(1);
    expect((await squareEvent('OLD')).status).toBe(200);
    expect(await shelf()).toBe(1);
    expect((await squareEvent('LATE')).status).toBe(200);
    expect(await shelf()).toBe(1);
    expect((await squareEvent('EARLIER')).status).toBe(200);
    expect(await shelf()).toBe(1);
    await db.execute("UPDATE stock SET count = 0");
    expect((await squareEvent('SWAP')).status).toBe(200);
    expect(await shelf()).toBe(0);
    expect((await squareEvent('DOWN')).status).toBe(500);
    expect(await salesRows()).toEqual([['sq:EARLIER:a', 2, 600], ['sq:LATE:r', -2, -600], ['sq:LOOSE:r', -1, -300], ['sq:O1:a', 2, 600], ['sq:O2:a', 4, 1200], ['sq:OLD:a', 1, 300], ['sq:R1:r', -1, -300], ['sq:SWAP:n', 1, 300], ['sq:SWAP:r', -1, -300]]);
    expect((await db.execute('SELECT DISTINCT org_id FROM sales')).rows.map((r) => r.org_id)).toEqual(['farm']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const squareOrders = (orders: Record<string, unknown>, changes: unknown[] = []) =>
  asFetch(async (url, init) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tok');
    const path = new URL(url).pathname;
    if (path === '/v2/inventory/changes/batch-retrieve') return Response.json({ changes });
    const id = path.replace('/v2/orders/', '');
    return id in orders ? Response.json({ order: orders[id] }) : new Response('{}', { status: 500 });
  });

test('a paid Square pickup order lowers the count before it is picked up, and a cancelled fulfillment gives back its items', async () => {
  await sellsAt('square', '2099-01-01T00:00:00Z');
  const line = (uid: string, quantity: string) => ({ uid, catalog_object_id: 'V1', quantity, gross_sales_money: { amount: 300 } });
  const pickup = (state: string) => ({ uid: 'f1', type: 'PICKUP', state, line_item_application: 'ALL' });
  const paid = { location_id: 'L1', tenders: [{ created_at: '2026-07-01T12:00:00Z' }], net_amount_due_money: { amount: 0 } };
  const open = { ...paid, id: 'P', state: 'OPEN', updated_at: '2026-07-01T12:00:01Z', line_items: [line('a', '1')], fulfillments: [pickup('PROPOSED')] };
  const split = (state: string) => [
    { uid: 'f1', type: 'SHIPMENT', state: 'COMPLETED', line_item_application: 'ENTRY_LIST', entries: [{ line_item_uid: 'b', quantity: '1' }] },
    { uid: 'f2', type: 'SHIPMENT', state, line_item_application: 'ENTRY_LIST', entries: [{ line_item_uid: 'b', quantity: '1' }] },
  ];
  const orders: Record<string, unknown> = { P: open, DUE: { ...open, id: 'DUE', net_amount_due_money: { amount: 300 } } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = squareOrders(orders);
  try {
    expect((await squareEvent('P')).status).toBe(200);
    expect((await squareEvent('DUE')).status).toBe(200);
    expect(await shelf()).toBe(4);
    orders.P = { ...open, state: 'COMPLETED', updated_at: '2026-07-02T12:00:00Z', closed_at: '2026-07-02T12:00:00Z', fulfillments: [pickup('CANCELED')] };
    expect((await squareEvent('P')).status).toBe(200);
    expect((await squareEvent('P')).status).toBe(200);
    expect(await shelf()).toBe(5);
    orders.P = open;
    expect((await squareEvent('P')).status).toBe(200);
    expect(await shelf()).toBe(5);
    orders.Q = { ...open, id: 'Q', state: 'COMPLETED', closed_at: '2026-07-02T12:00:00Z', fulfillments: [pickup('CANCELED')] };
    expect((await squareEvent('Q')).status).toBe(200);
    expect(await shelf()).toBe(5);
    orders.S = { ...paid, id: 'S', state: 'OPEN', updated_at: '2026-07-01T12:00:01Z', line_items: [line('b', '2')], fulfillments: split('PROPOSED') };
    expect((await squareEvent('S')).status).toBe(200);
    expect(await shelf()).toBe(3);
    orders.S = { ...paid, id: 'S', state: 'COMPLETED', updated_at: '2026-07-02T12:00:00Z', line_items: [line('b', '2')], fulfillments: split('FAILED') };
    expect((await squareEvent('S')).status).toBe(200);
    expect(await shelf()).toBe(4);
    const refund = (id: string, source: string, uid: string) => ({
      id, location_id: 'L1', state: 'COMPLETED', closed_at: '2026-07-03T12:00:00Z',
      returns: [{ source_order_id: source, return_line_items: [{ uid: 'r', source_line_item_uid: uid, catalog_object_id: 'V1', quantity: '1', gross_return_money: { amount: 300 } }] }],
    });
    orders.RS = refund('RS', 'S', 'b');
    expect((await squareEvent('RS')).status).toBe(200);
    expect(await shelf()).toBe(4);
    orders.RS2 = refund('RS2', 'S', 'b');
    expect((await squareEvent('RS2')).status).toBe(200);
    expect(await shelf()).toBe(5);
    await db.execute('UPDATE stock SET count = 4');
    const twice = { uid: 'f1', type: 'SHIPMENT', line_item_application: 'ENTRY_LIST', entries: [{ line_item_uid: 'c', quantity: '1' }, { line_item_uid: 'c', quantity: '2' }] };
    orders.T = { ...paid, id: 'T', state: 'OPEN', updated_at: '2026-07-01T12:00:01Z', line_items: [line('c', '3')], fulfillments: [{ ...twice, state: 'PROPOSED' }] };
    expect((await squareEvent('T')).status).toBe(200);
    expect(await shelf()).toBe(1);
    orders.RT = refund('RT', 'T', 'c');
    expect((await squareEvent('RT')).status).toBe(200);
    expect(await shelf()).toBe(2);
    orders.T = { ...paid, id: 'T', state: 'COMPLETED', updated_at: '2026-07-02T12:00:00Z', line_items: [line('c', '3')], fulfillments: [{ ...twice, state: 'CANCELED' }] };
    expect((await squareEvent('T')).status).toBe(200);
    expect(await shelf()).toBe(4);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const sellsAtAnnexToo = async () => {
  await sellsAt('square', '2099-01-01T00:00:00Z');
  await addStore('Annex');
  await db.batch(
    [
      "UPDATE stores SET register = 'square', register_merchant_id = 'M1', register_location_id = 'L2' WHERE name = 'Annex'",
      "INSERT INTO org_stores SELECT 'farm', id FROM stores WHERE name = 'Annex'",
      "INSERT INTO stock SELECT id, 'p1', 5 FROM stores WHERE name = 'Annex'",
    ],
    'write',
  );
};
const storeCounts = async () => (await db.execute("SELECT s.name, k.count FROM stock k JOIN stores s ON s.id = k.store_id WHERE k.product_id = 'p1' ORDER BY s.name")).rows.map((r) => [r.name, r.count]);

test('a Square return waits for Square to record where it was shelved, and after an hour counts at its order’s store', async () => {
  await sellsAtAnnexToo();
  const after = '2026-07-01T12:00:00Z';
  const returned = (id: string, refund: string, closed: number) => ({
    id, location_id: 'L1', state: 'COMPLETED', created_at: new Date(Date.now() - 3 * 3_600_000).toISOString(), closed_at: new Date(closed).toISOString(), refunds: [{ id: refund }],
    returns: [{ source_order_id: 'O', return_line_items: [{ uid: 'r', source_line_item_uid: 'a', catalog_object_id: 'V1', quantity: '1', gross_return_money: { amount: 300 } }] }],
  });
  const orders: Record<string, unknown> = {
    O: { id: 'O', location_id: 'L1', state: 'COMPLETED', closed_at: after, line_items: [{ uid: 'a', catalog_object_id: 'V1', quantity: '2', gross_sales_money: { amount: 600 } }] },
    NEW: returned('NEW', 'RF1', Date.now()),
    OLD: returned('OLD', 'RF2', Date.now() - 2 * 3_600_000),
  };
  const moved: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = squareOrders(orders, moved);
  try {
    expect((await squareEvent('O')).status).toBe(200);
    expect((await squareEvent('NEW')).status).toBe(500);
    expect(await storeCounts()).toEqual([['Annex', 5], ['Co-op', 3]]);
    moved.push({ type: 'ADJUSTMENT', adjustment: { refund_id: 'RF1', from_location_id: 'L2', to_location_id: 'L2', catalog_object_id: 'V1', from_state: 'SOLD', to_state: 'RETURNED_BY_CUSTOMER', quantity: '1' } });
    expect((await squareEvent('NEW')).status).toBe(200);
    expect((await squareEvent('OLD')).status).toBe(200);
    expect(await storeCounts()).toEqual([['Annex', 6], ['Co-op', 4]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a Square return made at another location raises that store’s count', async () => {
  await sellsAtAnnexToo();
  const after = '2026-07-01T12:00:00Z';
  const orders: Record<string, unknown> = {
    O: { id: 'O', location_id: 'L1', state: 'COMPLETED', closed_at: after, line_items: [{ uid: 'a', catalog_object_id: 'V1', quantity: '2', gross_sales_money: { amount: 600 } }] },
    R: {
      id: 'R', location_id: 'L1', state: 'COMPLETED', closed_at: after, refunds: [{ id: 'RF1' }],
      returns: [{ source_order_id: 'O', return_line_items: [{ uid: 'r', source_line_item_uid: 'a', catalog_object_id: 'V1', quantity: '1', gross_return_money: { amount: 300 } }] }],
    },
  };
  orders.R2 = { ...(orders.R ?? {}), id: 'R2', refunds: [{ id: 'RF2' }] };
  const moved = [
    { type: 'ADJUSTMENT', adjustment: { refund_id: 'OTHER', location_id: 'L1', catalog_object_id: 'V1', from_state: 'SOLD', to_state: 'RETURNED_BY_CUSTOMER', quantity: '1' } },
    { type: 'ADJUSTMENT', adjustment: { refund_id: 'RF1', from_location_id: 'L2', to_location_id: 'L2', catalog_object_id: 'V1', from_state: 'SOLD', to_state: 'RETURNED_BY_CUSTOMER', quantity: '1' } },
    { type: 'ADJUSTMENT', adjustment: { refund_id: 'RF2', location_id: 'L2', catalog_object_id: 'V1', from_state: 'SOLD', to_state: 'RETURNED_BY_CUSTOMER', quantity: '1' } },
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = squareOrders(orders, moved);
  try {
    expect((await squareEvent('O')).status).toBe(200);
    expect((await squareEvent('R')).status).toBe(200);
    expect((await squareEvent('R')).status).toBe(200);
    expect((await squareEvent('R2')).status).toBe(200);
    expect(await storeCounts()).toEqual([['Annex', 7], ['Co-op', 3]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const cloverAnswers = (orders: Record<string, { paymentState: string; paid?: number; offline?: number; refunded?: number; test?: boolean; lines: Record<string, unknown>[]; payments?: Record<string, unknown>[] }>, modified = () => 1) =>
  asFetch(async (url) => {
    const u = new URL(url);
    const [, id, rest] = u.pathname.match(/^\/v3\/merchants\/M1\/orders\/([^/]+)(\/line_items|\/payments)?$/) ?? [];
    const order = id ? orders[id] : undefined;
    if (!order) return new Response('{}', { status: 404 });
    const lineIds = (p: Record<string, unknown>): unknown[] => {
      const covered = p.lineItemPayments;
      return typeof covered === 'object' && covered !== null && 'elements' in covered && Array.isArray(covered.elements) ? covered.elements.map((e) => e.id) : [];
    };
    const payments = (order.payments ?? (order.paid ? [{ result: 'FAIL', createdTime: 1 }, { result: 'SUCCESS', createdTime: order.paid, ...(order.offline && { clientCreatedTime: order.offline }) }] : [])).map((p, n) => ({ id: `pay${n}`, ...p }));
    const page = (elements: unknown[]) => Response.json({ elements: Number(u.searchParams.get('offset')) ? [] : elements });
    if (rest === '/payments') return page(payments.map((p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'lineItemPayments'))));
    if (rest) return page(order.lines.map((l) => (u.searchParams.get('expand') === 'payments' ? { ...l, payments: { elements: payments.filter((p) => lineIds(p).includes(l.id)).map((p) => ({ id: p.id })) } } : l)));
    const expand = u.searchParams.get('expand');
    if (!expand) return Response.json({ id, modifiedTime: modified() });
    return Response.json({
      id,
      modifiedTime: modified(),
      testMode: order.test ?? false,
      state: 'locked',
      paymentState: order.paymentState,
      createdTime: Date.parse('2026-05-01T00:00:00Z'),
      ...(expand.includes('payments') && { payments: { elements: payments.map((p) => ({ ...p, lineItemPayments: { elements: lineIds(p).slice(0, 100).map((line) => ({ id: line })) } })) } }),
      refunds: { elements: order.refunded ? [{ createdTime: order.refunded }] : [] },
    });
  });

test('a Clover payment that covers more than 100 lines still times each of its lines by it', async () => {
  await sellsAt('clover', 0);
  const [before, after] = ['2026-05-15T00:00:00Z', '2026-07-01T12:00:00Z'].map(Date.parse);
  const line = (id: string, item = 'I9') => ({ id, item: { id: item }, price: 1, createdTime: before });
  const many = Array.from({ length: 100 }, (_, n) => line(`x${n}`));
  const covers = (ids: string[]) => ({ elements: ids.map((id) => ({ id })) });
  const orders: Parameters<typeof cloverAnswers>[0] = {
    X: {
      paymentState: 'PAID',
      payments: [
        { result: 'SUCCESS', createdTime: before, lineItemPayments: covers(['a']) },
        { result: 'SUCCESS', createdTime: after, lineItemPayments: covers([...many.map((l) => l.id), 'eggs']) },
      ],
      lines: [line('a'), ...many, line('eggs', 'I1')],
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = cloverAnswers(orders);
  try {
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await shelf()).toBe(4);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a paid Clover sale lowers its vendor’s count once, a refunded line raises it, only with Clover’s auth code', async () => {
  await sellsAt('clover', 0);
  const [before, after, later] = ['2026-05-15T00:00:00Z', '2026-07-01T12:00:00Z', '2026-07-02T12:00:00Z'].map(Date.parse);
  const eggs = (id: string, more: Record<string, unknown> = {}) => ({ id, item: { id: 'I1' }, price: 300, ...more });
  const orders: Parameters<typeof cloverAnswers>[0] = {
    C1: { paymentState: 'PAID', paid: after, lines: [eggs('l1'), eggs('l2', { unitQty: 2000 }), eggs('l4', { unitQty: 0 }), { id: 'l3', item: { id: 'I9' }, price: 100 }] },
    UNPAID: { paymentState: 'OPEN', lines: [eggs('l1')] },
    EARLY: { paymentState: 'REFUNDED', paid: before, refunded: before, lines: [eggs('l1', { refunded: true })] },
    SWAPPED: { paymentState: 'PAID', paid: before, lines: [eggs('old', { exchanged: true, createdTime: before }), eggs('new', { createdTime: after })] },
    SPLIT: {
      paymentState: 'PAID',
      payments: [
        { result: 'SUCCESS', createdTime: before, lineItemPayments: { elements: [{ id: 'a' }] } },
        { result: 'SUCCESS', createdTime: after, lineItemPayments: { elements: [{ id: 'b' }] } },
      ],
      lines: [{ id: 'a', item: { id: 'I9' }, price: 100, createdTime: before }, eggs('b', { createdTime: before })],
    },
    PART: {
      paymentState: 'PARTIALLY_PAID',
      payments: [{ result: 'SUCCESS', createdTime: after, lineItemPayments: { elements: [{ id: 'mine' }] } }],
      lines: [eggs('mine'), eggs('unpaid')],
    },
    TRIAL: { paymentState: 'PAID', paid: after, test: true, lines: [eggs('t')] },
    TOPPED: { paymentState: 'PAID', paid: before, payments: [{ result: 'SUCCESS', createdTime: before }, { result: 'SUCCESS', createdTime: after }], lines: [eggs('first', { createdTime: before })] },
    OFFLINE: { paymentState: 'PAID', paid: after, offline: before, lines: [eggs('l1')] },
    MANY: { paymentState: 'PAID', paid: after, lines: [...Array.from({ length: 150 }, (_, n) => ({ id: `x${n}`, item: { id: 'I9' }, price: 1 })), eggs('last')] },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = cloverAnswers(orders);
  try {
    expect((await cloverEvent({ verificationCode: 'abc' }, '')).status).toBe(200);
    expect((await cloverEvent(cloverOrders('O:C1'), 'wrong')).status).toBe(401);
    expect((await cloverEvent(cloverOrders('O:C1'), '')).status).toBe(401);
    expect(await shelf()).toBe(5);
    expect((await cloverEvent(cloverOrders('O:C1', 'O:UNPAID', 'O:EARLY', 'O:OFFLINE', 'O:SWAPPED', 'O:TOPPED', 'O:SPLIT', 'O:PART', 'O:TRIAL', 'I:I1'))).status).toBe(200);
    expect(await shelf()).toBe(0);
    expect((await cloverEvent(cloverOrders('O:C1'))).status).toBe(200);
    expect(await shelf()).toBe(0);
    await db.execute("UPDATE stock SET count = 3");
    const lowered = (await db.execute("SELECT id FROM stock_changes WHERE id LIKE 'cl:%' ORDER BY id")).rows.map((r) => r.id);
    expect(lowered).toEqual(['cl:C1:l1', 'cl:C1:l2', 'cl:C1:l4', 'cl:SPLIT:b', 'cl:SWAPPED:new']);
    orders.C1 = { ...orders.C1, paymentState: 'PARTIALLY_REFUNDED', refunded: later, lines: [eggs('l1', { refunded: true }), ...orders.C1.lines.slice(1)] };
    orders.EARLY = { ...orders.EARLY, refunded: later };
    expect((await cloverEvent(cloverOrders('O:C1', 'O:EARLY'))).status).toBe(200);
    expect(await shelf()).toBe(4);
    expect((await cloverEvent(cloverOrders('O:MANY'))).status).toBe(200);
    expect(await shelf()).toBe(3);
    expect(await salesRows()).toEqual([
      ['cl:C1:l1', 1, 300], ['cl:C1:l1:refund', -1, -300], ['cl:C1:l2', 2, 600], ['cl:C1:l4', 1, 300],
      ['cl:EARLY:l1', 1, 300], ['cl:EARLY:l1:refund', -1, -300], ['cl:MANY:last', 1, 300], ['cl:OFFLINE:l1', 1, 300], ['cl:SPLIT:b', 1, 300], ['cl:SWAPPED:new', 1, 300], ['cl:SWAPPED:old', 1, 300], ['cl:SWAPPED:old:refund', -1, -300], ['cl:TOPPED:first', 1, 300],
    ]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('two Clover sales at once share one token refresh and both lower the count', async () => {
  await sellsAt('clover', 1);
  const sold = { paymentState: 'PAID', paid: Date.parse('2026-07-01T12:00:00Z'), lines: [{ id: 'l1', item: { id: 'I1' }, price: 300 }] };
  const orders = cloverAnswers({ A: sold, B: sold });
  let spent: Promise<void> | undefined;
  const refreshes: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = asFetch(async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/oauth/v2/refresh') {
      refreshes.push(JSON.parse(String(init?.body)).refresh_token);
      if (spent) {
        await spent;
        return new Response('{}', { status: 400 });
      }
      spent = new Promise((r) => setTimeout(r, 20));
      await spent;
      return Response.json({ access_token: 'new', refresh_token: 'r2', access_token_expiration: 4_102_444_800 });
    }
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer new');
    return orders(url, init);
  });
  try {
    const statuses = (await Promise.all([cloverEvent(cloverOrders('O:A')), cloverEvent(cloverOrders('O:B'))])).map((r) => r.status);
    expect(statuses).toEqual([200, 200]);
    expect(refreshes).toEqual(['r1', 'r1']);
    expect(await shelf()).toBe(3);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a refund raises the product its sale lowered, even after the item moved to another vendor', async () => {
  await sellsAt('clover', 0);
  const sold = { paymentState: 'PAID', paid: Date.parse('2026-07-01T12:00:00Z'), lines: [{ id: 'l1', item: { id: 'I1' }, price: 300 }] };
  const orders: Parameters<typeof cloverAnswers>[0] = { X: sold };
  const realFetch = globalThis.fetch;
  globalThis.fetch = cloverAnswers(orders);
  try {
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await shelf()).toBe(4);
    await db.batch(
      [
        "INSERT INTO organization (id, name, slug, createdAt) VALUES ('bakery', 'Bakery', 'bakery', '2026-01-01')",
        "INSERT INTO products (id, name, org_id) VALUES ('p2', 'Eggs', 'bakery')",
        "INSERT INTO org_stores VALUES ('bakery', '1')",
        "INSERT INTO stock VALUES ('1', 'p2', 5)",
        "UPDATE register_items SET org_id = 'bakery', product_id = 'p2'",
      ],
      'write',
    );
    orders.X = { ...sold, paymentState: 'REFUNDED', refunded: Date.parse('2026-07-02T12:00:00Z'), lines: [{ id: 'l1', item: { id: 'I1' }, price: 300, refunded: true }] };
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    const counts = (await db.execute("SELECT product_id, count FROM stock WHERE store_id = '1' ORDER BY product_id")).rows.map((r) => [r.product_id, r.count]);
    expect(counts).toEqual([['p1', 5], ['p2', 5]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a refund gives back only what its sale took from the shelf', async () => {
  await sellsAt('clover', 0);
  await db.execute("UPDATE stock SET count = 1");
  const sold = { paymentState: 'PAID', paid: Date.parse('2026-07-01T12:00:00Z'), lines: [{ id: 'l1', item: { id: 'I1' }, price: 300, unitQty: 3000 }] };
  const orders: Parameters<typeof cloverAnswers>[0] = { X: sold };
  const realFetch = globalThis.fetch;
  globalThis.fetch = cloverAnswers(orders);
  try {
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await shelf()).toBe(0);
    orders.X = { ...sold, paymentState: 'CREDITED', refunded: Date.parse('2026-07-02T12:00:00Z') };
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await shelf()).toBe(1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a Clover exchange gives back the exchanged item before counting its replacement', async () => {
  await sellsAt('clover', 0);
  await db.batch(["INSERT INTO products (id, name, org_id) VALUES ('p2', 'Milk', 'farm')", "INSERT INTO stock VALUES ('1', 'p2', 5)", `INSERT INTO register_items VALUES ('1', 'I2', 'farm', 'p2', 0)`], 'write');
  const paid = Date.parse('2026-07-01T12:00:00Z');
  const orders: Parameters<typeof cloverAnswers>[0] = { X: { paymentState: 'PAID', paid, lines: [{ id: 'l1', item: { id: 'I1' }, price: 300 }] } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = cloverAnswers(orders);
  const counts = async () => (await db.execute("SELECT product_id, count FROM stock WHERE store_id = '1' ORDER BY product_id")).rows.map((r) => [r.product_id, r.count]);
  try {
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await counts()).toEqual([['p1', 4], ['p2', 5]]);
    orders.X = { paymentState: 'PAID', paid, lines: [{ id: 'l1', item: { id: 'I1' }, price: 300, exchanged: true }, { id: 'l2', item: { id: 'I2' }, price: 300 }] };
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await counts()).toEqual([['p1', 5], ['p2', 4]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a voided Clover payment gives its count back, paying again lowers it again, and a partly paid order waits until it is paid', async () => {
  await sellsAt('clover', 0);
  const [paid, repaid] = ['2026-07-01T12:00:00Z', '2026-07-02T12:00:00Z'].map(Date.parse);
  const eggs = { id: 'l1', item: { id: 'I1' }, price: 300 };
  const half = { result: 'SUCCESS', createdTime: paid, lineItemPayments: { elements: [{ id: 'h1', percentage: 5000 }] } };
  const orders: Parameters<typeof cloverAnswers>[0] = {
    X: { paymentState: 'PAID', paid, lines: [eggs] },
    P: { paymentState: 'PARTIALLY_PAID', payments: [half], lines: [{ ...eggs, id: 'h1' }] },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = cloverAnswers(orders);
  try {
    expect((await cloverEvent(cloverOrders('O:X', 'O:P'))).status).toBe(200);
    expect(await shelf()).toBe(4);
    orders.X = { paymentState: 'OPEN', payments: [{ result: 'VOIDED', createdTime: paid }], lines: [eggs] };
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await shelf()).toBe(5);
    orders.X = { paymentState: 'PAID', payments: [{ result: 'VOIDED', createdTime: paid }, { result: 'SUCCESS', createdTime: repaid }], lines: [eggs] };
    orders.P = { ...orders.P, paymentState: 'PAID', payments: [half, { ...half, createdTime: repaid }] };
    expect((await cloverEvent(cloverOrders('O:X', 'O:P'))).status).toBe(200);
    expect((await cloverEvent(cloverOrders('O:X', 'O:P'))).status).toBe(200);
    expect(await shelf()).toBe(3);
    expect(await salesRows()).toEqual([['cl:P:h1', 1, 300], ['cl:X:l1', 1, 300], ['cl:X:l1:1', 1, 300], ['cl:X:l1:refund', -1, -300]]);
    expect((await db.execute('SELECT DISTINCT org_id FROM sales')).rows.map((r) => r.org_id)).toEqual(['farm']);
    orders.Y = { paymentState: 'PAID', paid, lines: [{ ...eggs, id: 'y1' }, { ...eggs, id: 'y2', unitQty: 2000 }] };
    expect((await cloverEvent(cloverOrders('O:Y'))).status).toBe(200);
    expect(await shelf()).toBe(0);
    orders.Y = { paymentState: 'PAID', payments: [{ result: 'VOIDED', createdTime: paid }, { result: 'SUCCESS', createdTime: repaid }], lines: [{ ...eggs, id: 'y1' }] };
    expect((await cloverEvent(cloverOrders('O:Y'))).status).toBe(200);
    expect(await shelf()).toBe(2);
    delete orders.Y;
    expect((await cloverEvent(cloverOrders('O:Y'))).status).toBe(200);
    expect(await shelf()).toBe(3);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('an older Clover read that finishes after a newer one changes nothing', async () => {
  await sellsAt('clover', 0);
  const paid = Date.parse('2026-07-01T12:00:00Z');
  const sold = { paymentState: 'PAID', paid, lines: [{ id: 'l1', item: { id: 'I1' }, price: 300 }] };
  const refunded = { ...sold, paymentState: 'REFUNDED', refunded: paid + 1000, lines: [{ id: 'l1', item: { id: 'I1' }, price: 300, refunded: true }] };
  const answers = { old: cloverAnswers({ X: sold }, () => 2), new: cloverAnswers({ X: refunded }, () => 3) };
  let phase: keyof typeof answers = 'old';
  let reached = () => {};
  let release = () => {};
  const atReread = new Promise<void>((r) => (reached = r));
  const held = new Promise<void>((r) => (release = r));
  const realFetch = globalThis.fetch;
  globalThis.fetch = answers.old;
  try {
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await shelf()).toBe(4);
    globalThis.fetch = asFetch(async (url, init) => {
      const mine = phase;
      const u = new URL(url);
      if (mine === 'old' && !u.searchParams.get('expand') && u.pathname.endsWith('/orders/X')) {
        reached();
        await held;
      }
      return answers[mine](url, init);
    });
    const late = cloverEvent(cloverOrders('O:X'));
    await atReread;
    phase = 'new';
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await shelf()).toBe(5);
    release();
    expect((await late).status).toBe(200);
    expect(await shelf()).toBe(5);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a Clover order that changes while it is read is read again on Clover’s retry', async () => {
  await sellsAt('clover', 0);
  let version = 0;
  const orders: Parameters<typeof cloverAnswers>[0] = { X: { paymentState: 'PAID', paid: Date.parse('2026-07-01T12:00:00Z'), lines: [{ id: 'l1', item: { id: 'I1' }, price: 300 }] } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = cloverAnswers(orders, () => version++);
  try {
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(500);
    expect(await shelf()).toBe(5);
    globalThis.fetch = cloverAnswers(orders);
    expect((await cloverEvent(cloverOrders('O:X'))).status).toBe(200);
    expect(await shelf()).toBe(4);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a vendor’s sales report shows only its own sales in the range, and leaves cancellations out of the totals', async () => {
  const farm = await vendorToken('farm', 'farm@example.com');
  const bakery = await vendorToken('bakery', 'bakery@example.com');
  await addStore('Co-op');
  const [from, to] = [Date.parse('2026-07-01T05:00:00Z'), Date.parse('2026-07-08T05:00:00Z')];
  const sale = (id: string, product: string, qty: number, cents: number, at: number, store = '1', of: string | null = null) => ({
    sql: 'INSERT INTO sales VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    args: [id, store, product, qty, cents, at, of, product === 'p2' ? 'bakery' : 'farm'],
  });
  await db.batch(
    [
      "INSERT INTO products (id, name, org_id) VALUES ('p1', 'Eggs', 'farm'), ('p2', 'Bread', 'bakery')",
      sale('cl:EDGE:l1', 'p1', 1, 450, from),
      sale('sq:O1:a', 'p1', 2, 600, from + 3_600_000),
      sale('sq:O2:a', 'p1', 3, 900, from + 7_200_000),
      sale('sq:O2:a:cancel:f1', 'p1', -3, -900, from + 10_800_000, '1', 'sq:O2:a'),
      sale('sq:R2:r', 'p1', -3, -900, from + 10_800_000, '1', 'sq:O2:a'),
      sale('sq:R1:r', 'p1', -1, -300, from + 14_400_000, '1', 'sq:O1:a'),
      sale('sq:GONE:a', 'p1', 1, 300, from + 18_000_000, 'gone'),
      sale('cl:BREAD:l1', 'p2', 5, 2500, from + 3_600_000),
      sale('cl:BEFORE:l1', 'p1', 7, 2100, from - 1),
      sale('cl:AFTER:l1', 'p1', 7, 2100, to),
    ],
    'write',
  );
  const report = (code: string, range = `from=${from}&to=${to}`) => json('GET', `/sales?${range}`, undefined, code);
  expect(await report(farm)).toEqual({
    sales: [
      { id: 'sq:GONE:a', at: from + 18_000_000, store: '', product: 'Eggs', units: 1, cents: 300 },
      { id: 'sq:R1:r', at: from + 14_400_000, store: 'Co-op', product: 'Eggs', units: -1, cents: -300 },
      { id: 'sq:R2:r', at: from + 10_800_000, store: 'Co-op', product: 'Eggs', units: -3, cents: -900 },
      { id: 'sq:O2:a', at: from + 7_200_000, store: 'Co-op', product: 'Eggs', units: 3, cents: 900 },
      { id: 'sq:O1:a', at: from + 3_600_000, store: 'Co-op', product: 'Eggs', units: 2, cents: 600 },
      { id: 'cl:EDGE:l1', at: from, store: 'Co-op', product: 'Eggs', units: 1, cents: 450 },
    ],
    count: 6,
    refunds: 2,
    units: 3,
    cents: 1050,
    products: [{ id: 'p1', name: 'Eggs', units: 3, cents: 1050 }],
    stores: [
      { id: '1', name: 'Co-op', units: 2, cents: 750 },
      { id: 'gone', name: '', units: 1, cents: 300 },
    ],
  });
  expect(await report(farm, `from=${from}&to=${to}&store=1`)).toMatchObject({ count: 5, refunds: 2, units: 2, cents: 750, stores: [{ id: '1', name: 'Co-op', units: 2, cents: 750 }] });
  expect((await call('GET', `/sales?from=${from}&to=${to}&store=not%20an%20id`, undefined, farm)).status).toBe(400);
  expect(await report(bakery)).toEqual({ sales: [{ id: 'cl:BREAD:l1', at: from + 3_600_000, store: 'Co-op', product: 'Bread', units: 5, cents: 2500 }], count: 1, refunds: 0, units: 5, cents: 2500, products: [{ id: 'p2', name: 'Bread', units: 5, cents: 2500 }], stores: [{ id: '1', name: 'Co-op', units: 5, cents: 2500 }] });
  expect(await report(await admin())).toEqual({ sales: [], count: 0, refunds: 0, units: 0, cents: 0, products: [], stores: [] });
  for (const range of [`from=${to}&to=${from}`, `from=${from}&to=${from}`, `from=${from}`, `to=${to}`, `from=&to=${to}`, 'from=a&to=b', `from=${from}.5&to=${to}`])
    expect((await call('GET', `/sales?${range}`, undefined, farm)).status).toBe(400);
  expect((await call('GET', `/sales?from=${from}&to=${to}`, undefined, '')).status).toBe(401);
  await call('DELETE', '/products/p1', undefined, farm);
  await db.execute("INSERT INTO products (id, name, org_id) VALUES ('p1', 'Rye', 'bakery')");
  expect((await report(farm)).sales.map((s: { product: string }) => s.product)).toEqual(['', '', '', '', '', '']);
  expect((await report(farm)).cents).toBe(1050);
  expect((await report(bakery)).sales.map((s: { id: string }) => s.id)).toEqual(['cl:BREAD:l1']);
});

test('sales recorded before they kept their vendor get it from their product on the next start', async () => {
  await addVendor('farm', 'farm@example.com');
  await db.batch(
    [
      'DROP INDEX sales_org_at',
      'ALTER TABLE sales DROP COLUMN org_id',
      "INSERT INTO products (id, name, org_id) VALUES ('p1', 'Eggs', 'farm')",
      "INSERT INTO sales VALUES ('cl:OLD:l1', '1', 'p1', 1, 300, 5, NULL), ('cl:LOST:l1', '1', 'gone', 1, 300, 5, NULL)",
    ],
    'write',
  );
  await migrateAccounts(db, server.auth, server.adminEmail);
  expect((await db.execute('SELECT id, org_id FROM sales ORDER BY id')).rows.map((r) => [r.id, r.org_id])).toEqual([['cl:LOST:l1', null], ['cl:OLD:l1', 'farm']]);
});

test('a refund after its product was deleted and its ID reused stays with the vendor that sold it', async () => {
  await sellsAt('square', '2099-01-01T00:00:00Z');
  const after = '2026-07-01T12:00:00Z';
  const line = { catalog_object_id: 'V1', quantity: '2' };
  const sold = (id: string) => ({ id, location_id: 'L1', state: 'COMPLETED', closed_at: after, line_items: [{ ...line, uid: 'a', gross_sales_money: { amount: 600 } }] });
  const refund = (id: string, of: string) => ({
    id,
    location_id: 'L1',
    state: 'COMPLETED',
    closed_at: after,
    returns: [{ source_order_id: of, return_line_items: [{ ...line, uid: 'r', source_line_item_uid: 'a', gross_return_money: { amount: 600 } }] }],
  });
  const orders: Record<string, unknown> = { O1: sold('O1'), O2: sold('O2'), R1: refund('R1', 'O1'), R2: refund('R2', 'O2') };
  const realFetch = globalThis.fetch;
  globalThis.fetch = squareOrders(orders);
  try {
    expect((await squareEvent('O1')).status).toBe(200);
    expect((await squareEvent('O2')).status).toBe(200);
    await db.execute('DELETE FROM rate_limit');
    await setPassword('farm@example.com');
    const farm = await signIn('farm@example.com');
    const bakery = await vendorToken('bakery', 'bakery@example.com');
    const range = `from=${Date.parse('2026-06-01T00:00:00Z')}&to=${Date.parse('2026-08-01T00:00:00Z')}`;
    await call('DELETE', '/products/p1', undefined, farm);
    expect((await squareEvent('R1')).status).toBe(200);
    expect(await json('GET', `/sales?${range}`, undefined, farm)).toMatchObject({ count: 3, units: 2, cents: 600 });
    await db.batch(["INSERT INTO products (id, name, org_id) VALUES ('p1', 'Rye', 'bakery')", "INSERT INTO org_stores VALUES ('bakery', '1')"], 'write');
    expect((await squareEvent('R2')).status).toBe(200);
    expect(await json('GET', `/sales?${range}`, undefined, farm)).toMatchObject({ count: 4, units: 0, cents: 0 });
    expect(await json('GET', `/sales?${range}`, undefined, bakery)).toEqual({ sales: [], count: 0, refunds: 0, units: 0, cents: 0, products: [], stores: [] });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a deleted product’s ID can’t be added again once a sale used it, and a refund of a sale with no known vendor reaches no one', async () => {
  await sellsAt('square', '2099-01-01T00:00:00Z');
  const after = '2026-07-01T12:00:00Z';
  const line = { catalog_object_id: 'V1', quantity: '2' };
  const orders: Record<string, unknown> = {
    O1: { id: 'O1', location_id: 'L1', state: 'COMPLETED', closed_at: after, line_items: [{ ...line, uid: 'a', gross_sales_money: { amount: 600 } }] },
    R1: { id: 'R1', location_id: 'L1', state: 'COMPLETED', closed_at: after, returns: [{ source_order_id: 'O1', return_line_items: [{ ...line, uid: 'r', source_line_item_uid: 'a', gross_return_money: { amount: 600 } }] }] },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = squareOrders(orders);
  try {
    expect((await squareEvent('O1')).status).toBe(200);
    await db.execute('DELETE FROM rate_limit');
    await setPassword('farm@example.com');
    const farm = await signIn('farm@example.com');
    const bakery = await vendorToken('bakery', 'bakery@example.com');
    await call('DELETE', '/products/p1', undefined, farm);
    const added = await json('POST', '/changes', { changes: [{ id: 'p1', kind: 'add', list: 'products', name: 'Rye' }] }, bakery);
    expect(added.results).toEqual([{ id: 'p1', ok: false, error: 'That product or store was removed. The list is up to date now.' }]);
    expect((await db.execute("SELECT 1 FROM products WHERE id = 'p1'")).rows.length).toBe(0);
    await db.batch(["UPDATE sales SET org_id = NULL", "INSERT INTO products (id, name, org_id) VALUES ('p1', 'Rye', 'bakery')", "INSERT INTO org_stores VALUES ('bakery', '1')"], 'write');
    expect((await squareEvent('R1')).status).toBe(200);
    expect((await db.execute("SELECT org_id FROM sales WHERE id = 'sq:R1:r'")).rows.map((r) => r.org_id)).toEqual([null]);
    const range = `from=${Date.parse('2026-06-01T00:00:00Z')}&to=${Date.parse('2026-08-01T00:00:00Z')}`;
    expect(await json('GET', `/sales?${range}`, undefined, bakery)).toEqual({ sales: [], count: 0, refunds: 0, units: 0, cents: 0, products: [], stores: [] });
  } finally {
    globalThis.fetch = realFetch;
  }
});
