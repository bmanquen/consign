// People sign in with their email and password, and the app sends the session token as
// `Authorization: Bearer …` (bearer), as it sent the team code. A 6-digit code sent by email (emailOTP)
// only sets a first password or resets a forgotten one. People belong to organizations
// (organization): a vendor such as Off By One owns its products. Users, sessions and organizations are
// tables in the same Turso database, made by `migrate` in db.ts.
import type { Client } from '@libsql/client/web';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { bearer, emailOTP, organization } from 'better-auth/plugins';
import { dialect } from './db';

export type Auth = ReturnType<typeof makeAuth>;
export type AuthOptions = {
  secret: string;
  // Sends the code; tests keep it instead.
  send: (email: string, code: string) => Promise<void>;
  // A fixed code for every address, in tests.
  fixedCode?: (email: string) => string | undefined;
};

export const makeAuth = (db: Client, { secret, send, fixedCode }: AuthOptions) =>
  betterAuth({
    secret,
    // api.ts hands the handler requests without /api, so it answers the same behind /api and at the root.
    basePath: '/auth',
    // No origin (CSRF) check: api.ts strips cookies both ways, so the bearer token is the only session and
    // no other page can ride on one. Expo Hosting's request address isn't the page's, so the check refused
    // every sign-in from the web app.
    advanced: { disableCSRFCheck: true, ipAddress: { ipAddressHeaders: ['cf-connecting-ip', 'x-forwarded-for'] } },
    database: { dialect: dialect(db), type: 'sqlite' },
    // Lasts 60 days and renews when used, so a phone left in a drawer over a holiday stays signed in.
    session: { expiresIn: 60 * 86400, updateAge: 86400 },
    // Nobody signs up: a business adds people, who then set a password with an emailed code.
    // A reset signs out every other device, in case the password was the problem.
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 10, revokeSessionsOnPasswordReset: true },
    // Apple requires deleting an account from inside the app.
    // api.ts refuses it without the password. Better Auth removes the user, their sessions and password;
    // this removes the rest that names them, without relying on foreign keys: memberships, invitations
    // and emailed codes. Their business's products and counts are the business's, and stay.
    user: {
      deleteUser: {
        enabled: true,
        // The account is already gone here, so a failed cleanup is logged, not answered as a failed delete;
        // foreign keys remove memberships and invitations anyway, and codes expire in 10 minutes.
        afterDelete: async (user) => {
          await db.batch(
            [
              { sql: 'DELETE FROM member WHERE userId = ?', args: [user.id] },
              { sql: 'DELETE FROM invitation WHERE email = ?1 OR inviterId = ?2', args: [user.email, user.id] },
              // An exact match, not LIKE: `_` in an address would match other people's codes.
              { sql: "DELETE FROM verification WHERE substr(identifier, -length(?1) - 5) = '-otp-' || ?1", args: [user.email] },
            ],
            'write',
          ).catch((e) => console.error('Delete Account: cleanup after deleting', user.id, 'failed:', e));
        },
      },
    },
    // In the database, since Workers isolates don't share memory: someone can't ask for codes in a loop,
    // or guess a password through Delete Account with a stolen session.
    rateLimit: { enabled: true, storage: 'database', modelName: 'rate_limit', customRules: { '/email-otp/send-verification-otp': { window: 60, max: 3 }, '/delete-user': { window: 60, max: 5 } } },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path.startsWith('/organization')) throw new APIError('NOT_FOUND');
      }),
    },
    plugins: [
      emailOTP({
        // Only people a business added get a code; anyone else gets the same answer and no email.
        disableSignUp: true,
        expiresIn: 600,
        allowedAttempts: 5,
        storeOTP: 'hashed',
        generateOTP: ({ email }) => fixedCode?.(email),
        sendVerificationOTP: ({ email, otp }) => send(email, otp),
      }),
      organization({ allowUserToCreateOrganization: false }),
      bearer(),
    ],
  });

// Resend's REST API with fetch, so the Workers bundle needs no SDK.
export type Mail = (to: string[], subject: string, text: string, once?: string) => Promise<void>;
export class Refused extends Error {}
const RESEND_BATCH = 100;
export const resend = (key: string, from: string): Mail => async (to, subject, text, once) => {
  for (let start = 0; start < to.length; start += RESEND_BATCH) {
    const res = await fetch('https://api.resend.com/emails/batch', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(once && { 'idempotency-key': start ? `${once}/${start}` : once }) },
      body: JSON.stringify(to.slice(start, start + RESEND_BATCH).map((person) => ({ from, to: [person], subject, text }))),
    });
    await sent(res, start === 0);
  }
};
const sent = async (res: Response, first: boolean) => {
  if (res.ok) return;
  const answer: unknown = await res.json().catch(() => null);
  const sentBefore = res.status === 409 && typeof answer === 'object' && answer !== null && 'name' in answer && answer.name === 'invalid_idempotent_request';
  if (sentBefore) return;
  throw first && res.status >= 400 && res.status < 500 && res.status !== 409 ? new Refused(`Resend refused it: ${res.status}`) : new Error(`Resend answered ${res.status}`);
};
export const codeMail = (mail: Mail) => (email: string, code: string) =>
  mail(
    [email],
    `${code} is your Consign code`,
    `Your code to set your Consign password is ${code}. It works once, for 10 minutes.\n\nIf you didn’t ask for it, ignore this email: your password stays as it is.`,
  );
