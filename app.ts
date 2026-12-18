import type { Answer, Overlay, Result, Sources } from './app.contract.d.ts';
import { registerSync } from '@exact/background';
import { writeText } from '@exact/clipboard';

// The server's address, fixed at build: API_BASE_URL for a deploy (Expo Hosting's /api, see
// scripts/build-web.sh), else the local server.ts, which listens on it.
export const API = import.meta.env.API_BASE_URL ?? 'http://127.0.0.1:8787';
const SITE = API.endsWith('/api') ? API.slice(0, -'/api'.length) : 'http://127.0.0.1:8765';
// Changes wait in this on-device database until the server takes them.
const OUTBOX = 'app:/data/outbox.db';
export const grants = `net.fetch ${API}\nsqlite.open ${OUTBOX}\ndevice.background-sync`;

// IDs are text: a UUID this or another device made, or a number from before ("1").
type Row = { id: string; name: string; out: number; low: number };
type Line = { id: string; name: string; count: number };
const field = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? Reflect.get(v, key) : undefined);
const isRow = (v: unknown): v is Row =>
  typeof field(v, 'id') === 'string' && typeof field(v, 'name') === 'string' && Number.isInteger(field(v, 'out')) && Number.isInteger(field(v, 'low'));
const isLine = (v: unknown): v is Line =>
  typeof field(v, 'id') === 'string' && typeof field(v, 'name') === 'string' && Number.isInteger(field(v, 'count'));

// The session token (or, on a phone signed in before email sign-in, the old team code) travels as a bearer token.
const request = (code: string, path: string, init: RequestInit = {}, timeout = 10000) =>
  fetch(`${API}${path}`, { ...init, exactTimeout: timeout, headers: { ...(code && { authorization: `Bearer ${code}` }), 'content-type': 'application/json' } });

// A read: undefined when the code was refused, so the screen can ask for it again.
async function read(code: string, path: string, timeout?: number): Promise<unknown[] | undefined> {
  const res = await request(code, path, {}, timeout);
  if (res.status === 401) return undefined;
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error('The server returned an invalid list.');
  return body;
}

// A write: always a shaped reply, so the screen can say what went wrong.
async function write(code: string, path: string, init: RequestInit) {
  try {
    const res = await request(code, path, init);
    if (res.ok) return { ok: true, error: '' };
    const body: { error?: unknown } = await res.json().catch(() => ({}));
    return { ok: false, error: typeof body.error === 'string' ? body.error : 'The server had a problem. Try again.' };
  } catch (e) {
    if (errCode(e) === 'bake') throw e; // no server at build
    return { ok: false, error: 'Can’t reach the server. Check your connection and try again.' };
  }
}

// The server's list with this device's adds still waiting.
async function names(code: string, list: List, storage: Storage): Promise<Result<'loadStores'>> {
  if (code === '') return { code, denied: false, items: [], offline: false };
  // Waiting adds before the server's list: an add sent in between shows once, either way.
  const waiting = await queued(storage, code);
  const got = await fromDevice(storage, code, list, async (timeout) => {
    // ?ids=text: every row, by its text ID (builds from before get numbered rows only).
    const body = await read(code, `/${list}?ids=text`, timeout);
    if (!body) return 'denied';
    if (!body.every(isRow)) throw new Error('The server returned an invalid list.');
    return body.map((r) => ({ id: r.id, name: r.name, out: r.out, low: r.low, status: field(r, 'status'), toConfirm: field(r, 'toConfirm'), matched: field(r, 'matched'), connected: field(r, 'connected') }));
  });
  if (got === 'denied') return { code, denied: true, items: [], offline: false };
  const rows = got.value.map((r) => {
    const [toConfirm, matched] = [field(r, 'toConfirm'), field(r, 'matched')];
    return { ...r, status: String(field(r, 'status') ?? ''), toConfirm: typeof toConfirm === 'number' ? toConfirm : 0, matched: typeof matched === 'number' ? matched : 0, connected: field(r, 'connected') === true };
  });
  const items = withAdds(rows, waiting, list, (id, name) => ({ id, name, out: 0, low: 0, status: list === 'stores' ? 'unsynced' : '', toConfirm: 0, matched: 0, connected: false }));
  return { code, denied: false, items: list === 'stores' ? await withWaitingTotals(storage, waiting, items) : items, offline: got.offline };
}

