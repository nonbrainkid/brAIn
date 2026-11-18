import { readdir, readFile } from 'node:fs/promises';
import { databasePool } from './config.js';

const pool = databasePool();
try {
  const directory = new URL('../../migrations/', import.meta.url);
  const migrations = (await readdir(directory)).filter((entry) => /^\d+_[a-z_]+\.sql$/.test(entry)).sort();
  for (const entry of migrations) {
    await pool.query(await readFile(new URL(entry, directory), 'utf8'));
  }
  console.log('Database migrations applied');
} catch {
  console.error('Database migration failed. Check the PostgreSQL connection and schema permissions.');
  process.exitCode = 1;
} finally {
  await pool.end();
}
