import type { Client } from '@libsql/client/web';
import { Buffer } from 'node:buffer';

type Db = Pick<Client, 'execute'>;

const SEALED = 'v1.';
const TABLES = ['square_connections', 'clover_connections'];

export const tokenEncryptionKey = () => process.env.TOKEN_ENCRYPTION_KEY;

const aes = (key: string) => {
  const raw = Buffer.from(key, 'base64');
  if (raw.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes in base64 (openssl rand -base64 32)');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
};

export async function seal(key: string, token: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(key), new TextEncoder().encode(token));
  return `${SEALED}${Buffer.from(iv).toString('base64url')}.${Buffer.from(box).toString('base64url')}`;
}

export async function unseal(key: string, sealed: string) {
  const [version, iv, box, ...rest] = sealed.split('.');
  if (`${version}.` !== SEALED || !iv || !box || rest.length) throw new Error('The stored token is not sealed');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(iv, 'base64url') }, await aes(key), Buffer.from(box, 'base64url'));
  return new TextDecoder().decode(plain);
}

export async function sealTokens(db: Db, key: string) {
  for (const t of TABLES) {
    const open = await db.execute({ sql: `SELECT merchant_id, access_token, refresh_token FROM ${t} WHERE substr(access_token, 1, 3) != ?1 OR substr(refresh_token, 1, 3) != ?1`, args: [SEALED] });
    for (const r of open.rows) {
      const [merchant, access, refresh] = [String(r.merchant_id), String(r.access_token), String(r.refresh_token)];
      const sealedOr = async (v: string) => (v.startsWith(SEALED) ? v : seal(key, v));
      await db.execute({
        sql: `UPDATE ${t} SET access_token = ?1, refresh_token = ?2 WHERE merchant_id = ?3 AND access_token = ?4 AND refresh_token = ?5`,
        args: [await sealedOr(access), await sealedOr(refresh), merchant, access, refresh],
      });
    }
  }
}