const localDay = (key: string, after = 0) => {
  const [y, m, d] = (/^(\d{4})-(\d{2})-(\d{2})$/.exec(key) ?? []).slice(1).map(Number);
  if (y === undefined || m === undefined || d === undefined) return undefined;
  const day = new Date(y, m - 1, d);
  return day.getFullYear() === y && day.getMonth() === m - 1 && day.getDate() === d ? new Date(y, m - 1, d + after).getTime() : undefined;
};

const salesDays = (range: string, today: string, from: string, to: string): [string, string] => {
  const [y, m, d] = today.split('-').map(Number);
  if (y === undefined || m === undefined || d === undefined) return [from, to];
  const key = (year: number, month: number, day: number) => dayKey(new Date(year, month - 1, day).getTime());
  if (range === 'month') return [key(y, m, 1), today];
  if (range === 'last-month') return [key(y, m - 1, 1), key(y, m, 0)];
  if (range === '30') return [key(y, m, d - 29), today];
  return [from, to];
};

const dayKey = (at: number) => {
  const d = new Date(at);
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

type List = 'products' | 'stores';
const isList = (list: string): list is List => list === 'products' || list === 'stores';

// Local-first: the device's database is what every screen shows. It holds the last lists the server sent
// and the changes it hasn't taken yet (the outbox); the server only ever updates that copy.
// +/−, typed counts (sent as the difference from the count shown, like +/−) and adds queue;
// deletes still need the server (they ask first, and are rare).
// Changes go out as they're made, at launch, when the connection comes back, on the 10 s poll, and in a
// background wake (registerSync) while any wait.
type Storage = Parameters<Sources['loadStock']>[2];
// One waiting change, its fields as POST /changes takes them. A store or product's ID is the UUID of the
// change that added it, on the device and the server alike, so nothing waiting needs rewriting once the
// server takes the add. A new kind is one more member here and one more case in the server's applyChange.
type Queued = { id: string } & ({ kind: 'adjust'; storeId: string; productId: string; delta: number } | { kind: 'add'; list: List; name: string });
const errCode = (e: unknown) => field(e, 'code');
// Off the network (no connection, or it timed out), as opposed to an answer the server gave.
const unreachable = (e: unknown) => ['Network', 'Timeout'].some((kind) => field(e, 'kind') === kind);

// Work that runs one at a time, in the order it was asked for.
const inTurn = () => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };
};
// Sends, so two never take the same change and the oldest always goes first.
const serial = inTurn();
// The database, one connection at a time (the web allows one); never held across a network call.
const local = inTurn();

