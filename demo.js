'use strict';

/**
 * demo.js - a guided tour of the persistent priority queue.
 *
 *      npm run demo                          (file storage, zero setup)
 *      PQ_STORAGE=postgres npm run demo      (PostgreSQL)
 *      DATABASE_URL=postgres://... npm run demo
 *
 * Scenarios:
 *   1. Every required operation, narrated.
 *   2. Hospital triage        - extract_max on a live-updating queue.
 *   3. Job scheduler          - extract_min by timestamp, with re-scheduling.
 *   4. Crash recovery         - the queue is reopened from storage mid-flight.
 */

const { PriorityQueue } = require('./module');
const { detectStorage } = require('./storage');

const STORAGE = process.env.PQ_STORAGE || detectStorage();
const DIR = process.env.PQ_DIR || 'pq-data';

/* ------------------------------- output ---------------------------------- */

const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

const heading = (n, title) =>
  console.log(`\n${BOLD}${CYAN}${n}. ${title}${RESET}\n${DIM}${'-'.repeat(66)}${RESET}`);
const step = (text) => console.log(`  ${text}`);
const note = (text) => console.log(`  ${DIM}${text}${RESET}`);
const out = (label, value) => console.log(`  ${GREEN}->${RESET} ${label} ${value}`);

const fmt = (item) =>
  item === undefined
    ? `${YELLOW}undefined${RESET}`
    : `${BOLD}${item.id}${RESET} (priority ${item.priority}) ${DIM}${JSON.stringify(item.value)}${RESET}`;

async function freshQueue(name) {
  const pq = await PriorityQueue.open({ storage: STORAGE, name, dir: DIR });
  await pq.clear(); // demos start from a clean slate
  return pq;
}

/* ------------------------- 1. the required API --------------------------- */

async function apiTour() {
  heading(1, 'The required operations');
  const pq = await freshQueue('demo-api');

  step('insert(priority, value, id?)');
  await pq.insert(5, 'write report', 'task-a');
  await pq.insert(1, 'fix production bug', 'task-b');
  await pq.insert(3, 'review pull request', 'task-c');
  out('queue holds', `${pq.size} items`);

  step('\n  is_empty()');
  out('is_empty()', pq.is_empty());

  step('\n  peek() - look without removing');
  out("peek('min') ", fmt(pq.peek('min')));
  out("peek('max') ", fmt(pq.peek('max')));
  out('size unchanged', pq.size);

  step('\n  update(id, changes) - re-prioritise in place');
  note("task-a was priority 5; the deadline just moved to today");
  await pq.update('task-a', { priority: 0 });
  out("peek('min') ", fmt(pq.peek('min')));

  step('\n  delete(id) - remove an arbitrary item');
  const dropped = await pq.delete('task-c');
  out('deleted     ', fmt(dropped));
  out('queue holds ', `${pq.size} items`);

  step('\n  extract_min() / extract_max()');
  out('extract_min ', fmt(await pq.extract_min()));
  out('extract_max ', fmt(await pq.extract_max()));
  out('is_empty()  ', pq.is_empty());
  out('extract_min ', fmt(await pq.extract_min()));

  await pq.close();
}

/* --------------------------- 2. hospital triage -------------------------- */

async function triage() {
  heading(2, 'Use case: emergency room triage (extract_max)');
  note('Severity score decides who is seen next. Patients deteriorate while');
  note('they wait, so priorities change after insertion - that is exactly the');
  note('case a plain sorted list handles badly and update() handles in O(log n).');
  console.log('');

  const pq = await freshQueue('demo-triage');

  const arrivals = [
    ['P-101', 3, 'sprained ankle'],
    ['P-102', 8, 'chest pain'],
    ['P-103', 2, 'mild fever'],
    ['P-104', 9, 'severe bleeding'],
    ['P-105', 5, 'deep laceration'],
  ];
  for (const [id, severity, complaint] of arrivals) {
    await pq.insert(severity, { complaint }, id);
    step(`admitted ${id} severity ${severity} ${DIM}(${complaint})${RESET}`);
  }

  console.log('');
  out('next patient', fmt(pq.peek('max')));

  console.log('');
  step(`${YELLOW}P-103 collapses in the waiting room - severity 2 -> 10${RESET}`);
  await pq.update('P-103', { priority: 10, value: { complaint: 'unresponsive' } });
  out('next patient', fmt(pq.peek('max')));

  console.log('');
  step(`${YELLOW}P-101 gets tired of waiting and goes home${RESET}`);
  await pq.delete('P-101');

  console.log('');
  step('treatment order:');
  let n = 0;
  for (;;) {
    const patient = await pq.extract_max();
    if (!patient) break;
    console.log(`     ${++n}. ${fmt(patient)}`);
  }

  await pq.close();
}

