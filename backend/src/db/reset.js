// Deletes the SQLite database file, then runs migrations and seed data.
import fs from 'node:fs';
import { config } from '../config/env.js';

for (const suffix of ['', '-wal', '-shm', '-journal']) {
  const f = config.dbPath + suffix;
  if (fs.existsSync(f)) {
    fs.rmSync(f);
    console.log(`Deleted ${f}`);
  }
}

// Import after deletion so the connection opens a fresh file.
const { seed } = await import('./seed.js');
seed();
