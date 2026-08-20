'use strict';

/**
 * persistent-priority-queue / module.js
 * ---------------------------------------------------------------------------
 * A priority queue supporting insert, extract_min, extract_max, peek, update,
 * delete and is_empty, whose state is persisted to durable storage
 * (PostgreSQL or an append-only file) so it survives process restarts.
 *
 * DESIGN
 * ------
 * The queue is held in memory as TWO array-based binary heaps over the SAME
 * node objects:
 *
 *      minHeap  - ordered by (priority ASC,  seq ASC)
 *      maxHeap  - ordered by (priority DESC, seq ASC)
 *
 * Each heap is an "indexed heap": alongside the array it keeps a
 * Map<id, arrayIndex> that is updated on every swap. That index map is what
 * makes arbitrary-key operations cheap - without it, delete(id) and
 * update(id) would need an O(n) linear scan to locate the element.
 *
 * Because both heaps store references to the same node objects, extracting
 * from one heap only requires an O(log n) targeted removal from the other,
 * giving true O(log n) extract_min AND extract_max from a single logical
 * queue.
 *
 *      operation      | cost
 *      ---------------+-----------
 *      insert         | O(log n)
 *      extract_min    | O(log n)
 *      extract_max    | O(log n)
 *      peek           | O(1)
 *      update         | O(log n)
 *      delete         | O(log n)
 *      is_empty       | O(1)
 *
 * (plus one durable write per mutating operation - see PERSISTENCE below.)
 *
 * PERSISTENCE
 * -----------
 * Storage is write-through and durability-first: the storage layer is updated
 * BEFORE the in-memory heaps are mutated, so a crash can never leave the
 * database claiming an item was removed while memory still holds it. On
 * open() the heaps are rebuilt from storage with Floyd's O(n) heapify.
 *
 * The database is a *log of the queue's state*, not the queue itself. Ordering
 * decisions are made by the heap in memory; SQL is never asked to do
 * "SELECT ... ORDER BY priority LIMIT 1" on the hot path.
 *
 * @module persistent-priority-queue
 */

const DEFAULT_QUEUE_NAME = 'default';

/* ========================================================================== *
 * Errors
 * ========================================================================== */

class PriorityQueueError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PriorityQueueError';
  }
}

/** Thrown by update()/get-style operations when an id is not in the queue. */
class ItemNotFoundError extends PriorityQueueError {
  constructor(id) {
    super(`No item with id "${id}" exists in the queue`);
    this.name = 'ItemNotFoundError';
    this.id = id;
  }
}

/** Thrown by insert() when an explicit id collides with a live item. */
class DuplicateIdError extends PriorityQueueError {
  constructor(id) {
    super(`An item with id "${id}" already exists in the queue`);
    this.name = 'DuplicateIdError';
    this.id = id;
  }
}

/* ========================================================================== *
 * Comparators
 * ========================================================================== */

/**
 * Min ordering: lowest priority first. Ties are broken by insertion sequence
 * so that items of equal priority come out FIFO (a "stable" priority queue).
 */
function compareMin(a, b) {
  if (a.priority < b.priority) return -1;
  if (a.priority > b.priority) return 1;
  if (a.seq < b.seq) return -1;
  if (a.seq > b.seq) return 1;
  return 0;
}

/**
 * Max ordering: highest priority first. Ties are ALSO broken by ascending
 * insertion sequence (not descending) so that equal-priority items are FIFO
 * from both ends of the queue.
 */
function compareMax(a, b) {
  if (a.priority > b.priority) return -1;
  if (a.priority < b.priority) return 1;
  if (a.seq < b.seq) return -1;
  if (a.seq > b.seq) return 1;
  return 0;
}

/* ========================================================================== *
 * IndexedHeap - array-based binary heap with an id -> index map
 * ========================================================================== */

/**
 * A binary heap stored in a flat array, where for the node at index `i`:
 *
 *      parent(i) = (i - 1) >> 1
 *      left(i)   = 2i + 1
 *      right(i)  = 2i + 2
 *
 * The `pos` map is maintained on every swap so any element can be located in
 * O(1) and then repaired in O(log n).
 */
class IndexedHeap {
  /**
   * @param {(a: object, b: object) => number} compare Returns < 0 when `a`
   *        should sit closer to the root than `b`.
   */
  constructor(compare) {
    this.compare = compare;
    /** @type {object[]} the heap array */
    this.items = [];
    /** @type {Map<string, number>} id -> index into `items` */
    this.pos = new Map();
  }

