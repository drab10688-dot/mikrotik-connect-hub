import crypto from 'crypto';

// ─── Clave PPPoE del kit: cifrada en la base (AES-256-GCM) ─────────────
function kitKey(): Buffer {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('Falta JWT_SECRET en el servidor');
  return crypto.createHash('sha256').update('omnisync-kit-pppoe:' + s).digest();
}

export function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kitKey(), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}

export function unseal(v: string | null): string | null {
  if (!v || !v.startsWith('v1:')) return null;
  try {
    const b = Buffer.from(v.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', kitKey(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}

