'use strict';

/**
 * test.js - test-suite for the persistent priority queue.
 *
 *      npm test                  (uses the in-memory + file stores)
 *      DATABASE_URL=... npm test (additionally exercises PostgreSQL)
 *
 * Uses Node's built-in test runner, so there are no test dependencies.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const { PriorityQueue, IndexedHeap, ItemNotFoundError, DuplicateIdError } = require('./module');
const { MemoryStore } = require('./storage');
const { FileStore } = require('./file-store');

/* --------------------------------------------------------------------------
 * helpers
 * ------------------------------------------------------------------------ */

/** A queue with no durability, for behavioural tests. */
async function memQueue() {
  return PriorityQueue.open({ store: new MemoryStore() });
}

async function tempDir(label) {
  return fsp.mkdtemp(path.join(os.tmpdir(), `pq-${label}-`));
}

/**
 * A deliberately naive reference priority queue: an unsorted array scanned
 * linearly. Obviously correct, hopelessly slow - exactly what you want to
 * check a clever implementation against.
 */
class ReferenceQueue {
  constructor() {
    this.items = [];
    this.seq = 0;
  }

  insert(id, priority, value) {
    this.items.push({ id, priority, value, seq: ++this.seq });
  }

  _pick(cmp) {
    if (this.items.length === 0) return undefined;
    let best = 0;
    for (let i = 1; i < this.items.length; i++) {
      if (cmp(this.items[i], this.items[best]) < 0) best = i;
    }
    return best;
  }

  _take(index) {
    if (index === undefined) return undefined;
    const [item] = this.items.splice(index, 1);
    return item;
  }

  extractMin() {
    return this._take(
      this._pick((a, b) => a.priority - b.priority || a.seq - b.seq)
    );
  }

  extractMax() {
    return this._take(
      this._pick((a, b) => b.priority - a.priority || a.seq - b.seq)
    );
  }

  update(id, priority) {
    const item = this.items.find((it) => it.id === id);
    if (item) item.priority = priority;
    return Boolean(item);
  }

  delete(id) {
    const i = this.items.findIndex((it) => it.id === id);
    if (i === -1) return false;
    this.items.splice(i, 1);
    return true;
  }

  get size() {
    return this.items.length;
  }
}

