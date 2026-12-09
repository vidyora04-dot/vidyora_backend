// §34: verify the vid_token JWT once per request with a cached KeyObject. jsonwebtoken re-derives a key from a string
// secret on every call (crypto.createPublicKey/createSecretKey ≈ 5 % of CPU under load); the rate limiter and
// authenticate() share the verified payload through req.sessionPayload.
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/env.js';

let key = null;
let keyFor = null;
const secretKey = () => {
  if (keyFor !== config.jwt.secret) {
    key = crypto.createSecretKey(Buffer.from(config.jwt.secret, 'utf8'));
    keyFor = config.jwt.secret;
  }
  return key;
};

/** Returns the verified payload, or null (missing/invalid/expired). Memoised per request and token. */
export function verifySession(req, token) {
  if (!token) return null;
  if (req.sessionPayload && req.sessionToken === token) return req.sessionPayload;
  let payload = null;
  try { payload = jwt.verify(token, secretKey(), { algorithms: ['HS256'] }); } catch { payload = null; }
  req.sessionToken = token;
  req.sessionPayload = payload;
  return payload;
}
