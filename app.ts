import type { Answer, Overlay, Result, Sources } from './app.contract.d.ts';
import { registerSync } from '@exact/background';
import type { Change, Query } from 'exact-sync';
import { createSync, type Result as Sent, type Waiting } from 'exact-sync/client';
import { moveOldOutbox } from './src/oldOutbox.ts';
import { add, adjust, INVALID, kinds, products, stock, stores, TEAM, type Item, type Line } from './src/sync.ts';

// The server's address, fixed at build: API_BASE_URL for a deploy (Expo Hosting's /api, see
// scripts/build-web.sh), else the local server.ts, which listens on it.
export const API = import.meta.env.API_BASE_URL ?? 'http://127.0.0.1:8787';
const SYNC = 'app:/data/sync.db';
export const grants = `net.fetch ${API}\nsqlite.open ${SYNC}\nsqlite.open app:/data/outbox.db\ndevice.background-sync`;

const field = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? Reflect.get(v, key) : undefined);

// The session token (or, on a phone signed in before email sign-in, the old team code) travels as a bearer token.
const request = (code: string, path: string, init: RequestInit = {}, timeout = 10000) =>
  fetch(`${API}${path}`, { ...init, exactTimeout: timeout, headers: { ...(code && { authorization: `Bearer ${code}` }), 'content-type': 'application/json' } });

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

type List = 'products' | 'stores';
const isList = (list: unknown): list is List => list === 'products' || list === 'stores';

type Storage = Parameters<Sources['loadStock']>[2];
const errCode = (e: unknown) => field(e, 'code');
// Off the network (no connection, or it timed out), as opposed to an answer the server gave.
const unreachable = (e: unknown) => ['Network', 'Timeout'].some((kind) => field(e, 'kind') === kind);
const noStorage = (e: unknown) => errCode(e) === 'agent' || errCode(e) === 'unsupported';

const userOf = (email: string) => email || TEAM;
const ADD = `${add.kind}@${add.version}`;

function open(storage: Storage, code: string, email: string) {
  const net = { timeout: 10000, offline: false, denied: false };
  const sync = createSync({
    storage,
    db: SYNC,
    url: API,
    kinds,
    session: () => (code ? { user: userOf(email), headers: { authorization: `Bearer ${code}` } } : null),
    fetch: async (url, init) => {
      try {
        const res = await fetch(url, { ...init, exactTimeout: init?.method ? 10000 : net.timeout });
        if (res.status === 401) net.denied = true;
        return res;
      } catch (e) {
        if (!init?.method && unreachable(e)) net.offline = true;
        throw e;
      }
    },
  });
  return { sync, net };
}
type Sync = ReturnType<typeof open>['sync'];

let moved: Promise<void> | undefined;
const ready = (storage: Storage, code: string, email: string) =>
  code === ''
    ? Promise.resolve()
    : (moved ??= moveOldOutbox(storage, open(storage, code, email).sync, code).catch((e) => {
        moved = undefined;
        throw e;
      }));

const send = async (sync: Sync, now = false): Promise<Sent[]> => {
  const sent = await sync.flush({ now });
  if ((await sync.waiting()).count) await Promise.resolve().then(() => registerSync({ tag: 'outbox' })).catch(() => {});
  return sent;
};
const refusal = (sent: Sent[], except = '') => sent.flatMap((r) => (r.ok || r.id === except ? [] : [r.error]))[0] ?? '';
const sendQuietly = (sync: Sync, now = false) =>
  send(sync, now).catch((e): Sent[] => {
    if (errCode(e) === 'bake') throw e;
    return [];
  });
const keepRefusal = async (sync: Sync, reason: string) => {
  if (reason) await sync.remember('dropped', reason);
};
async function direct<P, R>(query: Query<P, R>, params: P, code: string): Promise<R | 'denied'> {
  try {
    return await query.fetch(params, { url: API, headers: { authorization: `Bearer ${code}` }, fetch: (url, init) => fetch(url, { ...init, exactTimeout: 10000 }) });
  } catch (e) {
    if (field(e, 'status') === 401) return 'denied';
    throw e;
  }
}
const stored = <T>(work: Promise<T>, otherwise: () => Promise<T>) =>
  work.catch((e) => {
    if (!noStorage(e)) throw e;
    return otherwise();
  });
const takeRefusal = async (sync: Sync) => {
  const kept = await sync.view('dropped');
  if (typeof kept !== 'string' || !kept) return '';
  await sync.remember('dropped', '');
  return kept;
};

// Products at a store with this many or fewer count as low; app.contract's `isLow` and the API match.
const LOW = 3;
const byName = <T extends { name: string }>(xs: T[]) => xs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
const mine = async (sync: Sync, email: string) => (await sync.pending()).filter((w) => w.userId === userOf(email));
const addedProducts = (line: Waiting[]): Line[] =>
  line.flatMap((w) => {
    const [list, id, name] = ['list', 'id', 'name'].map((k) => field(w.payload, k));
    return w.kind === ADD && list === 'products' && typeof id === 'string' && typeof name === 'string' ? [{ id, name: name.trim(), count: 0 }] : [];
  });