/** Deterministic PRNG (mulberry32) so a failing property test is reproducible. */
function makeRandom(seed) {
  let a = seed >>> 0;
  return function random() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* --------------------------------------------------------------------------
 * IndexedHeap
 * ------------------------------------------------------------------------ */

test('IndexedHeap maintains the heap property and index map', async (t) => {
  await t.test('push/pop returns items in order', () => {
    const heap = new IndexedHeap((a, b) => a.priority - b.priority);
    const priorities = [7, 3, 9, 1, 4, 1, 8, 2];
    priorities.forEach((p, i) => heap.push({ id: `n${i}`, priority: p }));
    heap.validate();

    const out = [];
    while (!heap.isEmpty()) {
      out.push(heap.pop().priority);
      heap.validate();
    }
    assert.deepEqual(out, [...priorities].sort((a, b) => a - b));
  });

  await t.test('remove() takes an arbitrary element out', () => {
    const heap = new IndexedHeap((a, b) => a.priority - b.priority);
    for (let i = 0; i < 20; i++) heap.push({ id: `n${i}`, priority: (i * 7) % 20 });

    assert.equal(heap.remove('n5').id, 'n5');
    assert.equal(heap.remove('n5'), undefined, 'removing twice is a no-op');
    assert.equal(heap.has('n5'), false);
    assert.equal(heap.size, 19);
    heap.validate();
  });

  await t.test('reheapify() repairs an in-place key change', () => {
    const heap = new IndexedHeap((a, b) => a.priority - b.priority);
    const nodes = [];
    for (let i = 0; i < 15; i++) {
      const node = { id: `n${i}`, priority: i * 2 };
      nodes.push(node);
      heap.push(node);
    }

    nodes[14].priority = -100; // now violates the heap property upwards
    heap.reheapify('n14');
    heap.validate();
    assert.equal(heap.peek().id, 'n14');

    nodes[14].priority = 1000; // ... and now downwards
    heap.reheapify('n14');
    heap.validate();
    assert.equal(heap.peek().id, 'n0');
  });

  await t.test('heapify() builds a valid heap in one pass', () => {
    const heap = new IndexedHeap((a, b) => a.priority - b.priority);
    const nodes = Array.from({ length: 50 }, (_, i) => ({
      id: `n${i}`,
      priority: (i * 37) % 50,
    }));
    heap.heapify(nodes);
    heap.validate();
    assert.equal(heap.size, 50);
    assert.equal(heap.peek().priority, 0);
  });
});

/* --------------------------------------------------------------------------
 * Core operations
 * ------------------------------------------------------------------------ */

test('core priority queue operations', async (t) => {
  await t.test('is_empty reflects the queue state', async () => {
    const pq = await memQueue();
    assert.equal(pq.is_empty(), true);
    await pq.insert(1, 'a');
    assert.equal(pq.is_empty(), false);
    await pq.extract_min();
    assert.equal(pq.is_empty(), true);
  });

  await t.test('insert returns the stored item and auto-generates ids', async () => {
    const pq = await memQueue();
    const a = await pq.insert(5, 'five');
    const b = await pq.insert(2, 'two', 'custom-id');

    assert.equal(a.priority, 5);
    assert.equal(a.value, 'five');
    assert.ok(a.id, 'an id was generated');
    assert.equal(b.id, 'custom-id');
    assert.equal(pq.size, 2);
    pq._validate();
  });

  await t.test('insert accepts the object form', async () => {
    const pq = await memQueue();
    const item = await pq.insert({ id: 'x', priority: 3, value: { n: 1 } });
    assert.deepEqual(item, { id: 'x', priority: 3, value: { n: 1 } });
  });

  await t.test('duplicate ids are rejected', async () => {
    const pq = await memQueue();
    await pq.insert(1, 'a', 'dup');
    await assert.rejects(() => pq.insert(2, 'b', 'dup'), DuplicateIdError);
    assert.equal(pq.size, 1);
  });

  await t.test('non-numeric priorities are rejected', async () => {
    const pq = await memQueue();
    await assert.rejects(() => pq.insert('high', 'a'), /finite number/);
    await assert.rejects(() => pq.insert(NaN, 'a'), /finite number/);
    await assert.rejects(() => pq.insert(Infinity, 'a'), /finite number/);
  });

  await t.test('extract_min and extract_max walk in from both ends', async () => {
    const pq = await memQueue();
    for (const p of [5, 1, 9, 3, 7]) await pq.insert(p, `p${p}`);

    assert.equal((await pq.extract_min()).priority, 1);
    assert.equal((await pq.extract_max()).priority, 9);
    assert.equal((await pq.extract_min()).priority, 3);
    assert.equal((await pq.extract_max()).priority, 7);
    assert.equal((await pq.extract_min()).priority, 5);
    assert.equal(await pq.extract_min(), undefined);
    assert.equal(await pq.extract_max(), undefined);
    assert.equal(pq.is_empty(), true);
    pq._validate();
  });

  await t.test('equal priorities come out FIFO from both ends', async () => {
    const pq = await memQueue();
    await pq.insert(1, 'first', 'a');
    await pq.insert(1, 'second', 'b');
    await pq.insert(1, 'third', 'c');

    assert.equal((await pq.extract_min()).id, 'a');
    assert.equal((await pq.extract_max()).id, 'b');
    assert.equal((await pq.extract_min()).id, 'c');
  });

  await t.test('peek does not remove, and reads both ends', async () => {
    const pq = await memQueue();
    assert.equal(pq.peek(), undefined);
    assert.equal(pq.peek('max'), undefined);

    await pq.insert(4, 'mid');
    await pq.insert(1, 'low');
    await pq.insert(9, 'high');

    assert.equal(pq.peek().value, 'low');
    assert.equal(pq.peek('min').value, 'low');
    assert.equal(pq.peek('max').value, 'high');
    assert.equal(pq.peek_min().value, 'low');
    assert.equal(pq.peek_max().value, 'high');
    assert.equal(pq.size, 3, 'peek left the queue untouched');
    assert.throws(() => pq.peek('sideways'), /"min" or "max"/);
  });

  await t.test('update re-orders the queue', async () => {
    const pq = await memQueue();
    await pq.insert(10, 'a', 'a');
    await pq.insert(20, 'b', 'b');
    await pq.insert(30, 'c', 'c');
    assert.equal(pq.peek().id, 'a');

    await pq.update('c', { priority: 1 });   // c becomes the minimum
    assert.equal(pq.peek().id, 'c');
    pq._validate();

    await pq.update('a', 99);                // numeric shorthand -> new maximum
    assert.equal(pq.peek('max').id, 'a');
    pq._validate();

    const updated = await pq.update('b', { value: 'B!' });
    assert.equal(updated.value, 'B!');
    assert.equal(updated.priority, 20, 'value-only update keeps the priority');

    await assert.rejects(() => pq.update('nope', 1), ItemNotFoundError);
    await assert.rejects(() => pq.update('a', {}), /priority.*value/);
  });

  await t.test('delete removes an arbitrary item', async () => {
    const pq = await memQueue();
    for (let i = 0; i < 10; i++) await pq.insert(i, `v${i}`, `id${i}`);

    const removed = await pq.delete('id5');
    assert.equal(removed.id, 'id5');
    assert.equal(pq.has('id5'), false);
    assert.equal(pq.size, 9);
    pq._validate();

    assert.equal(await pq.delete('id5'), undefined, 'deleting twice is a no-op');
    assert.equal(await pq.delete('never-existed'), undefined);

    // Deleting the current minimum must promote the next one.
    await pq.delete('id0');
    assert.equal(pq.peek().id, 'id1');
    pq._validate();
  });

  await t.test('get/has/toArray/clear/drain behave', async () => {
    const pq = await memQueue();
    await pq.insert(3, 'c', 'c');
    await pq.insert(1, 'a', 'a');
    await pq.insert(2, 'b', 'b');

    assert.equal(pq.has('a'), true);
    assert.equal(pq.get('a').value, 'a');
    assert.equal(pq.get('zzz'), undefined);

    assert.deepEqual(pq.toArray().map((i) => i.id), ['a', 'b', 'c']);
    assert.deepEqual(pq.toArray({ order: 'max' }).map((i) => i.id), ['c', 'b', 'a']);
    assert.equal(pq.toArray({ order: 'none' }).length, 3);

    const drained = await pq.drain();
    assert.deepEqual(drained.map((i) => i.id), ['a', 'b', 'c']);
    assert.equal(pq.is_empty(), true);

    await pq.insert(1, 'x');
    await pq.clear();
    assert.equal(pq.is_empty(), true);
    pq._validate();
  });

  await t.test('negative and fractional priorities are ordered correctly', async () => {
    const pq = await memQueue();
    for (const p of [0, -5, 2.5, -0.5, 100]) await pq.insert(p, String(p));
    assert.deepEqual(
      (await pq.drain()).map((i) => i.priority),
      [-5, -0.5, 0, 2.5, 100]
    );
  });

  await t.test('snake_case and camelCase aliases are the same methods', async () => {
    const pq = await memQueue();
    await pq.insert(1, 'a');
    assert.equal(pq.isEmpty(), pq.is_empty());
    assert.equal((await pq.extractMin()).value, 'a');
    assert.equal(await pq.extractMax(), undefined);
  });
});

/* --------------------------------------------------------------------------
 * Concurrency: mutations must not interleave across their await points
 * ------------------------------------------------------------------------ */

test('concurrent unawaited mutations stay consistent', async (t) => {
  await t.test('parallel inserts all land exactly once', async () => {
    const pq = await memQueue();

    // Fired together, resolved together: every one contains an await on the
    // durable write, so without serialisation they would interleave.
    await Promise.all(
      Array.from({ length: 200 }, (_, i) => pq.insert(200 - i, `v${i}`, `id${i}`))
    );

    assert.equal(pq.size, 200);
    pq._validate();
    assert.equal(pq.peek().id, 'id199', 'lowest priority is at the min root');
    assert.equal(pq.peek('max').id, 'id0');
  });

  await t.test('a duplicate id racing an insert loses cleanly', async () => {
    const pq = await memQueue();

    const results = await Promise.allSettled([
      pq.insert(1, 'first', 'racy'),
      pq.insert(2, 'second', 'racy'),
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    assert.equal(ok.length, 1, 'exactly one insert won');
    assert.equal(failed.length, 1, 'the other was rejected');
    assert.ok(failed[0].reason instanceof DuplicateIdError);
    assert.equal(pq.size, 1);
    pq._validate();
  });

  await t.test('interleaved mixed mutations leave the heaps consistent', async () => {
    const pq = await memQueue();
    for (let i = 0; i < 100; i++) await pq.insert(i, `v${i}`, `m${i}`);

    await Promise.all([
      ...Array.from({ length: 25 }, (_, i) => pq.update(`m${i}`, { priority: 1000 + i })),
      ...Array.from({ length: 25 }, (_, i) => pq.delete(`m${i + 25}`)),
      ...Array.from({ length: 25 }, (_, i) => pq.insert(-i, `new${i}`, `n${i}`)),
      ...Array.from({ length: 10 }, () => pq.extract_min()),
    ]);

    pq._validate();
    assert.equal(pq.size, 100 - 25 + 25 - 10);

    // Whatever survived must still drain in non-decreasing priority order.
    const drained = await pq.drain();
    for (let i = 1; i < drained.length; i++) {
      assert.ok(
        drained[i].priority >= drained[i - 1].priority,
        `drain order broke at index ${i}`
      );
    }
  });

  await t.test('a failed mutation does not wedge the queue', async () => {
    const store = new MemoryStore();
    const pq = await PriorityQueue.open({ store });

    let failNext = true;
    const realPut = store.put.bind(store);
    store.put = async (item) => {
      if (failNext) {
        failNext = false;
        throw new Error('simulated storage failure');
      }
      return realPut(item);
    };

    await assert.rejects(() => pq.insert(1, 'doomed', 'x'), /simulated storage failure/);
    assert.equal(pq.size, 0, 'the failed write left memory untouched');

    // The lock must still be usable afterwards.
    await pq.insert(2, 'fine', 'y');
    assert.equal(pq.size, 1);
    assert.equal(pq.peek().id, 'y');
    pq._validate();
  });
});

/* --------------------------------------------------------------------------
 * Randomised property test vs. a naive reference implementation
 * ------------------------------------------------------------------------ */

test('randomised operations agree with a naive reference implementation', async () => {
  const SEED = 20260820;
  const OPERATIONS = 4000;
  const random = makeRandom(SEED);

  const pq = await memQueue();
  const ref = new ReferenceQueue();
  const live = [];          // ids currently in both queues
  let counter = 0;

  const pickLiveId = () => live[Math.floor(random() * live.length)];
  const forget = (id) => {
    const i = live.indexOf(id);
    if (i !== -1) live.splice(i, 1);
  };

  for (let step = 0; step < OPERATIONS; step++) {
    const roll = random();

    if (roll < 0.45 || live.length === 0) {
      const id = `k${counter++}`;
      // A small priority range guarantees plenty of ties to stress tie-breaking.
      const priority = Math.floor(random() * 40) - 20;
      await pq.insert(priority, { id }, id);
      ref.insert(id, priority, { id });
      live.push(id);
    } else if (roll < 0.62) {
      const got = await pq.extract_min();
      const want = ref.extractMin();
      assert.equal(got.id, want.id, `extract_min mismatch at step ${step}`);
      assert.equal(got.priority, want.priority);
      forget(got.id);
    } else if (roll < 0.79) {
      const got = await pq.extract_max();
      const want = ref.extractMax();
      assert.equal(got.id, want.id, `extract_max mismatch at step ${step}`);
      assert.equal(got.priority, want.priority);
      forget(got.id);
    } else if (roll < 0.92) {
      const id = pickLiveId();
      const priority = Math.floor(random() * 40) - 20;
      await pq.update(id, { priority });
      ref.update(id, priority);
    } else {
      const id = pickLiveId();
      await pq.delete(id);
      ref.delete(id);
      forget(id);
    }

    assert.equal(pq.size, ref.size, `size mismatch at step ${step}`);

    // Full structural audit periodically - too slow to run every iteration.
    if (step % 250 === 0) pq._validate();
  }

  pq._validate();

  // Whatever survived must drain in exactly the same order.
  const mine = (await pq.drain()).map((i) => i.id);
  const theirs = [];
  for (;;) {
    const item = ref.extractMin();
    if (!item) break;
    theirs.push(item.id);
  }
  assert.deepEqual(mine, theirs, 'final drain order diverged');
});

/* --------------------------------------------------------------------------
 * File-based persistence
 * ------------------------------------------------------------------------ */

test('file storage persists across restarts', async (t) => {
  const dir = await tempDir('file');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  await t.test('state survives a close/reopen cycle', async () => {
    const options = { storage: 'file', dir, name: 'jobs' };

    const first = await PriorityQueue.open(options);
    await first.insert(5, { task: 'email' }, 'job-a');
    await first.insert(1, { task: 'backup' }, 'job-b');
    await first.insert(9, { task: 'report' }, 'job-c');
    await first.update('job-c', { priority: 3 });
    await first.delete('job-a');
    await first.close();

    const second = await PriorityQueue.open(options);
    assert.equal(second.size, 2);
    second._validate();
    assert.equal(second.peek().id, 'job-b');
    assert.deepEqual(second.get('job-c'), {
      id: 'job-c',
      priority: 3,
      value: { task: 'report' },
    });
    assert.deepEqual((await second.drain()).map((i) => i.id), ['job-b', 'job-c']);
    await second.close();

    const third = await PriorityQueue.open(options);
    assert.equal(third.is_empty(), true, 'extractions were persisted too');
    await third.close();
  });

  await t.test('auto-generated ids do not collide after a restart', async () => {
    const options = { storage: 'file', dir, name: 'autoid' };

    const first = await PriorityQueue.open(options);
    const a = await first.insert(1, 'a');
    const b = await first.insert(2, 'b');
    await first.close();

    const second = await PriorityQueue.open(options);
    const c = await second.insert(3, 'c');
    assert.notEqual(c.id, a.id);
    assert.notEqual(c.id, b.id);
    assert.equal(second.size, 3);
    await second.close();
  });

  await t.test('FIFO tie-breaking survives a restart', async () => {
    const options = { storage: 'file', dir, name: 'ties' };

    const first = await PriorityQueue.open(options);
    for (const id of ['t1', 't2', 't3']) await first.insert(7, id, id);
    await first.close();

    const second = await PriorityQueue.open(options);
    assert.deepEqual((await second.drain()).map((i) => i.id), ['t1', 't2', 't3']);
    await second.close();
  });

  await t.test('all JSON value shapes round-trip', async () => {
    const options = { storage: 'file', dir, name: 'values' };
    const samples = [
      ['str', 'hello'],
      ['num', 42],
      ['bool', true],
      ['null', null],
      ['arr', [1, 'two', { three: 3 }]],
      ['obj', { nested: { deep: [1, 2] } }],
    ];

    const first = await PriorityQueue.open(options);
    for (const [id, value] of samples) await first.insert(1, value, id);
    await first.close();

    const second = await PriorityQueue.open(options);
    for (const [id, value] of samples) {
      assert.deepEqual(second.get(id).value, value, `value "${id}" round-tripped`);
    }
    await second.close();
  });

  await t.test('the log compacts instead of growing without bound', async () => {
    const file = path.join(dir, 'compaction.log');
    const store = new FileStore({ file, compactThreshold: 50 });
    const pq = await PriorityQueue.open({ store });

    // 400 mutations over a working set that never exceeds 10 items.
    for (let i = 0; i < 200; i++) {
      await pq.insert(i, `v${i}`, `c${i}`);
      if (i >= 10) await pq.delete(`c${i - 10}`);
    }
    assert.equal(pq.size, 10);

    const bytes = (await fsp.stat(file)).size;
    assert.ok(store.records < 100, `log compacted (${store.records} records)`);
    assert.ok(bytes < 20000, `log file stayed small (${bytes} bytes)`);

    await pq.close();

    const reopened = await PriorityQueue.open({ storage: 'file', file });
    assert.equal(reopened.size, 10, 'compaction preserved the live set');
    assert.deepEqual(reopened.peek().id, 'c190');
    await reopened.close();
  });

  await t.test('a torn trailing line is discarded on load', async () => {
    const file = path.join(dir, 'torn.log');
    const pq = await PriorityQueue.open({ storage: 'file', file });
    await pq.insert(1, 'good', 'good-1');
    await pq.insert(2, 'also good', 'good-2');
    await pq.close();

    // Simulate a crash mid-write.
    await fsp.appendFile(file, '{"op":"put","item":{"id":"tor');

    const recovered = await PriorityQueue.open({ storage: 'file', file });
    assert.equal(recovered.size, 2, 'the complete records survived');
    assert.equal(recovered.has('good-2'), true);
    await recovered.close();
  });
});

/* --------------------------------------------------------------------------
 * PostgreSQL persistence (skipped unless a database is configured)
 * ------------------------------------------------------------------------ */

const PG_CONFIGURED = Boolean(process.env.DATABASE_URL || process.env.PGDATABASE);

test('postgres storage persists across restarts', { skip: PG_CONFIGURED ? false : 'set DATABASE_URL to run PostgreSQL tests' }, async (t) => {
  const { PgStore } = require('./db');
  const table = 'pq_items_test';
  const options = { storage: 'postgres', table, name: 'pgtest' };

  t.after(async () => {
    const store = new PgStore({ table, name: 'pgtest' });
    await store.drop();
    await store.close();
  });

  await t.test('a fresh queue starts clean', async () => {
    const pq = await PriorityQueue.open(options);
    await pq.clear();
    assert.equal(pq.is_empty(), true);
    await pq.close();
  });

  await t.test('state survives a close/reopen cycle', async () => {
    const first = await PriorityQueue.open(options);
    await first.insert(5, { task: 'email' }, 'job-a');
    await first.insert(1, { task: 'backup' }, 'job-b');
    await first.insert(9, { task: 'report' }, 'job-c');
    await first.update('job-c', { priority: 3 });
    await first.delete('job-a');
    await first.close();

    const second = await PriorityQueue.open(options);
    second._validate();
    assert.equal(second.size, 2);
    assert.equal(second.peek().id, 'job-b');
    assert.equal(second.peek('max').id, 'job-c');
    assert.deepEqual(second.get('job-c').value, { task: 'report' });
    await second.clear();
    await second.close();
  });

  await t.test('JSON value shapes round-trip through jsonb', async () => {
    const pq = await PriorityQueue.open(options);
    const samples = [
      ['str', 'hello'],
      ['num', 42],
      ['bool', false],
      ['null', null],
      ['arr', [1, 'two', { three: 3 }]],
      ['obj', { nested: { deep: [1, 2] } }],
    ];
    for (const [id, value] of samples) await pq.insert(1, value, id);
    await pq.close();

    const reopened = await PriorityQueue.open(options);
    for (const [id, value] of samples) {
      assert.deepEqual(reopened.get(id).value, value, `value "${id}" round-tripped`);
    }
    await reopened.clear();
    await reopened.close();
  });

  await t.test('separate queue names do not see each other', async () => {
    const alpha = await PriorityQueue.open({ ...options, name: 'alpha' });
    const beta = await PriorityQueue.open({ ...options, name: 'beta' });

    await alpha.insert(1, 'a-item', 'shared-id');
    await beta.insert(2, 'b-item', 'shared-id');

    const alphaAgain = await PriorityQueue.open({ ...options, name: 'alpha' });
    assert.equal(alphaAgain.size, 1);
    assert.equal(alphaAgain.get('shared-id').value, 'a-item');

    await alpha.clear();
    await beta.clear();
    await alpha.close();
    await beta.close();
    await alphaAgain.close();
  });

  await t.test('a randomised workload survives a restart', async () => {
    const random = makeRandom(7);
    const pq = await PriorityQueue.open(options);
    await pq.clear();

    const expected = new Map();
    for (let i = 0; i < 120; i++) {
      const id = `r${i}`;
      const priority = Math.floor(random() * 100);
      await pq.insert(priority, { i }, id);
      expected.set(id, priority);

      if (random() < 0.3 && expected.size > 1) {
        const victim = Array.from(expected.keys())[0];
        await pq.delete(victim);
        expected.delete(victim);
      }
      if (random() < 0.3) {
        const next = Math.floor(random() * 100);
        await pq.update(id, { priority: next });
        expected.set(id, next);
      }
    }
    await pq.close();

    const reopened = await PriorityQueue.open(options);
    reopened._validate();
    assert.equal(reopened.size, expected.size);
    for (const [id, priority] of expected) {
      assert.equal(reopened.get(id).priority, priority, `priority of ${id}`);
    }

    const drained = await reopened.drain();
    const sorted = [...drained].sort((a, b) => a.priority - b.priority);
    assert.deepEqual(drained.map((i) => i.priority), sorted.map((i) => i.priority));
    await reopened.close();
  });
});
