'use strict';

/**
 * db.js - PostgreSQL storage adapter (node-postgres / `pg`).
 *
 * The table is a durable mirror of the heap's contents, one row per live item:
 *
 *      CREATE TABLE pq_items (
 *        queue     TEXT             NOT NULL,
 *        id        TEXT             NOT NULL,
 *        priority  DOUBLE PRECISION NOT NULL,
 *        value     JSONB,
 *        seq       BIGINT           NOT NULL,
 *        PRIMARY KEY (queue, id)
 *      );
 *
 * Note what this table is NOT: it is not the priority queue. The database is
 * never asked to order by priority on the hot path - doing so would turn every
 * peek into an index scan and every extract into a read-modify-write race
 * across clients. Instead the heap in memory answers "what's next?" in O(1)
 * and the table simply records the state so it survives a restart.
 *
 * `queue` namespaces multiple logical queues inside one table, so several
 * independent queues can share a database without extra DDL.
 */

const DEFAULT_QUEUE_NAME = 'default';
const DEFAULT_TABLE = 'pq_items';

/** Guard against SQL injection through the configurable table name. */
function assertSafeIdentifier(name, label) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid ${label} "${name}": expected a simple SQL identifier`);
  }
  return name;
}

function loadPgModule() {
  try {
    // Required lazily so the rest of the project works without the driver.
    return require('pg');
  } catch (err) {
    const e = new Error(
      'The "pg" package is required for PostgreSQL storage. Run `npm install pg`, ' +
        'or use file storage instead (storage: "file").'
    );
    e.cause = err;
    throw e;
  }
}

class PgStore {
  /**
   * @param {object} [options]
   * @param {string} [options.name]             logical queue name
   * @param {string} [options.connectionString] e.g. postgres://user@host/db
   * @param {object} [options.pool]             an existing pg.Pool to reuse
   * @param {string} [options.table='pq_items'] table name
   * @param {string} [options.schema]           optional schema for the table
   * @param {boolean}[options.ssl]
   */
  constructor(options = {}) {
    const pg = loadPgModule();

    this.kind = 'postgres';
    this.name = options.name || DEFAULT_QUEUE_NAME;
    this.table = assertSafeIdentifier(options.table || DEFAULT_TABLE, 'table name');
    this.schema = options.schema
      ? assertSafeIdentifier(options.schema, 'schema name')
      : null;

    this.qualifiedTable = this.schema ? `"${this.schema}"."${this.table}"` : `"${this.table}"`;

    if (options.pool) {
      this.pool = options.pool;
      this.ownsPool = false;
    } else {
      const config = {};
      const connectionString =
        options.connectionString || process.env.DATABASE_URL || undefined;
      if (connectionString) config.connectionString = connectionString;
      if (options.ssl !== undefined) config.ssl = options.ssl;
      if (options.max !== undefined) config.max = options.max;
      // Any remaining connection details (host/port/user/password/database)
      // are picked up by `pg` from standard PG* environment variables.
      this.pool = new pg.Pool(config);
      this.ownsPool = true;
    }

    this._initialised = false;
  }

  /** Create the table and supporting index if they do not already exist. */
  async init() {
    if (this._initialised) return this;

    if (this.schema) {
      await this.pool.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
    }

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.qualifiedTable} (
        queue     TEXT             NOT NULL DEFAULT 'default',
        id        TEXT             NOT NULL,
        priority  DOUBLE PRECISION NOT NULL,
        value     JSONB,
        seq       BIGINT           NOT NULL,
        PRIMARY KEY (queue, id)
      )
    `);

    // Not used by the heap, but makes ad-hoc inspection of the queue cheap
    // (e.g. "SELECT * FROM pq_items ORDER BY priority, seq LIMIT 10").
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS ${this.table}_queue_priority_seq_idx
        ON ${this.qualifiedTable} (queue, priority, seq)
    `);

    this._initialised = true;
    return this;
  }

  /** Every live row for this queue, used to rebuild the heaps on startup. */
  async load() {
    const { rows } = await this.pool.query(
      `SELECT id, priority, value, seq
         FROM ${this.qualifiedTable}
        WHERE queue = $1
        ORDER BY seq`,
      [this.name]
    );

    return rows.map((row) => ({
      id: row.id,
      priority: Number(row.priority),
      // BIGINT arrives as a string from pg to avoid precision loss; the
      // sequence counter stays well inside Number's safe integer range here.
      seq: Number(row.seq),
      value: row.value,
    }));
  }

  /** Insert or update one item. */
  async put(item) {
    await this.pool.query(
      `INSERT INTO ${this.qualifiedTable} (queue, id, priority, value, seq)
            VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (queue, id)
       DO UPDATE SET priority = EXCLUDED.priority,
                     value    = EXCLUDED.value,
                     seq      = EXCLUDED.seq`,
      [
        this.name,
        item.id,
        item.priority,
        // Serialise explicitly: passing a bare string to a jsonb parameter
        // would be rejected as invalid JSON.
        item.value === undefined ? null : JSON.stringify(item.value),
        item.seq,
      ]
    );
  }

  async remove(id) {
    await this.pool.query(
      `DELETE FROM ${this.qualifiedTable} WHERE queue = $1 AND id = $2`,
      [this.name, id]
    );
  }

  async clear() {
    await this.pool.query(`DELETE FROM ${this.qualifiedTable} WHERE queue = $1`, [
      this.name,
    ]);
  }

  /** Drop the whole table - only used by the test-suite teardown. */
  async drop() {
    await this.pool.query(`DROP TABLE IF EXISTS ${this.qualifiedTable}`);
    this._initialised = false;
  }

  async close() {
    if (this.ownsPool) await this.pool.end();
  }
}

module.exports = { PgStore, DEFAULT_TABLE };
