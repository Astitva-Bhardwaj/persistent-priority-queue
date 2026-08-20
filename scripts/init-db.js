#!/usr/bin/env node
'use strict';

/**
 * scripts/init-db.js - create the PostgreSQL table used by the queue.
 *
 *      DATABASE_URL=postgres://user@localhost/mydb npm run init-db
 *
 * Running this is optional (db.js creates the table on demand), but it is
 * useful for provisioning a database ahead of time or verifying credentials.
 */

const { PgStore } = require('../db');

async function main() {
  const table = process.env.PQ_TABLE || 'pq_items';
  const store = new PgStore({ table });

  const target =
    process.env.DATABASE_URL ||
    `${process.env.PGHOST || 'localhost'}/${process.env.PGDATABASE || '(default database)'}`;

  console.log(`Connecting to ${target} ...`);

  try {
    await store.init();
    console.log(`Table "${table}" is ready.`);

    const { rows } = await store.pool.query(
      `SELECT queue, COUNT(*)::int AS items
         FROM ${store.qualifiedTable}
        GROUP BY queue
        ORDER BY queue`
    );

    if (rows.length === 0) {
      console.log('No queues have any persisted items yet.');
    } else {
      console.log('\nExisting queues:');
      for (const row of rows) {
        console.log(`  ${row.queue.padEnd(24)} ${row.items} item(s)`);
      }
    }
  } finally {
    await store.close();
  }
}

main().catch((err) => {
  console.error('\nFailed to initialise the database:');
  console.error(`  ${err.message}`);
  console.error(
    '\nCheck that PostgreSQL is running and that DATABASE_URL (or the PG* ' +
      'environment variables) point at a database you can write to.'
  );
  process.exitCode = 1;
});