  get size() {
    return this.items.length;
  }

  isEmpty() {
    return this.items.length === 0;
  }

  /** @returns {object|undefined} the root node without removing it. O(1) */
  peek() {
    return this.items.length > 0 ? this.items[0] : undefined;
  }

  has(id) {
    return this.pos.has(id);
  }

  /** Insert a node. O(log n) */
  push(node) {
    if (this.pos.has(node.id)) {
      throw new DuplicateIdError(node.id);
    }
    const i = this.items.length;
    this.items.push(node);
    this.pos.set(node.id, i);
    this._siftUp(i);
  }

  /** Remove and return the root. O(log n) */
  pop() {
    const n = this.items.length;
    if (n === 0) return undefined;

    const root = this.items[0];
    const last = this.items.pop();
    this.pos.delete(root.id);

    if (n > 1) {
      this.items[0] = last;
      this.pos.set(last.id, 0);
      this._siftDown(0);
    }
    return root;
  }

  /** Remove an arbitrary node by id. O(log n) thanks to `pos`. */
  remove(id) {
    const i = this.pos.get(id);
    if (i === undefined) return undefined;

    const node = this.items[i];
    const last = this.items.pop();
    this.pos.delete(id);

    // If the removed node was not the final slot, move the tail into the hole
    // and let it settle in whichever direction it needs to go.
    if (i < this.items.length) {
      this.items[i] = last;
      this.pos.set(last.id, i);
      this._restore(i);
    }
    return node;
  }

  /**
   * Repair the heap after a node's ordering key changed in place.
   * O(log n). Returns false if the id is not present.
   */
  reheapify(id) {
    const i = this.pos.get(id);
    if (i === undefined) return false;
    this._restore(i);
    return true;
  }

  /** Build a heap from an unordered array in O(n) (Floyd's algorithm). */
  heapify(nodes) {
    this.items = nodes.slice();
    this.pos.clear();
    for (let i = 0; i < this.items.length; i++) {
      this.pos.set(this.items[i].id, i);
    }
    for (let i = (this.items.length >> 1) - 1; i >= 0; i--) {
      this._siftDown(i);
    }
  }

  clear() {
    this.items = [];
    this.pos.clear();
  }

  /** Nodes in full priority order, without disturbing this heap. O(n log n) */
  toSortedArray() {
    return this.items.slice().sort(this.compare);
  }

  /* ---------------------------- internals ------------------------------- */

  _restore(i) {
    // A displaced element can only need to travel in one direction; try up
    // first and only sift down if it did not move.
    if (this._siftUp(i) === i) this._siftDown(i);
  }

  _swap(i, j) {
    const a = this.items[i];
    const b = this.items[j];
    this.items[i] = b;
    this.items[j] = a;
    this.pos.set(b.id, i);
    this.pos.set(a.id, j);
  }

  _siftUp(i) {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.compare(this.items[i], this.items[parent]) >= 0) break;
      this._swap(i, parent);
      i = parent;
    }
    return i;
  }

  _siftDown(i) {
    const n = this.items.length;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let best = i;

      if (left < n && this.compare(this.items[left], this.items[best]) < 0) {
        best = left;
      }
      if (right < n && this.compare(this.items[right], this.items[best]) < 0) {
        best = right;
      }
      if (best === i) return i;

      this._swap(i, best);
      i = best;
    }
  }

  /**
   * Assert the heap property and the integrity of the index map.
   * Used by the test-suite; O(n).
   */
  validate() {
    if (this.pos.size !== this.items.length) {
      throw new PriorityQueueError(
        `index map size ${this.pos.size} != heap size ${this.items.length}`
      );
    }
    for (let i = 0; i < this.items.length; i++) {
      const node = this.items[i];
      if (this.pos.get(node.id) !== i) {
        throw new PriorityQueueError(`index map is stale for id "${node.id}"`);
      }
      const parent = (i - 1) >> 1;
      if (i > 0 && this.compare(this.items[parent], node) > 0) {
        throw new PriorityQueueError(`heap property violated at index ${i}`);
      }
    }
    return true;
  }
}

/* ========================================================================== *
 * PriorityQueue
 * ========================================================================== */

/** Strip internal bookkeeping before handing an item back to the caller. */
function toPublic(node) {
  if (!node) return undefined;
  return { id: node.id, priority: node.priority, value: node.value };
}

function assertValidPriority(priority) {
  if (typeof priority !== 'number' || !Number.isFinite(priority)) {
    throw new PriorityQueueError(
      `priority must be a finite number, received ${JSON.stringify(priority)}`
    );
  }
}