// Opened per use, as Exact's fieldnotes does: an open database locks its file (another tab on the web).
// Undefined where this host has no app storage (a test drive without a store): then nothing queues.
const outbox = <T>(storage: Storage, work: (db: Awaited<ReturnType<Storage['sqlite']['open']>>) => Promise<T>) => local(async () => {
  let db;
  try {
    db = await storage.sqlite.open(OUTBOX);
  } catch (e) {
    if (errCode(e) === 'agent' || errCode(e) === 'unsupported') return undefined;
    throw e;
  }
  try {
    await db.transaction([
      // The outbox: every change the server hasn't taken yet, in order. `kind` says what it is and
      // `payload` holds its fields as JSON, so a new kind of change needs no new table.
      { sql: 'CREATE TABLE IF NOT EXISTS pending (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, code TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL)' },
      // The last lists the server sent (stores, products, each store's stock), to show while it can't be reached.
      { sql: 'CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, value TEXT NOT NULL)' },
    ]);
    // A device that queued taps before `pending` existed keeps them, in order, as adjust changes.
    if ((await db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outbox'")).rows.length) {
      const old = (await db.query('SELECT id, code, store, product, delta FROM outbox ORDER BY seq')).rows;
      await db.transaction([
        ...old.map(([id, code, store, product, delta]) => ({
          sql: "INSERT OR IGNORE INTO pending (id, code, kind, payload) VALUES (?, ?, 'adjust', ?)",
          params: [id, code, JSON.stringify({ storeId: String(store), productId: String(product), delta: Number(delta) })],
        })),
        { sql: 'DROP TABLE outbox' },
      ]);
    }
    return await work(db);
  } finally {
    await db.close();
  }
});
const signedOut = new Set<string>();
let latest = '';
const remember = (storage: Storage, code: string, key: string, value: unknown) =>
  outbox(storage, async (db) => {
    if (!signedOut.has(code)) await db.execute('INSERT INTO seen VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', [key, JSON.stringify(value)]);
  });
const recall = async <T>(storage: Storage, key: string): Promise<T | undefined> => {
  const rows = (await outbox(storage, (db) => db.query('SELECT value FROM seen WHERE key = ?', [key])))?.rows ?? [];
  return rows.length ? JSON.parse(String(rows[0][0])) : undefined;
};

// Brings the device's copy of one list up to date, then answers with it. With a copy already kept, a weak
// signal gives up after 3 s and the copy shows, marked offline, instead of the screen waiting 10 s.
// With nothing kept yet (first launch), the server must answer.
async function fromDevice<T>(storage: Storage, code: string, key: string, fetchFresh: (timeout: number) => Promise<T | 'denied'>) {
  const kept = await recall<T>(storage, key);
  try {
    const fresh = await fetchFresh(kept === undefined ? 10000 : 3000);
    if (fresh === 'denied') {
      signedOut.add(code);
      if (latest === '' || latest === code) await outbox(storage, (db) => db.execute("DELETE FROM seen WHERE key != 'dropped'"));
      return 'denied' as const;
    }
    await remember(storage, code, key, fresh);
    return { value: fresh, offline: false };
  } catch (e) {
    if (!unreachable(e) || kept === undefined) throw e;
    return { value: kept, offline: true };
  }
}

type Lines = Result<'loadStock'>['lines'];
type Item = Result<'loadStores'>['items'][number];
// Products at a store with this many or fewer count as low; app.contract's `isLow` and the API match.
const LOW = 3;
const byName = <T extends { name: string }>(xs: T[]) => xs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
// A list with this device's waiting adds to it, in the server's order (by name).
const withAdds = <T extends { id: string; name: string }>(xs: T[], waiting: Queued[], list: List, make: (id: string, name: string) => T) => {
  const adds = waiting.flatMap((q) => (q.kind === 'add' && q.list === list && !xs.some((x) => x.id === q.id) ? [make(q.id, q.name)] : []));
  return adds.length ? byName([...xs, ...adds]) : xs;
};
// A store's lines with this device's waiting changes on top: its new products (at 0) and its taps and typed counts.
const withPending = (lines: Lines, waiting: Queued[], store: string) =>
  withAdds(lines, waiting, 'products', (id, name) => ({ id, name, count: 0 })).map((l) => ({
    ...l,
    count: waiting.reduce(
      (n, q) =>
        q.kind === 'add' || q.storeId !== store || q.productId !== l.id ? n : Math.min(1_000_000, Math.max(0, n + q.delta)),
      l.count,
    ),
  }));

// A store's out and low totals with this device's waiting changes counted, from its kept stock list.
const withWaitingTotals = (storage: Storage, waiting: Queued[], items: Result<'loadStores'>['items']) =>
  Promise.all(
    items.map(async (s) => {
      const mine = waiting.some((q) => (q.kind === 'add' ? q.list === 'products' : q.storeId === s.id));
      const kept = mine ? await recall<Lines>(storage, `stock:${s.id}`) : undefined;
      if (!kept) return s;
      const counts = withPending(kept, waiting, s.id).map((l) => l.count);
      return { ...s, out: counts.filter((n) => n === 0).length, low: counts.filter((n) => n > 0 && n <= LOW).length };
    }),
  );

// Changes whose write hasn't answered yet: the overlay already shows taps and typed counts, so loadStock leaves those out.
const sending = new Set<string>();

const queued = async (storage: Storage, team: string): Promise<Queued[]> =>
  ((await outbox(storage, (db) => db.query('SELECT id, kind, payload FROM pending WHERE code = ? ORDER BY seq', [team])))?.rows ?? []).map(
    ([id, kind, payload]): Queued => ({ ...JSON.parse(String(payload)), id: String(id), kind }),
  );
const enqueue = (storage: Storage, team: string, { id, kind, ...payload }: Queued) =>
  outbox(storage, async (db) => {
    if (signedOut.has(team)) return false;
    await db.execute('INSERT INTO pending (id, code, kind, payload) VALUES (?, ?, ?, ?)', [id, team, kind, JSON.stringify(payload)]);
    return true;
  });
type Outcome = { id: string; ok: boolean; error?: string; retry?: boolean };
// Sends waiting changes, oldest first, up to 100 a request; each carries its ID, so a resend after a lost
// reply counts once. A change the server refuses (its store or product was removed, or a name another
// device already added) is dropped and its reason returned. It stops, keeping the rest, when the network or the server fails, or at a change
// the server can't take yet (`retry`, such as a kind it doesn't know); then a background sync is asked
// for, so they go out even if the app isn't opened again.
async function flush(storage: Storage, team: string): Promise<string> {
  let refused = '';
  for (;;) {
    const batch = (await queued(storage, team)).slice(0, 100);
    if (!batch.length) return refused;
    const res = await request(team, '/changes', { method: 'POST', body: JSON.stringify({ changes: batch }) }).catch((e) => {
      if (unreachable(e)) return undefined;
      throw e;
    });
    if (!res?.ok) return retryLater(refused);
    const body: { results?: Outcome[] } = await res.json().catch(() => ({}));
    const outcomes = (body.results ?? []).filter((o) => batch.some((q) => q.id === o.id));
    const done = outcomes.filter((o) => !o.retry);
    // The first refusal explains the ones after it (taps on a refused add), so it's the one shown.
    for (const o of done) if (!o.ok) refused ||= o.error ?? 'The server refused a change.';
    if (done.length) await outbox(storage, (db) => db.transaction(done.map((o) => ({ sql: 'DELETE FROM pending WHERE id = ?', params: [o.id] }))));
    if (done.length < batch.length) return retryLater(refused);
  }
}
// Where a host has no background sync, the reconnect, launch and poll paths still send them.
const retryLater = async (refused: string) => {
  await Promise.resolve()
    .then(() => registerSync({ tag: 'outbox' }))
    .catch(() => {});
  return refused;
};

// Saved on the device first, then sent; a change with no connection is kept and sent later.
// `online`: where this host keeps nothing on the device (a test drive without a store), sent as before.
async function save(storage: Storage, code: string, change: Queued, online: () => Promise<{ ok: boolean; error: string }>) {
  sending.add(change.id);
  try {
    const kept = await enqueue(storage, code, change);
    if (kept === undefined) return await online();
    if (!kept) return { ok: false, error: 'You signed out before this was saved.' };
    // Kept either way: a send that fails here goes out with the next one.
    const refused = await serial(() => flush(storage, code)).catch(() => '');
    return { ok: refused === '', error: refused };
  } finally {
    sending.delete(change.id);
  }
}
const post = (code: string, path: string, body: unknown) => write(code, path, { method: 'POST', body: JSON.stringify(body) });

// Better Auth's answers say what went wrong with a `code`; these are the ones a person can act on.
const AUTH_ERRORS: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: 'Wrong email or password.',
  INVALID_OTP: 'That code didn’t work. Check it, or ask for a new one.',
  OTP_EXPIRED: 'That code expired. Ask for a new one.',
  TOO_MANY_ATTEMPTS: 'Too many tries. Ask for a new code.',
  PASSWORD_TOO_SHORT: 'Use at least 10 characters.',
  PASSWORD_TOO_LONG: 'Use at most 128 characters.',
  INVALID_PASSWORD: 'Wrong password. Your account wasn’t deleted.',
};
async function authPost(path: string, body: unknown, code = ''): Promise<{ ok: boolean; error: string; token?: unknown }> {
  try {
    const res = await request(code, path, { method: 'POST', body: JSON.stringify(body) });
    const got: { token?: unknown; code?: unknown; error?: unknown } = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, error: '', token: got.token };
    const error = res.status === 429 ? 'Too many tries. Wait a minute and try again.' : AUTH_ERRORS[String(got.code)] ?? (typeof got.error === 'string' ? got.error : 'The server had a problem. Try again.');
    return { ok: false, error };
  } catch (e) {
    if (errCode(e) === 'bake') throw e;
    return { ok: false, error: 'Can’t reach the server. Check your connection and try again.' };
  }
}
// Signs in with a password. Changes this device queued under the old team code (or an ended session)
// move to the new session before it is used, so no waiting tap is lost.
async function session(storage: Storage, email: string, password: string, old: string) {
  const reply = await authPost('/auth/sign-in/email', { email, password });
  if (!reply.ok || typeof reply.token !== 'string') return { ok: false, error: reply.error || 'The server had a problem. Try again.', token: '' };
  const token = reply.token;
  latest = token;
  if (old !== '') await outbox(storage, (db) => db.execute('UPDATE pending SET code = ? WHERE code = ?', [token, old]));
  return { ok: true, error: '', token };
}

