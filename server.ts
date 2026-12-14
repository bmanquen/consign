// The API for local dev and Exact's tests: `bun server.ts`. Production serves the same handler
// from Expo Hosting at /api (src/app/api/[...path]+api.ts).
// It talks to Turso (TURSO_DATABASE_URL, TURSO_AUTH_TOKEN). `test` and `verify` set DB to a scratch
// file instead, so tests never touch Turso.
import { createClient } from '@libsql/client';
import { handle } from './src/server/api.ts';
import { makeAuth, resend } from './src/server/auth.ts';
import { OFF_BY_ONE, migrate, migrateAccounts } from './src/server/db.ts';
import { sealTokens } from './src/server/tokens.ts';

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
const auth = makeAuth(db, {
  secret: test ? 'test-secret-test-secret-test-secret' : (process.env.BETTER_AUTH_SECRET ?? ''),
  send: process.env.RESEND_API_KEY && !test
    ? resend(process.env.RESEND_API_KEY, process.env.EMAIL_FROM ?? '')
    : async (email, code) => console.log(`server.ts: sign-in code for ${email}: ${code}`),
  fixedCode: test ? () => '123456' : undefined,
});
if (!test && !process.env.BETTER_AUTH_SECRET) throw new Error('Set BETTER_AUTH_SECRET before starting server.ts');
const server = { auth, teamCode: test ? 'test-code' : process.env.TEAM_CODE, adminEmail: test ? 'admin@example.com' : process.env.ADMIN_EMAIL };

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
}

// app.ts's local API address (its default). Not imported: app.ts imports Exact's modules, which only Exact's build reads.
Bun.serve({ hostname: '127.0.0.1', port: 8787, fetch: (req) => handle(req, db, server) });
console.log('server.ts: http://127.0.0.1:8787');
