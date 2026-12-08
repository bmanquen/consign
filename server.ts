// The API for local dev and Exact's tests: `bun server.ts`. Production serves the same handler
// from Expo Hosting at /api (src/app/api/[...path]+api.ts).
// It talks to Turso (TURSO_DATABASE_URL, TURSO_AUTH_TOKEN). `test` and `verify` set DB to a scratch
// file instead, so tests never touch Turso.
import { createClient } from '@libsql/client';
import { handle } from './src/server/api.ts';
import { makeAuth, resend } from './src/server/auth.ts';
import { migrate, migrateAccounts } from './src/server/db.ts';

const test = !!process.env.DB;
const db = test
  ? createClient({ url: `file:${process.env.DB}` })
  : createClient({
      // @libsql/client refuses `turso:` URLs; the same host answers as `libsql:`.
      url: (process.env.TURSO_DATABASE_URL ?? 'file:data.db').replace(/^turso:/, 'libsql:'),
      authToken: process.env.TURSO_AUTH_TOKEN,
    });

// Tests: the old team code is `test-code`, admin@example.com is Off By One's owner with the password
// `test-password` and the session `test-admin`, and every emailed code is 123456. Local dev: codes go by email with RESEND_API_KEY,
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
if (test) {
  const ctx = await auth.$context;
  const admin = await ctx.internalAdapter.findUserByEmail('admin@example.com');
  if (admin) {
    await ctx.internalAdapter.linkAccount({ userId: admin.user.id, providerId: 'credential', accountId: admin.user.id, password: await ctx.password.hash('test-password') });
    const now = new Date().toISOString();
    await db.execute({
      sql: "INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES ('test-admin', 'test-admin', ?1, ?2, ?3, ?3)",
      args: [admin.user.id, new Date(Date.now() + 86_400_000).toISOString(), now],
    });
  }
}

// app.ts's local API address (its default). Not imported: app.ts imports Exact's modules, which only Exact's build reads.
Bun.serve({ hostname: '127.0.0.1', port: 8787, fetch: (req) => handle(req, db, server) });
console.log('server.ts: http://127.0.0.1:8787');