/**
 * A durable priority queue.
 *
 * Mutating operations (`insert`, `extract_min`, `extract_max`, `update`,
 * `delete`, `clear`) are async because they write to storage first.
 * Read-only operations (`peek`, `is_empty`, `size`, `has`, `get`) are
 * synchronous - they only touch memory. `await` on them is harmless.
 */
class PriorityQueue {
  /**
   * Prefer {@link PriorityQueue.open}, which also initialises storage and
   * rehydrates previously persisted items.
   *
   * @param {object}  [options]
   * @param {object}  [options.store] storage adapter (see storage.js)
   * @param {string}  [options.name]  logical queue name (namespaces rows)
   */
  constructor(options = {}) {
    const { store = null, name = DEFAULT_QUEUE_NAME } = options;

    this.name = name;
    this.store = store;

    /** @type {Map<string, object>} id -> node ({id, priority, value, seq}) */
    this.nodes = new Map();
    this.minHeap = new IndexedHeap(compareMin);
    this.maxHeap = new IndexedHeap(compareMax);

    this._seq = 0;        // monotonic counter used for FIFO tie-breaking
    this._autoId = 0;     // counter used when the caller supplies no id
    this._loaded = false;
    this._closed = false;

    // Every mutating operation contains an `await` (the durable write), and an
    // await is a yield point: a caller that fires two operations without
    // awaiting them could otherwise interleave two half-applied mutations and
    // leave the heaps disagreeing with the id map. Serialising them here makes
    // each operation atomic with respect to the others.
    this._lock = Promise.resolve();
  }

  /**
   * Create a queue and rehydrate it from storage.
   *
   * @param {object} [options]
   * @param {object} [options.store]    a ready-made storage adapter
   * @param {string} [options.storage]  'postgres' | 'file' | 'memory'
   * @param {string} [options.name]     logical queue name
   * @param {...*}   [options.*]        forwarded to the storage adapter
   * @returns {Promise<PriorityQueue>}
   */
  static async open(options = {}) {
    // Lazy require keeps module.js usable as a pure in-memory structure even
    // if the storage adapters' optional dependencies are unavailable.
    const { createStore } = require('./storage');

    const name = options.name || DEFAULT_QUEUE_NAME;
    const store = options.store || createStore({ ...options, name });

    const queue = new PriorityQueue({ store, name });
    await queue.load();
    return queue;
  }

  /* ----------------------------- lifecycle ------------------------------ */

  /** Initialise storage and rebuild both heaps from the persisted rows. */
  async load() {
    if (!this.store) {
      this._loaded = true;
      return this;
    }

    if (typeof this.store.init === 'function') {
      await this.store.init();
    }

    const rows = await this.store.load();

    this.nodes.clear();
    const nodes = [];
    let maxSeq = 0;
    let maxAutoId = 0;

    for (const row of rows) {
      const node = {
        id: String(row.id),
        priority: Number(row.priority),
        value: row.value === undefined ? null : row.value,
        seq: Number(row.seq),
      };
      this.nodes.set(node.id, node);
      nodes.push(node);

      if (node.seq > maxSeq) maxSeq = node.seq;

      // Recover the auto-id counter so regenerated ids cannot collide with
      // ids that were auto-generated before the restart.
      const auto = /^item-(\d+)$/.exec(node.id);
      if (auto) {
        const n = Number(auto[1]);
        if (n > maxAutoId) maxAutoId = n;
      }
    }

    this.minHeap.heapify(nodes);
    this.maxHeap.heapify(nodes);

    this._seq = maxSeq;
    this._autoId = maxAutoId;
    this._loaded = true;
    return this;
  }

  /** Flush and release storage resources (DB pool / file handle). */
  async close() {
    if (this.store && typeof this.store.close === 'function') {
      await this.store.close();
    }
    this._closed = true;
  }

  /* ------------------------------- reads -------------------------------- */

  /** @returns {boolean} true when the queue holds no items. O(1) */
  is_empty() {
    return this.nodes.size === 0;
  }

  /** Number of items currently in the queue. O(1) */
  get size() {
    return this.nodes.size;
  }

  /**
   * Look at the next item without removing it. O(1)
   *
   * @param {'min'|'max'} [mode='min'] which end of the queue to inspect
   * @returns {{id: string, priority: number, value: *}|undefined}
   */
  peek(mode = 'min') {
    const m = String(mode).toLowerCase();
    if (m === 'min') return toPublic(this.minHeap.peek());
    if (m === 'max') return toPublic(this.maxHeap.peek());
    throw new PriorityQueueError(`peek(mode) must be "min" or "max", got "${mode}"`);
  }

