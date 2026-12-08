// Secrets at rest: AES-256-GCM with a 32-byte key from env APP_ENCRYPTION_KEY (64 hex chars or base64/base64url).
// Development/test fallback (never in production): key derived from JWT_SECRET with HKDF-SHA256.
// Format of a sealed value: "v1.<iv b64url>.<tag b64url>.<ciphertext b64url>". An optional context string is bound
// as AAD so a ciphertext copied into another column/purpose fails to decrypt.
import crypto from 'node:crypto';

let cachedKey = null;
let cachedFrom = null;

function parseKey(raw) {
  const s = String(raw).trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  const b = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (b.length === 32) return b;
  return null;
}

const isProduction = () => process.env.NODE_ENV === 'production';

/** Returns the 32-byte key or throws (production without a valid APP_ENCRYPTION_KEY). */
export function encryptionKey() {
  const raw = process.env.APP_ENCRYPTION_KEY;
  if (!raw && isProduction()) throw new Error('APP_ENCRYPTION_KEY is required in production (generate with `openssl rand -hex 32`)');
  const from = raw ? `env:${raw}` : `jwt:${process.env.JWT_SECRET || ''}`;
  if (cachedKey && cachedFrom === from) return cachedKey;
  let key;
  if (raw) {
    key = parseKey(raw);
    if (!key) throw new Error('APP_ENCRYPTION_KEY must be 32 bytes: 64 hex characters or base64 (e.g. `openssl rand -hex 32`)');
  } else {
    if (isProduction()) throw new Error('APP_ENCRYPTION_KEY is required in production (generate with `openssl rand -hex 32`)');
    if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is not set');
    key = Buffer.from(crypto.hkdfSync('sha256', process.env.JWT_SECRET, 'vidyora-dev-encryption', 'app-encryption-key/v1', 32));
  }
  cachedKey = key;
  cachedFrom = from;
  return key;
}

/** Throws at startup when secrets could not be protected (production without a key, or a malformed key). */
export function assertEncryptionReady() {
  encryptionKey();
}

export const usingDevFallbackKey = () => !process.env.APP_ENCRYPTION_KEY;

export function encrypt(plaintext, context = '') {
  if (plaintext == null) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(String(context), 'utf8'));
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

/** Decrypts a sealed value; throws on tampering / wrong key / wrong context. null stays null. */
export function decrypt(sealed, context = '') {
  if (sealed == null) return null;
  const [v, iv, tag, ct] = String(sealed).split('.');
  if (v !== 'v1' || !iv || !tag || ct === undefined) throw new Error('Unrecognised encrypted value');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(String(context), 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
