// Creates / updates the tables. Safe to run repeatedly.  Usage: npm run db:migrate
import fs from 'node:fs/promises';
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set (see .env.example)');
  process.exit(1);
}
const sql = await fs.readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query('SET client_min_messages = warning');
  await client.query(sql);
  console.log('Database schema is up to date');
} finally {
  await client.end();
}
