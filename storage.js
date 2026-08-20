'use strict';

/**
 * storage.js - storage adapter contract + factory + in-memory adapter.
 *
 * A storage adapter is the durable mirror of the queue. It is deliberately
 * dumb: it stores rows keyed by id and hands them all back on load(). All
 * ordering logic lives in the heap (module.js), never in the store.
 *
 *      init()          prepare the backing store (create table / open file)
 *      load()          -> Array<{id, priority, value, seq}>
 *      put(item)       insert-or-update one row
 *      remove(id)      delete one row
 *      clear()         delete every row for this queue
 *      close()         release resources
 */

const DEFAULT_QUEUE_NAME = 'default';

/**
 * Non-durable adapter. Useful for tests, benchmarks, and for using the
 * structure as a plain in-process priority queue.
 */
class MemoryStore {
  constructor(options = {}) {
    this.name = options.name || DEFAULT_QUEUE_NAME;
    this.kind = 'memory';
    this.rows = new Map();
  }

  async init() {
    return this;
  }

  async load() {
    return Array.from(this.rows.values()).map((row) => ({ ...row }));
  }

  async put(item) {
    this.rows.set(item.id, { ...item });
  }

  async remove(id) {
    this.rows.delete(id);
  }

  async clear() {
    this.rows.clear();
  }

  async close() {
    /* nothing to release */
  }
}

/**
 * Decide which adapter to build.
 *
 * Explicit `options.storage` always wins. Otherwise: if a PostgreSQL
 * connection is configured in the environment (DATABASE_URL or PGDATABASE)
 * use PostgreSQL, else fall back to the zero-setup file store.
 *
 * @param {object} [options]
 * @param {'postgres'|'pg'|'postgresql'|'file'|'memory'} [options.storage]
 * @returns {object} storage adapter
 */
function createStore(options = {}) {
  const requested = (options.storage || detectStorage()).toLowerCase();

  switch (requested) {
    case 'pg':
    case 'postgres':
    case 'postgresql': {
      const { PgStore } = require('./db');
      return new PgStore(options);
    }
    case 'file': {
      const { FileStore } = require('./file-store');
      return new FileStore(options);
    }
    case 'memory':
    case 'none':
      return new MemoryStore(options);
    default:
      throw new Error(
        `Unknown storage "${requested}". Expected "postgres", "file" or "memory".`
      );
  }
}

function detectStorage() {
  if (process.env.PQ_STORAGE) return process.env.PQ_STORAGE;
  if (process.env.DATABASE_URL || process.env.PGDATABASE) return 'postgres';
  return 'file';
}

module.exports = { MemoryStore, createStore, detectStorage, DEFAULT_QUEUE_NAME };