const sources: Sources = {
  whichHost: async () => ({ web: exactHost() === 'web' }),
  // A code to set a first password or reset a forgotten one. Better Auth emails one only to an address a
  // business added, but answers the same either way, so nobody can learn who has an account.
  sendCode: async ([email]) => {
    const { ok, error } = await authPost('/auth/email-otp/send-verification-otp', { email, type: 'forget-password' });
    return { ok, error };
  },
  signIn: ([email, password, old], _kept, storage) => session(storage, email, password, old),
  // Sets the password with the emailed code, then signs in with it.
  setPassword: async ([email, otp, password, old], _kept, storage) => {
    const reply = await authPost('/auth/email-otp/reset-password', { email, otp, password });
    return reply.ok ? session(storage, email, password, old) : { ...reply, token: '' };
  },
  startSignup: async ([email, business, invite]) => {
    const { ok, error } = await authPost('/signup/code', { email, business, invite });
    return { ok, error };
  },
  finishSignup: async ([email, otp, password, business, invite, old], _kept, storage) => {
    const reply = await authPost('/signup', { email, otp, password, business, invite });
    return reply.ok ? session(storage, email, password, old) : { ...reply, token: '' };
  },
  loadInvite: async ([invite]) => {
    if (invite === '') return { business: '', error: '' };
    const res = await request('', `/invites/${encodeURIComponent(invite)}`);
    const body: unknown = await res.json().catch(() => ({}));
    if (res.ok) return { business: String(field(body, 'business') ?? ''), error: '' };
    if (res.status === 404) return { business: '', error: String(field(body, 'error') ?? '') };
    throw new Error(`The server answered ${res.status}.`);
  },
  loadRole: async ([code]) => {
    if (code === '') return { admin: false };
    const res = await request(code, '/me');
    if (res.status === 401) return { admin: false };
    if (!res.ok) throw new Error(`The server answered ${res.status}.`);
    const body: unknown = await res.json();
    return { admin: field(body, 'admin') === true };
  },
  loadOrgs: async ([code, admin]) => {
    if (code === '' || !admin) return { orgs: [] };
    const res = await request(code, '/orgs');
    if (!res.ok) throw new Error(`The server answered ${res.status}.`);
    const body: unknown = await res.json();
    const list = (v: unknown) => (Array.isArray(v) ? v : []);
    const text = (v: unknown, key: string) => String(field(v, key) ?? '');
    const stores = list(field(body, 'stores')).map((st) => ({ id: text(st, 'id'), name: text(st, 'name') }));
    return {
      orgs: list(field(body, 'orgs')).map((o) => {
        const linked = new Set(list(field(o, 'stores')).map(String));
        return {
          id: text(o, 'id'),
          name: text(o, 'name'),
          people: list(field(o, 'people')).map((p) => ({ id: text(p, 'id'), email: text(p, 'email'), role: text(p, 'role') })),
          stores: stores.map((st) => ({ ...st, linked: linked.has(st.id) })),
        };
      }),
    };
  },
  loadRequests: async ([code]) => {
    if (code === '') return [];
    const text = (v: unknown, key: string) => String(field(v, key) ?? '');
    return ((await read(code, '/requests')) ?? []).map((r) => ({
      id: text(r, 'id'),
      store: text(r, 'store'),
      ownerName: text(r, 'ownerName'),
      ownerEmail: text(r, 'ownerEmail'),
      ownerPhone: text(r, 'ownerPhone'),
      register: text(r, 'register'),
      status: text(r, 'status'),
      reason: text(r, 'reason'),
      storeId: text(r, 'storeId'),
      at: Number(field(r, 'at') ?? 0),
    }));
  },
  loadQueue: async ([code]) => {
    if (code === '') return [];
    const text = (v: unknown, key: string) => String(field(v, key) ?? '');
    const absolute = (v: unknown) => (typeof v === 'string' && v ? `${API}${v}` : '');
    return ((await read(code, '/queue')) ?? []).map((r) => ({
      id: text(r, 'id'),
      orgName: text(r, 'orgName'),
      store: text(r, 'store'),
      ownerName: text(r, 'ownerName'),
      ownerEmail: text(r, 'ownerEmail'),
      ownerPhone: text(r, 'ownerPhone'),
      register: text(r, 'register'),
      status: text(r, 'status'),
      reason: text(r, 'reason'),
      at: Number(field(r, 'at') ?? 0),
      square: absolute(field(field(r, 'links'), 'square')),
      clover: absolute(field(field(r, 'links'), 'clover')),
    }));
  },
  suggestRequestNames: async ([code, query]) => {
    if (code === '' || query.length < 2) return { query, names: [] };
    const body = (await read(code, `/request-names?q=${encodeURIComponent(query)}`)) ?? [];
    return { query, names: body.map((h) => ({ name: String(field(h, 'name') ?? ''), connected: field(h, 'connected') === true })) };
  },
  loadMatches: async ([code, store]) => {
    const none = { store, state: '', items: [], asked: { name: '', status: '' }, counts: [] };
    if (code === '' || store === '') return none;
    const res = await request(code, `/stores/${encodeURIComponent(store)}/matches`);
    if (res.status === 401 || res.status === 409) return none;
    if (!res.ok) throw new Error(`The server answered ${res.status}.`);
    const body: unknown = await res.json();
    const text = (v: unknown, key: string) => String(field(v, key) ?? '');
    const items = field(body, 'items');
    const asked = field(body, 'asked');
    const counts = field(body, 'counts');
    return {
      store,
      state: text(body, 'state'),
      items: (Array.isArray(items) ? items : []).map((i) => ({
        id: text(i, 'id'),
        name: text(i, 'name'),
        confirmed: field(i, 'confirmed') === true,
        productId: text(i, 'productId'),
        count: Number(field(i, 'count') ?? 0),
      })),
      asked: { name: text(asked, 'name'), status: text(asked, 'status') },
      counts: (Array.isArray(counts) ? counts : []).map((c) => ({ key: text(c, 'productId'), value: text(c, 'count') })),
    };
  },
  loadSales: async ([code, range, today, pickedFrom, pickedTo, store]) => {
    const [from, to] = salesDays(range, today, pickedFrom, pickedTo);
    const none = { code, from, to, days: [], shown: 0, count: 0, refunds: 0, units: 0, cents: 0, products: [], stores: [] };
    const [start, end] = [localDay(from), localDay(to, 1)];
    if (code === '' || start === undefined || end === undefined || start >= end) return none;
    const res = await request(code, `/sales?from=${start}&to=${end}${store ? `&store=${encodeURIComponent(store)}` : ''}`);
    if (res.status === 401) return none;
    if (!res.ok) throw new Error(`The server answered ${res.status}.`);
    const body: unknown = await res.json();
    const list = (v: unknown) => (Array.isArray(v) ? v : []);
    const text = (v: unknown, key: string) => String(field(v, key) ?? '');
    const num = (v: unknown, key: string) => Number(field(v, key) ?? 0);
    const rollup = (r: unknown) => ({ id: text(r, 'id'), name: text(r, 'name'), units: num(r, 'units'), cents: num(r, 'cents') });
    const days: { day: string; sales: { id: string; store: string; product: string; units: number; cents: number }[] }[] = [];
    for (const s of list(field(body, 'sales'))) {
      const day = dayKey(num(s, 'at'));
      const sale = { id: text(s, 'id'), store: text(s, 'store'), product: text(s, 'product'), units: num(s, 'units'), cents: num(s, 'cents') };
      const last = days.at(-1);
      if (last?.day === day) last.sales.push(sale);
      else days.push({ day, sales: [sale] });
    }
    return {
      code,
      from,
      to,
      days,
      shown: list(field(body, 'sales')).length,
      count: num(body, 'count'),
      refunds: num(body, 'refunds'),
      units: num(body, 'units'),
      cents: num(body, 'cents'),
      products: list(field(body, 'products')).map(rollup),
      stores: list(field(body, 'stores')).map(rollup),
    };
  },
  loadNames: async ([code]) => {
    if (code === '') return [];
    const text = (v: unknown, key: string) => String(field(v, key) ?? '');
    return ((await read(code, '/names')) ?? []).map((n) => ({ id: text(n, 'id'), kind: text(n, 'kind'), business: text(n, 'business'), store: text(n, 'store'), name: text(n, 'name') }));
  },
  confirmMatches: ([code, store, items, products, counts]) =>
    post(code, `/stores/${encodeURIComponent(store)}/matches`, {
      items: items.map((itemId, n) => ({ itemId, productId: products[n] ?? '', count: counts[n] ? Number(counts[n]) : null })),
    }),
  askName: ([code, store, name]) => post(code, `/stores/${encodeURIComponent(store)}/name`, { name }),
  answerName: ([code, id, approve]) => post(code, `/names/${encodeURIComponent(id)}`, { approve }),
  sendRequest: ([code, store, ownerName, ownerEmail, ownerPhone, register]) => post(code, '/requests', { store, ownerName, ownerEmail, ownerPhone, register }),
  answerRequest: ([code, id, status, reason]) => post(code, `/queue/${encodeURIComponent(id)}`, { status, reason }),
  copyText: async ([text]) => {
    try {
      await writeText(text);
      return { ok: true, error: '' };
    } catch {
      return { ok: false, error: 'Couldn’t copy the link. Select it and copy it instead.' };
    }
  },
  createOrg: ([code, name]) => post(code, '/orgs', { name }),
  makeInvite: async ([code, org]) => {
    try {
      const res = await request(code, `/orgs/${encodeURIComponent(org)}/invite`, { method: 'POST', body: '{}' });
      const body: unknown = await res.json().catch(() => ({}));
      const id = field(body, 'id');
      if (res.ok && typeof id === 'string') return { org, link: `${SITE}/join/${id}`, error: '' };
      const error = field(body, 'error');
      return { org, link: '', error: typeof error === 'string' ? error : 'The server had a problem. Try again.' };
    } catch (e) {
      if (errCode(e) === 'bake') throw e;
      return { org, link: '', error: 'Can’t reach the server. Check your connection and try again.' };
    }
  },
  addMember: ([code, org, email, role]) => post(code, `/orgs/${encodeURIComponent(org)}/people`, { email, role }),
  removeMember: ([code, org, id]) => write(code, `/orgs/${encodeURIComponent(org)}/people/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  linkStore: ([code, org, store, on]) =>
    on ? post(code, `/orgs/${encodeURIComponent(org)}/stores`, { storeId: store }) : write(code, `/orgs/${encodeURIComponent(org)}/stores/${encodeURIComponent(store)}`, { method: 'DELETE' }),
  loadStores: ([code], _kept, storage) => names(code, 'stores', storage),
  loadProducts: ([code], _kept, storage) => names(code, 'products', storage),
  // The device's copy of this store's counts, with its waiting changes on top: sent first, so a reply
  // that brings the server's counts already includes them.
  loadStock: ([code, store], _kept, storage) =>
    serial(async (): Promise<Result<'loadStock'>> => {
      if (code === '' || store === '') return { store, lines: [], waiting: 0, offline: false, dropped: '' };
      // A change the server refused, while sending here or in the background, is dropped; this answer says why, once.
      const dropped = (await flush(storage, code)) || ((await recall<string>(storage, 'dropped')) ?? '');
      if (dropped) await outbox(storage, (db) => db.execute("DELETE FROM seen WHERE key = 'dropped'"));
      const got = await fromDevice(storage, code, `stock:${store}`, async (timeout) => {
        const body = (await read(code, `/stores/${encodeURIComponent(store)}/stock?ids=text`, timeout)) ?? [];
        if (!body.every(isLine)) throw new Error('The server returned an invalid stock list.');
        return body.map((l) => ({ id: l.id, name: l.name, count: l.count }));
      });
      const waiting = await queued(storage, code);
      const lines = withPending(got === 'denied' ? [] : got.value, waiting.filter((q) => q.kind === 'add' || !sending.has(q.id)), store);
      return { store, lines, waiting: waiting.length, offline: got !== 'denied' && got.offline, dropped };
    }),
  // Sends what's waiting, when the connection comes back and in a background wake.
  sendWaiting: async ([code], _kept, storage) => {
    const refused = code === '' ? '' : await serial(() => flush(storage, code)).catch(() => '');
    if (refused) await remember(storage, code, 'dropped', refused);
    return { ok: true, error: '' };
  },
  // A +/−, or a typed count as its difference from the count shown (app.contract's saveCount), so taps
  // and counts from several phones add up instead of overwriting each other.
  adjustStock: ([code, storeId, productId, delta], _kept, storage) =>
    save(storage, code, { id: crypto.randomUUID(), kind: 'adjust', storeId, productId, delta }, () => post(code, '/adjust', { storeId, productId, delta })),
  // The new store or product's ID is a UUID made here, which the server keeps.
  addName: async ([code, list, name], _kept, storage) => {
    if (!isList(list)) return { ok: false, error: 'Invalid list.' };
    const id = crypto.randomUUID();
    // A new store's stock, until the server sends it: every product, at 0.
    if (list === 'stores') await remember(storage, code, `stock:${id}`, ((await recall<Item[]>(storage, 'products')) ?? []).map((p) => ({ id: p.id, name: p.name, count: 0 })));
    return save(storage, code, { id, kind: 'add', list, name }, () => post(code, `/${list}`, { name }));
  },
  // Sent after what's waiting, so a store or product added here is on the server before it's deleted.
  removeName: async ([code, list, id], _kept, storage) => {
    if (!isList(list)) return { ok: false, error: 'Invalid list.' };
    await serial(() => flush(storage, code)).catch(() => '');
    return write(code, `/${list}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  // Sign-out: the session ends on the server (best effort: offline, it still ends here), and this device
  // keeps nothing of the business's, neither its lists nor its waiting changes.
  clearDevice: async ([code], _kept, storage) => {
    signedOut.add(code);
    await post(code, '/auth/sign-out', {});
    await outbox(storage, (db) => db.transaction([{ sql: 'DELETE FROM pending' }, { sql: 'DELETE FROM seen' }]));
    return { ok: true, error: '' };
  },
  // Waiting changes go out first: they're the business's, and signing out after the delete clears them.
  deleteAccount: async ([code, password], _kept, storage) => {
    await serial(() => flush(storage, code)).catch(() => '');
    const { ok, error } = await authPost('/auth/delete-user', { password }, code);
    return { ok, error };
  },
};
export const answer: Answer = (source, args, store, storage, native) => sources[source](args, store, storage, native);

// +/− and typed counts show at once; the server's answer replaces them once it has them.
type StockAnswer = Result<'loadStock'>;
export const overlay: Overlay = (source, args, answer, writes) => {
  if (source !== 'loadStock') return undefined;
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Overlay is generic in its source, which a check of `source` can't narrow.
  const [, store] = args as [string, string];
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the same: loadStock's answer.
  const shown = answer as StockAnswer;
  let lines = shown.lines;
  for (const w of writes) {
    if (w.answered || w.source !== 'adjustStock') continue;
    const [, wStore, product, n] = w.args;
    if (wStore !== store) continue;
    lines = lines.map((l) => (l.id !== product ? l : { ...l, count: Math.min(1_000_000, Math.max(0, l.count + n)) }));
  }
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the same: Result<S> for S = 'loadStock'.
  return { ...shown, lines } as never;
};