const withAdded = (lines: Line[], added: Line[]) =>
  byName([
    ...lines.flatMap((l) => (l.name ? [l] : added.filter((a) => a.id === l.id).map((a) => ({ ...l, name: a.name })))),
    ...added.filter((a) => !lines.some((l) => l.id === a.id)),
  ]);
const touches = (w: Waiting, store: string) => (w.kind === ADD ? field(w.payload, 'list') === 'products' : field(w.payload, 'storeId') === store);
const withWaitingTotals = async (sync: Sync, line: Waiting[], items: Item[]) =>
  Promise.all(
    items.map(async (s) => {
      const kept = line.some((w) => touches(w, s.id)) ? await sync.view(stock, { storeId: s.id }) : undefined;
      if (!kept) return s;
      const counts = withAdded(kept, addedProducts(line)).map((l) => l.count);
      return { ...s, out: counts.filter((n) => n === 0).length, low: counts.filter((n) => n > 0 && n <= LOW).length };
    }),
  );

// With a list already kept, a weak signal gives up after 3 s and the kept list shows, marked offline,
// instead of the screen waiting 10 s. With nothing kept yet (first launch), the server must answer.
async function names(code: string, email: string, list: List, storage: Storage): Promise<Result<'loadStores'>> {
  if (code === '') return { code, denied: false, items: [], offline: false };
  return stored(namesKept(code, email, list, storage), async () => {
    const items = await direct(list === 'stores' ? stores : products, {}, code);
    return items === 'denied' ? { code, denied: true, items: [], offline: false } : { code, denied: false, items, offline: false };
  });
}
async function namesKept(code: string, email: string, list: List, storage: Storage): Promise<Result<'loadStores'>> {
  await ready(storage, code, email);
  const { sync, net } = open(storage, code, email);
  const query = list === 'stores' ? stores : products;
  net.timeout = (await sync.view(query, {})) === undefined ? 10000 : 3000;
  const items = await sync.load(query, {}).catch((e): Item[] => {
    if (net.denied) return [];
    throw e;
  });
  if (net.denied) return { code, denied: true, items: [], offline: false };
  return { code, denied: false, items: list === 'stores' ? await withWaitingTotals(sync, await mine(sync, email), items) : items, offline: net.offline };
}

// +/− and typed counts whose write hasn't answered yet: app.contract shows them through `overlay`, so a
// stock answer waits for them, or it would count them twice.
const writing = new Set<Promise<unknown>>();
const tracked = <T>(work: Promise<T>) => {
  writing.add(work);
  work.finally(() => writing.delete(work)).catch(() => {});
  return work;
};

// Saved on the device first, then sent; a change with no connection is kept and sent later. A refusal of
// this change is its reply; a refusal of another one sent with it shows once, through the stock list.
async function save(storage: Storage, code: string, email: string, change: Change, online: () => Promise<{ ok: boolean; error: string }>, id?: string) {
  await ready(storage, code, email);
  const { sync } = open(storage, code, email);
  let saved: string;
  try {
    saved = await sync.enqueue(change, id ? { id } : {});
  } catch (e) {
    if (errCode(e) === 'bake') throw e;
    if (noStorage(e)) return online();
    return { ok: false, error: code === '' ? 'Sign in to save changes.' : INVALID };
  }
  const sent = await sendQuietly(sync);
  await keepRefusal(sync, refusal(sent, saved));
  const own = sent.find((r) => r.id === saved);
  return own && !own.ok ? { ok: false, error: own.error } : { ok: true, error: '' };
}
const post = (code: string, path: string, body: unknown) => write(code, path, { method: 'POST', body: JSON.stringify(body) });

async function stockKept(code: string, email: string, store: string, storage: Storage): Promise<Result<'loadStock'>> {
  await ready(storage, code, email);
  const { sync, net } = open(storage, code, email);
  // A change the server refused, while sending here or in the background, is dropped; this answer says why, once.
  const dropped = refusal(await send(sync)) || (await takeRefusal(sync));
  net.timeout = (await sync.view(stock, { storeId: store })) === undefined ? 10000 : 3000;
  await sync.load(stock, { storeId: store }).catch((e) => {
    if (!net.denied) throw e;
  });
  await Promise.allSettled([...writing]);
  const line = await mine(sync, email);
  const lines = net.denied ? [] : withAdded((await sync.view(stock, { storeId: store })) ?? [], addedProducts(line));
  return { store, lines, waiting: line.length, offline: net.offline, dropped };
}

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
    const got: { token?: unknown; code?: unknown } = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, error: '', token: got.token };
    const error = res.status === 429 ? 'Too many tries. Wait a minute and try again.' : AUTH_ERRORS[String(got.code)] ?? 'The server had a problem. Try again.';
    return { ok: false, error };
  } catch (e) {
    if (errCode(e) === 'bake') throw e;
    return { ok: false, error: 'Can’t reach the server. Check your connection and try again.' };
  }
}
// Signs in with a password. Waiting changes are each person's own, so the ones this device made under
// the old team code go out under it first: after this sign-in nobody here signs in with it again.
async function session(storage: Storage, email: string, password: string, old: string, oldEmail: string) {
  if (old !== '' && userOf(oldEmail) !== email) {
    await ready(storage, old, oldEmail);
    const { sync } = open(storage, old, oldEmail);
    await keepRefusal(sync, refusal(await sendQuietly(sync, true)));
  }
  const reply = await authPost('/auth/sign-in/email', { email, password });
  if (!reply.ok || typeof reply.token !== 'string') return { ok: false, error: reply.error || 'The server had a problem. Try again.', token: '' };
  return { ok: true, error: '', token: reply.token };
}

