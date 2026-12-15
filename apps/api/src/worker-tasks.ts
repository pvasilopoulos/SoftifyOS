// The worker's periodic tasks: shared by the worker (runs them) and Settings → Workers (shows / controls them).
import os from 'node:os';
import { sql } from './db.js';

/** Periodic tasks, in the order they appear in Settings → Workers. 'queue' = the job queue (notifications, emails …). */
export const TASKS = [
  { key: 'queue', every: 0 },                 // continuous
  { key: 'reminders', every: 15_000 },
  { key: 'geocode', every: 30_000 },
  { key: 'calendar', every: 60_000 },
  { key: 'digest', every: 300_000 },
  { key: 'insights', every: 600_000 },
  { key: 'no_contact_rules', every: 1_800_000 },
  { key: 'maintenance', every: 3_600_000 },
] as const;
export type TaskKey = (typeof TASKS)[number]['key'];
export const TASK_KEYS = TASKS.map((t) => t.key) as [TaskKey, ...TaskKey[]];
export const RESTART_KEY = '_restart';

export type Control = { enabled: boolean; run_requested_at: Date | null };

/** Current switches and "run now" requests (one small query; the worker reads it every few seconds). */
export async function loadControl(): Promise<Map<string, Control>> {
  const rows = await sql<{ key: string; enabled: boolean; run_requested_at: Date | null }[]>`SELECT key, enabled, run_requested_at FROM worker_tasks`;
  return new Map(rows.map((r) => [r.key, { enabled: r.enabled, run_requested_at: r.run_requested_at }]));
}

export async function taskStarted(key: string) {
  await sql`INSERT INTO worker_tasks (key, last_started_at) VALUES (${key}, now())
            ON CONFLICT (key) DO UPDATE SET last_started_at = now(), run_requested_at = NULL`;
}

export async function taskFinished(key: string, ms: number, ok: boolean, info: unknown, error?: string) {
  await sql`UPDATE worker_tasks SET last_finished_at = now(), last_ms = ${ms}, last_ok = ${ok},
              last_error = ${ok ? null : (error ?? '').slice(0, 1000)}, last_info = ${info == null ? null : sql.json(info as never)},
              runs = runs + 1, failures = failures + ${ok ? 0 : 1}
            WHERE key = ${key}`;
}

/** Process row in system_heartbeat (Settings → Workers lists the processes alive). */
export const procName = (kind: 'api' | 'worker') => `proc:${kind}:${os.hostname()}:${process.pid}`;
const STARTED = new Date().toISOString();
export const procInfo = (extra?: Record<string, unknown>) => ({
  pid: process.pid, host: os.hostname(), started_at: STARTED, node: process.version,
  memory_mb: Math.round(process.memoryUsage().rss / 1048576), ...extra,
});
