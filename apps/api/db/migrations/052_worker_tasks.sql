-- Settings → Workers: the worker's periodic tasks (on / off, run now, last run) and control requests.
-- One row per task key (written by the worker); '_restart' holds a restart request for the worker processes.
-- Installation-wide: no tenant, read and written only by the worker and the platform-admin API (table owner).
CREATE TABLE worker_tasks (
  key              text PRIMARY KEY,
  enabled          boolean NOT NULL DEFAULT true,
  run_requested_at timestamptz,
  last_started_at  timestamptz,
  last_finished_at timestamptz,
  last_ms          int,
  last_ok          boolean,
  last_error       text,
  last_info        jsonb,
  runs             bigint NOT NULL DEFAULT 0,
  failures         bigint NOT NULL DEFAULT 0,
  updated_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at       timestamptz
);
