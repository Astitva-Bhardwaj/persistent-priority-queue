# Persistent Priority Queue

A priority queue in Node.js backed by an **indexed dual binary heap**, whose state is
**persisted** to PostgreSQL or to an append-only file so it survives process restarts.

Supports every required operation — `insert`, `extract_min`, `extract_max`, `peek`,
`update`, `delete`, `is_empty` — with `extract_min`, `extract_max`, `update` and
`delete` all running in **O(log n)** on the same queue.

```js
const { PriorityQueue } = require('./module');

const pq = await PriorityQueue.open({ storage: 'postgres', name: 'jobs' });

await pq.insert(5, { task: 'send email' }, 'job-1');
await pq.insert(1, { task: 'fix outage' }, 'job-2');

pq.peek();                            // -> job-2 (priority 1)
pq.peek('max');                       // -> job-1 (priority 5)
await pq.update('job-1', { priority: 0 });   // re-prioritise in place
await pq.extract_min();               // -> job-1
await pq.delete('job-2');
pq.is_empty();                        // -> true
```

---

## Quick start

Requires **Node.js ≥ 18**. No build step.

```bash
npm install     # installs `pg`; optional if you only use file storage
npm test        # 32 tests pass, no database required
npm run demo    # narrated walkthrough of every operation + use cases
```

### Option A — file storage (zero setup)

The default when no database is configured. State goes to `./pq-data/<queue>.log`.

```bash
npm run demo
```

### Option B — PostgreSQL

```bash
createdb priority_queue
export DATABASE_URL="postgres://$(whoami)@localhost:5432/priority_queue"

npm run init-db   # optional — the table is also created automatically
npm run demo
npm test          # now also runs the PostgreSQL suite
```

Configuration is read from the environment (see `.env.example`):

| Variable       | Purpose                                                  |
| -------------- | -------------------------------------------------------- |
| `DATABASE_URL` | Postgres connection string. Its presence selects Postgres |
| `PGHOST` etc.  | Standard libpq variables, used if `DATABASE_URL` is unset |
| `PQ_STORAGE`   | Force a backend: `postgres` \| `file` \| `memory`         |
| `PQ_TABLE`     | Table name (default `pq_items`)                           |
| `PQ_DIR`       | Directory for file storage (default `./pq-data`)          |

The schema is created automatically on first use; `schema.sql` contains the same DDL
for review or for a migration tool.

---

## Project layout

```
persistent-priority-queue/
├── module.js          # MAIN IMPLEMENTATION — IndexedHeap + PriorityQueue
├── storage.js         # storage adapter contract, factory, in-memory adapter
├── db.js              # PostgreSQL adapter (node-postgres)
├── file-store.js      # append-only file adapter with compaction
├── schema.sql         # PostgreSQL DDL
├── demo.js            # narrated walkthrough + real-world scenarios
├── test.js            # test-suite (node:test, no test dependencies)
├── scripts/
│   ├── init-db.js     # create/inspect the table  (npm run init-db)
│   └── bench.js       # complexity sanity-check   (npm run bench)
├── .env.example
└── package.json
```

---

## API

`PriorityQueue.open(options)` returns a queue with any previously persisted state
already loaded.

| Method | Complexity | Notes |
| ------ | ---------- | ----- |
| `await insert(priority, value?, id?)` | O(log n) | `id` is generated if omitted. Also accepts `insert({ id, priority, value })`. Returns the stored item. |
| `await extract_min()` | O(log n) | Removes and returns the lowest-priority item, or `undefined` if empty. |
| `await extract_max()` | O(log n) | Removes and returns the highest-priority item, or `undefined` if empty. |
| `peek(mode = 'min')` | O(1) | `'min'` or `'max'`. Does not remove. Aliases: `peek_min()`, `peek_max()`. |
| `await update(id, changes)` | O(log n) | `{ priority }`, `{ value }` or both; a bare number is priority shorthand. Throws `ItemNotFoundError` for an unknown id. |
| `await delete(id)` | O(log n) | Returns the removed item, or `undefined` if the id was not present. |
| `is_empty()` | O(1) | |

Extras: `size`, `has(id)`, `get(id)`, `toArray({ order })`, `await drain(mode)`,
`await clear()`, `await close()`.