  peek_min() {
    return this.peek('min');
  }

  peek_max() {
    return this.peek('max');
  }

  /** True when `id` is in the queue. O(1) */
  has(id) {
    return this.nodes.has(String(id));
  }

  /** Fetch an item by id without removing it. O(1) */
  get(id) {
    return toPublic(this.nodes.get(String(id)));
  }

  /**
   * Snapshot of every item.
   *
   * @param {object} [options]
   * @param {'min'|'max'|'none'} [options.order='min'] sort order of the result
   * @returns {Array<{id: string, priority: number, value: *}>}
   */
  toArray(options = {}) {
    const order = options.order || 'min';
    if (order === 'none') {
      return this.minHeap.items.map(toPublic);
    }
    const heap = order === 'max' ? this.maxHeap : this.minHeap;
    return heap.toSortedArray().map(toPublic);
  }

  /* ------------------------------ mutations ----------------------------- */

  /**
   * Insert an item. O(log n) + one durable write.
   *
   * Accepts either positional or object form:
   *      await pq.insert(5, 'backup job');
   *      await pq.insert(5, 'backup job', 'job-42');
   *      await pq.insert({ priority: 5, value: 'backup job', id: 'job-42' });
   *
   * @returns {Promise<{id: string, priority: number, value: *}>}
   */
  async insert(priority, value = null, id = undefined) {
    if (priority !== null && typeof priority === 'object' && !Array.isArray(priority)) {
      const spec = priority;
      return this._insert(spec.priority, spec.value === undefined ? null : spec.value, spec.id);
    }
    return this._insert(priority, value, id);
  }

  async _insert(priority, value, id) {
    this._assertOpen();
    assertValidPriority(priority);

    return this._withLock(async () => {
      const key = id === undefined || id === null ? this._nextAutoId() : String(id);
      if (this.nodes.has(key)) throw new DuplicateIdError(key);

      const node = {
        id: key,
        priority,
        value: value === undefined ? null : value,
        seq: ++this._seq,
      };

      // Durability first: if the write throws, memory is left untouched.
      await this._persist(node);

      this.nodes.set(node.id, node);
      this.minHeap.push(node);
      this.maxHeap.push(node);

      return toPublic(node);
    });
  }

  /**
   * Remove and return the item with the LOWEST priority. O(log n)
   * @returns {Promise<{id, priority, value}|undefined>} undefined when empty
   */
  async extract_min() {
    return this._extract('min');
  }

  /**
   * Remove and return the item with the HIGHEST priority. O(log n)
   * @returns {Promise<{id, priority, value}|undefined>} undefined when empty
   */
  async extract_max() {
    return this._extract('max');
  }

  async _extract(mode) {
    this._assertOpen();

    return this._withLock(async () => {
      const heap = mode === 'max' ? this.maxHeap : this.minHeap;
      const other = mode === 'max' ? this.minHeap : this.maxHeap;

      const node = heap.peek();
      if (!node) return undefined;

      await this._forget(node.id);

      heap.pop();
      other.remove(node.id);
      this.nodes.delete(node.id);

      return toPublic(node);
    });
  }

  /**
   * Change an item's priority and/or value in place. O(log n)
   *
   *      await pq.update('job-42', { priority: 1 });
   *      await pq.update('job-42', { value: {...} });
   *      await pq.update('job-42', 1);           // priority shorthand
   *
   * @param {string} id
   * @param {{priority?: number, value?: *}|number} changes
   * @throws {ItemNotFoundError} when `id` is not in the queue
   * @returns {Promise<{id, priority, value}>} the updated item
   */
  async update(id, changes) {
    this._assertOpen();

    const key = String(id);
    const patch = typeof changes === 'number' ? { priority: changes } : (changes || {});
    const hasPriority = Object.prototype.hasOwnProperty.call(patch, 'priority');
    const hasValue = Object.prototype.hasOwnProperty.call(patch, 'value');

    if (!hasPriority && !hasValue) {
      throw new PriorityQueueError('update() requires a "priority" and/or "value" field');
    }
    if (hasPriority) assertValidPriority(patch.priority);

    return this._withLock(async () => {
      const node = this.nodes.get(key);
      if (!node) throw new ItemNotFoundError(key);

      const nextPriority = hasPriority ? patch.priority : node.priority;
      const nextValue = hasValue ? (patch.value === undefined ? null : patch.value) : node.value;

      // Persist the new state before touching the heaps.
      await this._persist({ ...node, priority: nextPriority, value: nextValue });

      const priorityChanged = nextPriority !== node.priority;
      node.priority = nextPriority;
      node.value = nextValue;

      // Only the ordering key requires heap repair; a value-only edit does not.
      if (priorityChanged) {
        this.minHeap.reheapify(key);
        this.maxHeap.reheapify(key);
      }

      return toPublic(node);
    });
  }