const sources: Sources = {
  whichHost: async () => ({ web: exactHost() === 'web' }),
  // A code to set a first password or reset a forgotten one. Better Auth emails one only to an address a
  // business added, but answers the same either way, so nobody can learn who has an account.
  sendCode: async ([email]) => {
    const { ok, error } = await authPost('/auth/email-otp/send-verification-otp', { email, type: 'forget-password' });
    return { ok, error };
  },
  signIn: ([email, password, old, oldEmail], _kept, storage) => session(storage, email, password, old, oldEmail),
  // Sets the password with the emailed code, then signs in with it.
  setPassword: async ([email, otp, password, old, oldEmail], _kept, storage) => {
    const reply = await authPost('/auth/email-otp/reset-password', { email, otp, password });
    return reply.ok ? session(storage, email, password, old, oldEmail) : { ...reply, token: '' };
  },
  loadStores: ([code, email], _kept, storage) => names(code, email, 'stores', storage),
  loadProducts: ([code, email], _kept, storage) => names(code, email, 'products', storage),
  // The device's copy of this store's counts, with its waiting changes on top: sent first, so a reply
  // that brings the server's counts already includes them.
  loadStock: async ([code, email, store], _kept, storage): Promise<Result<'loadStock'>> => {
    if (code === '' || store === '') return { store, lines: [], waiting: 0, offline: false, dropped: '' };
    return stored(stockKept(code, email, store, storage), async () => {
      const lines = await direct(stock, { storeId: store }, code);
      return { store, lines: lines === 'denied' ? [] : lines, waiting: 0, offline: false, dropped: '' };
    });
  },
  // Sends what's waiting, when the connection comes back and in a background wake.
  sendWaiting: async ([code, email], _kept, storage) => {
    if (code === '') return { ok: true, error: '' };
    await ready(storage, code, email);
    const { sync } = open(storage, code, email);
    await keepRefusal(sync, refusal(await sendQuietly(sync, true)));
    return { ok: true, error: '' };
  },
  // A +/−, or a typed count as its difference from the count shown (app.contract's saveCount), so taps
  // and counts from several phones add up instead of overwriting each other.
  adjustStock: ([code, email, storeId, productId, delta], _kept, storage) => tracked(save(storage, code, email, adjust({ storeId, productId, delta }), () => post(code, '/adjust', { storeId, productId, delta }))),
  // The new store or product's ID is a UUID made here, which the server keeps: the change's own ID.
  addName: async ([code, email, list, name], _kept, storage) => {
    if (!isList(list)) return { ok: false, error: 'Invalid list.' };
    const id = crypto.randomUUID();
    // A new store's stock, until the server sends it: every product, at 0.
    if (list === 'stores') {
      const { sync } = open(storage, code, email);
      const kept = async () => sync.remember(stock, { storeId: id }, ((await sync.view(products, {})) ?? []).map((p) => ({ id: p.id, name: p.name, count: 0 })));
      await stored(kept(), async () => {});
    }
    return save(storage, code, email, add({ list, id, name }), () => post(code, `/${list}`, { name }), id);
  },
  // Sent after what's waiting, so a store or product added here is on the server before it's deleted.
  removeName: async ([code, email, list, id], _kept, storage) => {
    if (!isList(list)) return { ok: false, error: 'Invalid list.' };
    await ready(storage, code, email);
    await sendQuietly(open(storage, code, email).sync);
    return write(code, `/${list}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  // Sign-out: the session ends on the server (best effort: offline, it still ends here), and this device
  // keeps nothing of the business's, neither its lists nor its waiting changes.
  clearDevice: async ([code, email], _kept, storage) => {
    await post(code, '/auth/sign-out', {});
    await stored(open(storage, code, email).sync.wipe(), async () => {});
    return { ok: true, error: '' };
  },
  // Waiting changes go out first: they're the business's, and signing out after the delete clears them.
  deleteAccount: async ([code, email, password], _kept, storage) => {
    await ready(storage, code, email);
    await sendQuietly(open(storage, code, email).sync);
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
  const [, , store] = args as [string, string, string];
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the same: loadStock's answer.
  const shown = answer as StockAnswer;
  let lines = shown.lines;
  for (const w of writes) {
    if (w.answered || w.source !== 'adjustStock') continue;
    const [, , wStore, product, n] = w.args;
    if (wStore !== store) continue;
    lines = lines.map((l) => (l.id !== product ? l : { ...l, count: Math.min(1_000_000, Math.max(0, l.count + n)) }));
  }
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the same: Result<S> for S = 'loadStock'.
  return { ...shown, lines } as never;
};
