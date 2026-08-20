'use strict';

/**
 * file-store.js - file-based storage adapter (the zero-setup alternative to
 * PostgreSQL; the assignment permits either).
 *
 * Format: an append-only log of newline-delimited JSON records.
 *
 *      {"op":"put","item":{"id":"job-1","priority":3,"value":...,"seq":1}}
 *      {"op":"del","id":"job-1"}
 *      {"op":"clear"}
 *
 * Appending is O(1) per operation, so a mutation never costs more than the
 * O(log n) heap work that accompanies it. Replaying the log left-to-right on
 * startup reconstructs the exact live set.
 *
 * The log is compacted (rewritten as one `put` per live item) once it grows
 * past `compactThreshold` records AND is at least twice the live set, which
 * keeps the file proportional to the data rather than to the history.
 *
 * Crash safety:
 *   - a partially written trailing line is discarded on load (it belongs to an
 *     operation that never returned to the caller);
 *   - compaction writes to a temp file and rename()s it into place, which is
 *     atomic on POSIX filesystems, so the log is never left half-rewritten.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const DEFAULT_QUEUE_NAME = 'default';
const DEFAULT_DIR = 'pq-data';
const DEFAULT_COMPACT_THRESHOLD = 1000;

class FileStore {
  /**
   * @param {object}  [options]
   * @param {string}  [options.name]              logical queue name
   * @param {string}  [options.file]              explicit path to the log file
   * @param {string}  [options.dir='pq-data']     directory for the log file
   * @param {boolean} [options.fsync=false]       fsync after every write
   * @param {number}  [options.compactThreshold]  records before compaction
   */
  constructor(options = {}) {
    this.kind = 'file';
    this.name = options.name || DEFAULT_QUEUE_NAME;

    const dir = options.dir || DEFAULT_DIR;
    this.file = options.file
      ? path.resolve(options.file)
      : path.resolve(dir, `${sanitiseFileName(this.name)}.log`);

    this.fsync = options.fsync === true;
    this.compactThreshold = options.compactThreshold || DEFAULT_COMPACT_THRESHOLD;

    /** @type {Map<string, object>} live rows, mirrored in memory */
    this.rows = new Map();
    /** number of records physically present in the log */
    this.records = 0;

    this.handle = null;
    // Serialises writes so a compaction can never interleave with an append,
    // even if a caller fires operations without awaiting them.
    this._chain = Promise.resolve();
  }

  async init() {
    if (this.handle) return this;

    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    await this._replay();
    this.handle = await fsp.open(this.file, 'a');
    return this;
  }

  async load() {
    if (!this.handle) await this.init();
    return Array.from(this.rows.values()).map((row) => ({ ...row }));
  }

  async put(item) {
    const row = {
      id: item.id,
      priority: item.priority,
      value: item.value === undefined ? null : item.value,
      seq: item.seq,
    };
    await this._append({ op: 'put', item: row });
    this.rows.set(row.id, row);
    await this._maybeCompact();
  }

  async remove(id) {
    if (!this.rows.has(id)) return;
    await this._append({ op: 'del', id });
    this.rows.delete(id);
    await this._maybeCompact();
  }

  async clear() {
    await this._append({ op: 'clear' });
    this.rows.clear();
    await this._compact();
  }

  async close() {
    await this._chain; // let any in-flight write finish
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
  }

  /* ------------------------------ internals ----------------------------- */

  /** Rebuild `rows` by replaying the log from disk. */
  async _replay() {
    let raw;
    try {
      raw = await fsp.readFile(this.file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return; // first run
      throw err;
    }

    this.rows.clear();
    this.records = 0;

    // Every complete record ends with "\n", so split() always leaves a final
    // element that is either the empty string (clean tail) or a torn write
    // from a crash. Dropping the last element handles both cases.
    const complete = raw.split('\n').slice(0, -1);

    for (const line of complete) {
      if (line.length === 0) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue; // corrupt line - skip rather than lose the whole queue
      }
      this.records++;

      if (record.op === 'put' && record.item) {
        this.rows.set(record.item.id, record.item);
      } else if (record.op === 'del') {
        this.rows.delete(record.id);
      } else if (record.op === 'clear') {
        this.rows.clear();
      }
    }
  }

  _append(record) {
    const line = `${JSON.stringify(record)}\n`;
    return this._enqueue(async () => {
      await this.handle.write(line);
      if (this.fsync) await this.handle.sync();
      this.records++;
    });
  }

  async _maybeCompact() {
    if (this.records < this.compactThreshold) return;
    if (this.records < this.rows.size * 2) return;
    await this._compact();
  }

  /** Rewrite the log as exactly one `put` record per live item. */
  _compact() {
    return this._enqueue(async () => {
      const tmp = `${this.file}.${process.pid}.tmp`;
      const payload = Array.from(this.rows.values())
        .map((item) => `${JSON.stringify({ op: 'put', item })}\n`)
        .join('');

      await fsp.writeFile(tmp, payload);
      await fsp.rename(tmp, this.file); // atomic on POSIX

      if (this.handle) await this.handle.close();
      this.handle = await fsp.open(this.file, 'a');
      this.records = this.rows.size;
    });
  }

  /** Run `task` after every previously queued task, serially. */
  _enqueue(task) {
    // `this._chain` is always in its caught form, so it never rejects and the
    // queue keeps draining even after a failed write.
    const next = this._chain.then(() => task());
    this._chain = next.catch(() => {});
    return next; // the caller still sees its own task's rejection
  }
}

function sanitiseFileName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]/g, '_') || 'queue';
}

module.exports = { FileStore };
