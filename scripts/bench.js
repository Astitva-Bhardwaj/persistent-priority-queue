#!/usr/bin/env node
'use strict';

/**
 * scripts/bench.js - sanity-check that the operations really are O(log n).
 *
 *      npm run bench            (in-memory: measures the data structure)
 *      PQ_BENCH_STORAGE=file npm run bench
 *
 * The in-memory numbers are the interesting ones: per-operation cost should
 * grow like log n, i.e. roughly +1 unit of work each time n doubles - not
 * linearly. With a durable store the numbers are dominated by I/O instead.
 */

const { PriorityQueue } = require('../module');
const { MemoryStore } = require('../storage');

const STORAGE = process.env.PQ_BENCH_STORAGE || 'memory';

function makeRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function makeQueue(name) {
  if (STORAGE === 'memory') return PriorityQueue.open({ store: new MemoryStore() });
  return PriorityQueue.open({ storage: STORAGE, name, dir: 'pq-data/bench' });
}

async function run(n) {
  const random = makeRandom(n);
  const pq = await makeQueue(`bench-${n}`);
  await pq.clear();

  const ids = [];
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) {
    const id = `b${i}`;
    await pq.insert(Math.floor(random() * n), i, id);
    ids.push(id);
  }
  const t1 = process.hrtime.bigint();

  // Re-prioritise a fixed sample so update() is measured at each size.
  const sample = Math.min(n, 10000);
  for (let i = 0; i < sample; i++) {
    await pq.update(ids[Math.floor(random() * ids.length)], {
      priority: Math.floor(random() * n),
    });
  }
  const t2 = process.hrtime.bigint();

  let previous = -Infinity;
  let ordered = true;
  for (let i = 0; i < n; i++) {
    const item = await pq.extract_min();
    if (item.priority < previous) ordered = false;
    previous = item.priority;
  }
  const t3 = process.hrtime.bigint();

  await pq.close();

  const us = (a, b, count) => Number(b - a) / 1000 / count; // microseconds/op
  return {
    n,
    insert: us(t0, t1, n),
    update: us(t1, t2, sample),
    extract: us(t2, t3, n),
    ordered,
  };
}

async function main() {
  console.log(`Benchmarking with "${STORAGE}" storage.`);
  console.log('Per-operation cost in microseconds; expect ~log n growth.\n');
  console.log(
    `${'n'.padStart(9)}  ${'insert'.padStart(10)}  ${'update'.padStart(10)}  ${'extract_min'.padStart(12)}  sorted`
  );
  console.log('-'.repeat(60));

  const sizes = STORAGE === 'memory'
    ? [1000, 10000, 100000, 1000000]
    : [1000, 5000, 20000];

  for (const n of sizes) {
    const r = await run(n);
    console.log(
      `${String(r.n).padStart(9)}  ${r.insert.toFixed(3).padStart(10)}  ${r.update
        .toFixed(3)
        .padStart(10)}  ${r.extract.toFixed(3).padStart(12)}  ${r.ordered ? 'yes' : 'NO'}`
    );
  }
  console.log('');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