**Reads are synchronous, writes are `async`.** `peek`, `is_empty`, `has` and `get`
only touch memory, so they return directly; the mutating operations return promises
because they write to storage first. (`await` on a synchronous method is harmless, so
`await pq.peek()` also works.)

`snake_case` names come from the assignment; `extractMin`, `extractMax`, `isEmpty`,
`peekMin` and `peekMax` are aliases for the same functions.

Options accepted by `open()`:

```js
await PriorityQueue.open({
  storage: 'postgres',    // 'postgres' | 'file' | 'memory'; auto-detected if omitted
  name: 'jobs',           // logical queue name — namespaces rows in the table
  connectionString: '…',  // postgres only; defaults to DATABASE_URL / PG* env vars
  table: 'pq_items',      // postgres only
  dir: 'pq-data',         // file only
  fsync: false,           // file only — fsync after every append
  store: myAdapter,       // or supply a storage adapter directly
});
```

---

## Implementation note

### The data structure

The queue is a **binary heap stored in a flat array** — the standard priority-queue
structure. For the node at index `i`:

```
parent(i) = (i - 1) >> 1        left(i) = 2i + 1        right(i) = 2i + 2
```

The array layout means no pointers, perfect cache locality, and `peek` is just
`items[0]`. Insertion appends and sifts up; extraction moves the last element to the
root and sifts down. Both touch at most one root-to-leaf path, hence O(log n).

Two problems have to be solved on top of that textbook heap.

**Problem 1 — a heap gives you one end, the assignment asks for both.**
A min-heap makes `extract_min` O(log n) but `extract_max` O(n), because the maximum can
be any of the ~n/2 leaves.

**Problem 2 — a textbook heap cannot find an arbitrary element.**
`update(id)` and `delete(id)` need to locate an item by key, which is an O(n) scan
through the array.

### The solution: two heaps sharing nodes, each with an index map

Items are stored once as node objects in a `Map<id, node>`, and **both** heaps hold
references to those same objects:

```
  nodes:    Map<id, {id, priority, value, seq}>

  minHeap:  ordered by (priority ASC,  seq ASC)   ← extract_min, peek('min')
  maxHeap:  ordered by (priority DESC, seq ASC)   ← extract_max, peek('max')
```

Each heap is an **indexed heap**: alongside its array it maintains a
`Map<id, arrayIndex>` updated on every swap. That map is what turns "find this item"
from an O(n) scan into an O(1) lookup, after which a sift repairs the heap in O(log n).

The three arbitrary-key operations then follow directly:

- **`delete(id)`** — look the id up in each heap's index map, move the tail element
  into the hole, and let it settle. O(log n) per heap.
- **`update(id, …)`** — mutate the shared node in place, then `reheapify(id)` on both
  heaps. Since the displaced element can only travel in one direction, we try sifting
  up and only sift down if it did not move.
- **`extract_min` / `extract_max`** — pop the root of one heap, then remove that same
  id from the *other* heap by index. Because both heaps point at the same node objects,
  this is a targeted O(log n) removal rather than a search.

The cost is ~2× memory for the index structures and two sifts per mutation instead of
one — a constant factor paid to keep every operation logarithmic.

### Alternatives considered

| Approach | `extract_min` | `extract_max` | `update`/`delete` | Verdict |
| --- | --- | --- | --- | --- |
| Sorted array | O(1) | O(1) | O(n) insert/shift | Insert cost is unacceptable |
| Single min-heap | O(log n) | **O(n)** scan of leaves | **O(n)** scan | Simplest, but two operations degrade |
| Single heap + lazy deletion | O(log n)* | O(n) | O(log n) push, O(n) growth | Heap grows unboundedly with tombstones; a persisted queue would accumulate dead rows |
| Min-max heap (single array) | O(log n) | O(log n) | O(log n) | Elegant and 1× memory, but the interleaved min/max level invariants are far harder to get right and to review |
| **Dual indexed heap (chosen)** | **O(log n)** | **O(log n)** | **O(log n)** | 2× memory, ~2× constant factor, but every operation is logarithmic and the code stays auditable |

\* amortised, and only until the tombstones dominate.

