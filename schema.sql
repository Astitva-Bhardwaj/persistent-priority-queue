-- schema.sql
-- Durable storage for the persistent priority queue.
--
-- Apply with:
--     psql "$DATABASE_URL" -f schema.sql
--
-- This is optional: db.js issues the same CREATE TABLE IF NOT EXISTS on
-- startup. The file exists so the schema can be reviewed, version-controlled
-- and applied by a migration tool.

CREATE TABLE IF NOT EXISTS pq_items (
    -- Namespaces multiple logical queues within one table.
    queue     TEXT             NOT NULL DEFAULT 'default',
    -- Caller-supplied or auto-generated item id, unique within a queue.
    id        TEXT             NOT NULL,
    -- The ordering key. DOUBLE PRECISION accepts epoch-millisecond
    -- timestamps, costs, scores and negative priorities alike.
    priority  DOUBLE PRECISION NOT NULL,
    -- Arbitrary JSON payload; NULL is allowed.
    value     JSONB,
    -- Monotonic insertion counter, used to break priority ties FIFO. Persisting
    -- it is what makes tie-break order survive a restart.
    seq       BIGINT           NOT NULL,

    PRIMARY KEY (queue, id)
);

-- The heap in memory answers "what is next?", so this index is not on the hot
-- path. It exists to make ad-hoc inspection and the startup load cheap:
--     SELECT * FROM pq_items WHERE queue = 'default' ORDER BY priority, seq;
CREATE INDEX IF NOT EXISTS pq_items_queue_priority_seq_idx
    ON pq_items (queue, priority, seq);
