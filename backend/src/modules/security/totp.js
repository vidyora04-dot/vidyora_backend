// RFC 4226 (HOTP) / RFC 6238 (TOTP) on node:crypto, plus RFC 4648 base32. No dependencies.
import crypto from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('Invalid base32 character');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const DEFAULTS = Object.freeze({ algorithm: 'sha1', digits: 6, period: 30 });

/** HOTP(K, C) with dynamic truncation (RFC 4226 §5.3). key: Buffer, counter: integer ≥ 0. */
export function hotp(key, counter, { algorithm = 'sha1', digits = 6 } = {}) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, key).update(msg).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export const timeStep = (timeMs = Date.now(), period = 30) => Math.floor(timeMs / 1000 / period);

/** TOTP value for a time (RFC 6238). */
export function totp(key, { time = Date.now(), algorithm = 'sha1', digits = 6, period = 30 } = {}) {
  return hotp(key, timeStep(time, period), { algorithm, digits });
}

/**
 * Finds the step (current ±window) whose code equals `code`, comparing in constant time. Returns the step or null.
 * Steps ≤ `afterStep` are never accepted (replay protection).
 */
export function verifyTotp(key, code, { time = Date.now(), window = 1, afterStep = 0, digits = 6, period = 30, algorithm = 'sha1' } = {}) {
  const c = String(code ?? '').replace(/\s/g, '');
  if (!new RegExp(`^\\d{${digits}}$`).test(c)) return null;
  const now = timeStep(time, period);
  let found = null;
  for (let s = now - window; s <= now + window; s++) {
    if (s < 0) continue;
    const ok = crypto.timingSafeEqual(Buffer.from(hotp(key, s, { algorithm, digits })), Buffer.from(c));
    if (ok && s > afterStep && found === null) found = s;
  }
  return found;
}

export const generateSecret = (bytes = 20) => base32Encode(crypto.randomBytes(bytes));

export function otpauthUri({ secret, issuer, account }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const q = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return `otpauth://totp/${label}?${q.toString()}`;
}