  /**
   * Remove an arbitrary item by id. O(log n)
   *
   * @param {string} id
   * @returns {Promise<{id, priority, value}|undefined>} the removed item, or
   *          undefined when no such id exists.
   */
  async delete(id) {
    this._assertOpen();

    const key = String(id);
    return this._withLock(async () => {
      const node = this.nodes.get(key);
      if (!node) return undefined;

      await this._forget(key);

      this.minHeap.remove(key);
      this.maxHeap.remove(key);
      this.nodes.delete(key);

      return toPublic(node);
    });
  }

  /** Remove every item from the queue and from storage. */
  async clear() {
    this._assertOpen();

    return this._withLock(async () => {
      if (this.store) await this.store.clear();

      this.nodes.clear();
      this.minHeap.clear();
      this.maxHeap.clear();
      return this;
    });
  }

  /**
   * Convenience: repeatedly extract until the queue is empty.
   * @param {'min'|'max'} [mode='min']
   */
  async drain(mode = 'min') {
    const out = [];
    for (;;) {
      const item = await this._extract(mode === 'max' ? 'max' : 'min');
      if (!item) break;
      out.push(item);
    }
    return out;
  }

  /* ------------------------------ internals ----------------------------- */

  _nextAutoId() {
    let candidate;
    do {
      candidate = `item-${++this._autoId}`;
    } while (this.nodes.has(candidate));
    return candidate;
  }

  async _persist(node) {
    if (!this.store) return;
    await this.store.put({
      id: node.id,
      priority: node.priority,
      value: node.value,
      seq: node.seq,
    });
  }

  async _forget(id) {
    if (!this.store) return;
    await this.store.remove(id);
  }

  /**
   * Run `task` after every previously queued mutation, serially, so that no two
   * mutations can interleave across their await points.
   *
   * Callers of the mutating methods always receive a promise - argument
   * validation rejects rather than throwing synchronously - so a single
   * `.catch()` handles every failure mode.
   *
   * `drain()` is deliberately not locked: it calls the locked `_extract()`
   * repeatedly, so nothing ever waits on a lock it is already holding.
   */
  _withLock(task) {
    // `this._lock` is always stored in its caught form, so one failed operation
    // cannot wedge the queue for every operation behind it.
    const next = this._lock.then(() => task());
    this._lock = next.catch(() => {});
    return next; // the caller still sees its own task's rejection
  }

  _assertOpen() {
    if (this._closed) {
      throw new PriorityQueueError('This priority queue has been closed');
    }
  }

  /** Test hook: assert both heaps and the id map are mutually consistent. */
  _validate() {
    this.minHeap.validate();
    this.maxHeap.validate();
    if (this.minHeap.size !== this.nodes.size || this.maxHeap.size !== this.nodes.size) {
      throw new PriorityQueueError('heap sizes diverged from the id map');
    }
    for (const id of this.nodes.keys()) {
      if (!this.minHeap.has(id) || !this.maxHeap.has(id)) {
        throw new PriorityQueueError(`id "${id}" is missing from a heap`);
      }
    }
    return true;
  }
}

/* ------------------------------------------------------------------------- *
 * snake_case is the assignment's API; these aliases make the class idiomatic
 * for JavaScript callers too.
 * ------------------------------------------------------------------------- */
PriorityQueue.prototype.extractMin = PriorityQueue.prototype.extract_min;
PriorityQueue.prototype.extractMax = PriorityQueue.prototype.extract_max;
PriorityQueue.prototype.isEmpty = PriorityQueue.prototype.is_empty;
PriorityQueue.prototype.peekMin = PriorityQueue.prototype.peek_min;
PriorityQueue.prototype.peekMax = PriorityQueue.prototype.peek_max;

module.exports = {
  PriorityQueue,
  IndexedHeap,
  open: (options) => PriorityQueue.open(options),
  PriorityQueueError,
  ItemNotFoundError,
  DuplicateIdError,
  compareMin,
  compareMax,
};