/* --------------------------- 3. job scheduler ---------------------------- */

async function scheduler() {
  heading(3, 'Use case: delayed job scheduler (extract_min)');
  note('Priority is the "run at" timestamp, so extract_min is always the job');
  note('that is due next - the classic timer-wheel / cron-runner shape.');
  console.log('');

  const pq = await freshQueue('demo-scheduler');
  const t0 = 1_700_000_000_000; // fixed epoch so output is reproducible
  const at = (seconds) => t0 + seconds * 1000;
  const clock = (ms) => `t+${(ms - t0) / 1000}s`;

  await pq.insert(at(30), { job: 'send-welcome-email' }, 'job-1');
  await pq.insert(at(5), { job: 'flush-metrics' }, 'job-2');
  await pq.insert(at(120), { job: 'nightly-backup' }, 'job-3');
  await pq.insert(at(60), { job: 'retry-webhook' }, 'job-4');

  for (const item of pq.toArray()) {
    step(`scheduled ${item.id} at ${clock(item.priority)} ${DIM}${item.value.job}${RESET}`);
  }

  console.log('');
  out('due next    ', `${pq.peek().value.job} at ${clock(pq.peek().priority)}`);

  console.log('');
  step(`${YELLOW}the webhook endpoint is still down - back off job-4 to t+300s${RESET}`);
  await pq.update('job-4', { priority: at(300) });

  step(`${YELLOW}job-3 is cancelled by an operator${RESET}`);
  await pq.delete('job-3');

  console.log('');
  step('execution order:');
  let n = 0;
  for (;;) {
    const job = await pq.extract_min();
    if (!job) break;
    console.log(`     ${++n}. ${clock(job.priority).padEnd(8)} ${job.value.job}`);
  }

  await pq.close();
}

/* --------------------------- 4. crash recovery --------------------------- */

async function recovery() {
  heading(4, 'Persistence: surviving a restart');
  note(`storage backend: ${BOLD}${STORAGE}${RESET}`);
  console.log('');

  const name = 'demo-recovery';
  const first = await freshQueue(name);

  await first.insert(4, { batch: 'invoices' }, 'batch-1');
  await first.insert(2, { batch: 'payroll' }, 'batch-2');
  await first.insert(7, { batch: 'analytics' }, 'batch-3');
  await first.update('batch-3', { priority: 1 });
  step('inserted 3 batches, re-prioritised batch-3 to 1');

  const processed = await first.extract_min();
  step(`processed ${fmt(processed)}`);
  out('still queued', first.toArray().map((i) => i.id).join(', '));

  console.log('');
  step(`${YELLOW}*** process crashes here ***${RESET}`);
  await first.close();

  console.log('');
  step('a new process opens the same queue...');
  const second = await PriorityQueue.open({ storage: STORAGE, name, dir: DIR });
  out('recovered   ', `${second.size} items`);
  out('next up     ', fmt(second.peek()));
  note('batch-3 is gone (it was already processed) and the queue resumes');
  note('exactly where it left off - the heap was rebuilt from storage.');

  const rest = await second.drain();
  out('drained     ', rest.map((i) => i.id).join(', '));
  await second.close();
}

/* -------------------------------- main ----------------------------------- */

async function main() {
  console.log(`${BOLD}Persistent Priority Queue - demo${RESET}`);
  console.log(`${DIM}storage backend: ${STORAGE}${RESET}`);

  await apiTour();
  await triage();
  await scheduler();
  await recovery();

  heading(5, 'More real-world uses');
  const uses = [
    ["Dijkstra / A* pathfinding", 'extract_min on the frontier, decrease-key via update()'],
    ['OS process scheduling', 'highest-priority runnable task gets the CPU'],
    ['Rate-limited API retries', 'next-retry timestamp as the priority'],
    ['Event-driven simulation', 'the event with the smallest clock time fires next'],
    ['Huffman coding', 'repeatedly merge the two least-frequent nodes'],
    ['Load shedding', 'extract_max to drop the most expensive request under pressure'],
    ['Bandwidth / QoS shaping', 'dequeue the highest-class packet first'],
  ];
  for (const [name, why] of uses) {
    console.log(`  ${BOLD}${name.padEnd(28)}${RESET}${DIM}${why}${RESET}`);
  }
  console.log('');
}

main().catch((err) => {
  console.error('\nDemo failed:', err);
  process.exitCode = 1;
});
