// The API for local dev and Exact's tests: `bun server.ts`. Production serves the same handler
// from Expo Hosting at /api (src/app/api/[...path]+api.ts).
// It talks to Turso (TURSO_DATABASE_URL, TURSO_AUTH_TOKEN). `test` and `verify` set DB to a scratch
// file instead, so tests never touch Turso.
import { createClient } from '@libsql/client';
import { handle, type Server } from './src/server/api.ts';
import { codeMail, makeAuth, resend, type Mail } from './src/server/auth.ts';
import { OFF_BY_ONE, migrate, migrateAccounts } from './src/server/db.ts';
import { seal, sealTokens } from './src/server/tokens.ts';

const test = !!process.env.DB;
const db = test
  ? createClient({ url: `file:${process.env.DB}` })
  : createClient({
      // @libsql/client refuses `turso:` URLs; the same host answers as `libsql:`.
      url: (process.env.TURSO_DATABASE_URL ?? 'file:data.db').replace(/^turso:/, 'libsql:'),
      authToken: process.env.TURSO_AUTH_TOKEN,
    });

// Tests: the old team code is `test-code`, admin@example.com is Off By One's owner with the password
// `test-password`, and every emailed code is 123456. Local dev: codes go by email with RESEND_API_KEY,
// else to this console.
const mail: Mail = process.env.RESEND_API_KEY && !test
  ? resend(process.env.RESEND_API_KEY, process.env.EMAIL_FROM ?? '')
  : async (to, subject, text) => console.log(`server.ts: email to ${to.join(', ')}: ${subject}\n${text}`);
const auth = makeAuth(db, {
  secret: test ? 'test-secret-test-secret-test-secret' : (process.env.BETTER_AUTH_SECRET ?? ''),
  send: codeMail(mail),
  fixedCode: test ? () => '123456' : undefined,
});
if (!test && !process.env.BETTER_AUTH_SECRET) throw new Error('Set BETTER_AUTH_SECRET before starting server.ts');
const server: Server = {
  auth,
  teamCode: test ? 'test-code' : process.env.TEAM_CODE,
  adminEmail: test ? 'admin@example.com' : process.env.ADMIN_EMAIL,
  mail,
  later: (task) => void task(),
};

if (test) Object.assign(process.env, { TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), CLOVER_APP_ID: 'test', CLOVER_APP_SECRET: 'test', CLOVER_ENV: '' });
await migrate(db);
await migrateAccounts(db, auth, server.adminEmail);
if (process.env.TOKEN_ENCRYPTION_KEY) await sealTokens(db, process.env.TOKEN_ENCRYPTION_KEY).catch((e) => console.error('server.ts: sealing Square and Clover tokens failed', e));
if (test) {
  const ctx = await auth.$context;
  const admin = await ctx.internalAdapter.findUserByEmail('admin@example.com');
  if (admin) await ctx.internalAdapter.linkAccount({ userId: admin.user.id, providerId: 'credential', accountId: admin.user.id, password: await ctx.password.hash('test-password') });
  await db.execute({
    sql: "INSERT OR IGNORE INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) SELECT 'test-invite', ?, '', 'member', 'pending', '2100-01-01T00:00:00.000Z', ?, id FROM user WHERE email = 'admin@example.com'",
    args: [OFF_BY_ONE, new Date().toISOString()],
  });
  const key = process.env.TOKEN_ENCRYPTION_KEY ?? '';
  await db.batch(
    [
      "INSERT OR IGNORE INTO stores (id, name, register, register_merchant_id) VALUES ('test-market', 'Test Market', 'clover', 'TESTMARKET')",
      { sql: "INSERT OR IGNORE INTO clover_connections VALUES ('TESTMARKET', ?, ?, 0, 0, 'test-market')", args: [await seal(key, 'test'), await seal(key, '')] },
    ],
    'write',
  );
  const catalog: Record<string, unknown> = {
    categories: { elements: [{ id: 'C1', name: 'Off By One' }, { id: 'C2', name: 'Another Farm' }] },
    items: {
      elements: [
        { id: 'I1', name: 'House Blend', categories: { elements: [{ id: 'C1' }] } },
        { id: 'I2', name: 'Cold Brew', categories: { elements: [{ id: 'C1' }] } },
        { id: 'I3', name: 'Eggs', categories: { elements: [{ id: 'C2' }] } },
      ],
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const answer = url.origin === 'https://api.clover.com' && url.pathname.startsWith('/v3/merchants/TESTMARKET/') ? catalog[url.pathname.split('/').at(-1) ?? ''] : undefined;
      return answer ? Promise.resolve(Response.json(Number(url.searchParams.get('offset')) > 0 ? { elements: [] } : answer)) : realFetch(input, init);
    },
    { preconnect: realFetch.preconnect },
  );
}

// app.ts's local API address (its default). Not imported: app.ts imports Exact's modules, which only Exact's build reads.
Bun.serve({ hostname: '127.0.0.1', port: 8787, fetch: (req) => handle(req, db, server) });
console.log('server.ts: http://127.0.0.1:8787');