A **min-max heap** is the textbook single-structure answer to double-ended priority
queues and would halve the memory. I chose the dual-heap because its correctness is
obvious by inspection — each half is an ordinary heap — which matters more here than
the constant factor, and because the index map is needed for `update`/`delete` either
way.

### Ties are broken FIFO

Equal priorities are ordered by a monotonic insertion counter (`seq`), so items of the
same priority leave the queue in the order they arrived — from **both** ends. Without
this, the heap's tie order is an artefact of array positions and effectively arbitrary,
which shows up as unfair scheduling (an old item starved by a newer one of the same
priority). `seq` is persisted, so this ordering survives a restart.

### Concurrency

Every mutation contains an `await` — the durable write — and in JavaScript an `await`
is a yield point. Two operations fired without being awaited could therefore interleave
*between* their storage write and their heap update, leaving the heaps disagreeing with
the id map. Mutations are serialised through a promise-chain lock so each one is atomic
with respect to the others; reads are untouched, since they never yield. A failed
operation does not wedge the ones queued behind it, and the mutating methods always
return a promise — argument validation rejects rather than throwing synchronously — so
a single `.catch()` covers every failure mode.

### Persistence

The storage layer is a **durable mirror** of the heap — one row per live item:

```sql
CREATE TABLE pq_items (
  queue     TEXT             NOT NULL DEFAULT 'default',
  id        TEXT             NOT NULL,
  priority  DOUBLE PRECISION NOT NULL,
  value     JSONB,
  seq       BIGINT           NOT NULL,
  PRIMARY KEY (queue, id)
);
```

Three deliberate decisions:

**The database is not the priority queue.** It would be possible to skip the heap
entirely and run `SELECT … ORDER BY priority LIMIT 1` for every peek. That turns an
O(1) memory read into a network round trip plus an index scan, and makes concurrent
extraction a read-modify-write race. Ordering decisions are made by the heap; SQL only
records the outcome.

**Writes are durability-first.** Every mutation writes to storage *before* the
in-memory heaps are touched. If the write throws, memory is left untouched and the
caller sees the error — the queue never ends up holding an item the database has
already dropped, or vice versa. The window that remains is a crash *between* a
successful write and the memory update, which is safe by construction: storage is the
source of truth on restart.

**Startup is O(n), not O(n log n).** `load()` reads every row and builds both heaps
with Floyd's bottom-up heapify, which is linear, rather than inserting rows one at a
time.

The `queue` column namespaces multiple logical queues in one table, so independent
queues can share a database without extra DDL.

#### The file backend

`file-store.js` is an append-only log of newline-delimited JSON (`put` / `del` /
`clear` records). Appending is O(1), so persistence never costs more than the O(log n)
heap work beside it; replaying the log rebuilds the live set. The log is compacted —
rewritten as one record per live item, via a temp file and an atomic `rename()` — once
it grows past a threshold *and* is at least twice the live set, keeping the file
proportional to the data rather than to the history. A torn trailing line from a crash
is discarded on load, since it belongs to an operation that never returned to its
caller.

It exists so the project runs and is reviewable with **zero setup**, and because the
assignment permits file-based storage. PostgreSQL is the primary backend.

---

## Measured performance

`npm run bench` — microseconds per operation, in-memory (the data structure itself):

| n | `insert` | `update` | `extract_min` |
| --- | --- | --- | --- |
| 1,000 | 2.92 µs | 1.79 µs | 2.34 µs |
| 10,000 | 1.41 µs | 1.04 µs | 1.21 µs |
| 100,000 | 1.83 µs | 2.54 µs | 2.85 µs |
| 1,000,000 | 2.15 µs | 4.51 µs | 6.94 µs |

A thousand-fold increase in `n` costs roughly 3× per operation, not 1000× — the shape
of `log n` (plus cache-miss effects at the top end). The benchmark also asserts that
the full drain comes out in sorted order at every size.

---

## Real-world use cases

**Task and job scheduling.** A delayed-job runner stores each job with its "run at"
timestamp as the priority; `extract_min` is always the job that is due next. `update`
handles exponential backoff — a failed webhook is pushed further into the future
without being removed and re-added — and `delete` cancels a job by id. Persistence is
what makes this usable: a worker restart must not lose the schedule. This is the shape
of Sidekiq's scheduled set, Celery's ETA queue, and cron-style runners generally.

