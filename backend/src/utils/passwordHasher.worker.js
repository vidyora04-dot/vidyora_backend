// Worker for src/utils/passwordHasher.js: runs bcryptjs off the main event loop.
import { parentPort } from 'node:worker_threads';
import bcrypt from 'bcryptjs';

parentPort.on('message', ({ id, op, plain, hash, cost }) => {
  try {
    const result = op === 'hash' ? bcrypt.hashSync(plain, cost) : bcrypt.compareSync(plain, hash);
    parentPort.postMessage({ id, result });
  } catch (err) {
    parentPort.postMessage({ id, error: String(err?.message || err) });
  }
});
