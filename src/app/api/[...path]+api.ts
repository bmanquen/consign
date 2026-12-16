import { handle, type Server } from '../../server/api';
import { deferTask } from 'expo-server';
import { codeMail, makeAuth, resend } from '../../server/auth';
import { db, ready } from '../../server/db';

const need = (v: string | undefined, name: string) => {
  if (!v) throw new Error(`${name} is not set on the server`);
  return v;
};

let server: Server | undefined;
// Made on first request, since env vars don't exist when Expo Hosting loads this module.
const fromEnv = (): Server => {
  const mail = resend(need(process.env.RESEND_API_KEY, 'RESEND_API_KEY'), need(process.env.EMAIL_FROM, 'EMAIL_FROM'));
  return {
    auth: makeAuth(db(), { secret: need(process.env.BETTER_AUTH_SECRET, 'BETTER_AUTH_SECRET'), send: codeMail(mail) }),
    // Unset once every phone runs a build with email sign-in.
    teamCode: process.env.TEAM_CODE,
    adminEmail: process.env.ADMIN_EMAIL,
    mail,
    later: deferTask,
  };
};
const setup = () => (server ??= fromEnv());

// The Exact app's API (src/server/api.ts) at /api/*, on this environment's Turso database.
async function serve(request: Request) {
  const s = setup();
  await ready(s.auth, s.adminEmail);
  return handle(request, db(), s);
}

export { serve as GET, serve as POST, serve as DELETE, serve as OPTIONS };