**Emergency room / support ticket triage.** Severity decides who is served next
(`extract_max`), but severity *changes while waiting* — a patient deteriorates, a
support ticket breaches its SLA. That in-place re-prioritisation is exactly what
`update` provides in O(log n), and it is where a sorted list falls over.

**Graph algorithms.** Dijkstra's shortest path and A\* both maintain a frontier of
candidate nodes ordered by tentative distance: `extract_min` picks the next node to
settle, and relaxing an edge is a *decrease-key* — precisely `update(id, {priority})`.
This is why the index map matters: without it, decrease-key costs O(n) and the
algorithm's complexity degrades from O(E log V) to O(V²).

**Operating system scheduling.** Run queues order runnable threads by priority; the
highest-priority thread gets the CPU. Ageing — raising the priority of long-waiting
threads to prevent starvation — is again `update`.

**Network QoS and load shedding.** Routers dequeue the highest-class packet first. Under
overload, `extract_max` on a cost estimate sheds the most expensive requests first,
protecting overall throughput.

**Event-driven simulation.** The simulator repeatedly executes the event with the
smallest clock time; executing an event schedules more events. The priority queue *is*
the simulation clock.

**Huffman coding.** Repeatedly `extract_min` the two least-frequent nodes, merge them,
and re-insert — the queue is the whole algorithm.

**Bounded-memory top-K.** Keep a K-element queue and `extract_min` whenever it
overflows, and what remains is the K largest items out of an unbounded stream.

---

## Testing

```bash
npm test                              # 32 pass; PostgreSQL suite skipped
DATABASE_URL=postgres://… npm test    # 38 pass; adds the PostgreSQL suite
```

All 38 pass against PostgreSQL 18. Coverage includes:

- **Heap invariants** — after every `push`/`pop`/`remove`/`reheapify`, `validate()`
  asserts both the heap property *and* that the index map matches the array. A stale
  index map is the classic bug in this structure and it fails silently, so it is
  checked explicitly rather than inferred from output order.
- **A randomised property test** — 4,000 operations (insert/extract_min/extract_max/
  update/delete, with a priority range narrow enough to force constant ties) run
  against a deliberately naive reference implementation: an unsorted array with a
  linear scan. Every result must match, item for item. Seeded with a fixed PRNG so a
  failure is reproducible.
- **Persistence** — state survives close/reopen for both backends: extractions stay
  extracted, updated priorities persist, FIFO tie-breaking is preserved across the
  restart, auto-generated ids do not collide with pre-restart ids, and every JSON value
  shape round-trips (including through `jsonb`).
- **Crash and growth handling** — a torn trailing line is discarded on load; a workload
  of 400 mutations over a 10-item working set is asserted to compact rather than grow
  the log unboundedly.
- **Concurrency** — 200 un-awaited inserts fired at once, a duplicate-id race
  (exactly one insert wins, the other rejects), 85 interleaved
  update/delete/insert/extract operations, and an injected storage failure that must
  leave memory untouched without wedging the operations queued behind it.
- **Edge cases** — empty-queue extraction, duplicate ids, non-numeric/`NaN`/`Infinity`
  priorities, negative and fractional priorities, deleting the current minimum,
  double-delete, value-only updates, queue-name isolation in shared tables.

---

## Known limitations

- **Single-writer.** One process owns a queue at a time. Multiple processes sharing one
  `(table, queue)` would each hold their own heap and drift. Making it multi-writer
  means giving up the in-memory heap on the hot path and moving arbitration into the
  database — `SELECT … ORDER BY priority, seq FOR UPDATE SKIP LOCKED LIMIT 1` — which
  is the correct design for a distributed work queue but a different structure, and a
  much slower one for the single-process case this assignment describes.
- **The working set lives in memory.** Throughput comes from the heap being in RAM;
  this is not designed for a queue larger than the process.
- **`fsync` is off by default** for the file backend, so a machine-level crash can lose
  the last few appends (`fsync: true` trades throughput for that guarantee).
  PostgreSQL's own durability settings apply on the database path.
- **Priorities must be finite numbers.** A custom comparator would be a natural
  extension; the heap already takes one, it is simply not exposed through
  `PriorityQueue`.
