'use client';
// Settings → Workers (platform administrators): processes alive, the worker's periodic tasks (on / off, run now),
// the job queue (retry / delete waiting jobs) and the map's address geocoding.
import { useState } from 'react';
import clsx from 'clsx';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useFormatter, useTranslations } from 'next-intl';
import { AlertTriangle, CheckCircle2, ChevronDown, Cpu, Loader2, MapPin, Pause, Play, RefreshCw, RotateCcw, Server, Trash2, XCircle } from 'lucide-react';
import { api } from '@/lib/api';
import { appConfirm } from './confirm';
import { Card } from './settings-sections';
import { useToast } from './providers';

type Proc = { name: string; kind: 'api' | 'worker'; pid?: number; host?: string; started_at?: string; memory_mb?: number; node?: string; port?: number; age_s: number; alive: boolean };
type Task = {
  key: string; every_s: number; enabled: boolean; run_requested_at: string | null; last_started_at: string | null; last_finished_at: string | null;
  last_ms: number | null; last_ok: boolean | null; last_error: string | null; last_info: Record<string, unknown> | null; runs: number; failures: number; running: boolean;
};
type QueueRow = { kind: string; ready: number; scheduled: number; running: number; retrying: number; oldest_s: number; last_error: string | null };
type Workers = {
  processes: Proc[]; tasks: Task[]; queue: QueueRow[]; restart_requested_at: string | null;
  geocode: { configured: boolean; limit: number; used_today: number; pending_customers: number; pending_stores: number };
};
type Job = { id: number; run_at: string; attempts: number; last_error: string | null; locked_at: string | null; created_at: string };

const every = (s: number, t: ReturnType<typeof useTranslations>) => (s === 0 ? t('continuous') : s < 60 ? t('everySec', { n: s }) : s < 3600 ? t('everyMin', { n: s / 60 }) : t('everyHour', { n: s / 3600 }));
const uptime = (iso?: string) => {
  if (!iso) return '–';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  return s < 3600 ? `${Math.floor(s / 60)}′` : s < 86400 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}′` : `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
};

function Switch({ on, busy, onClick, label }: { on: boolean; busy?: boolean; onClick: () => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} disabled={busy} onClick={onClick} title={label} aria-label={label}
      className={clsx('relative h-5 w-9 shrink-0 rounded-full transition disabled:opacity-60', on ? 'bg-primary' : 'bg-border')}>
      <span className={clsx('absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all', on ? 'left-[18px]' : 'left-0.5')} />
    </button>
  );
}

export function WorkersSection() {
  const t = useTranslations('workers');
  const fmt = useFormatter();
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['system', 'workers'], queryFn: () => api<Workers>('/system/workers'), refetchInterval: 5000 });
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  if (q.isError) return <p className="text-sm text-muted">{t('noAccess')}</p>;
  if (!q.data) return <Loader2 className="mx-auto animate-spin text-muted" />;
  const w = q.data;
  const ago = (iso: string | null) => (iso ? fmt.relativeTime(new Date(iso), new Date()) : t('never'));

  const act = async (id: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(id);
    try { await fn(); if (done) toast({ title: done }); await qc.invalidateQueries({ queryKey: ['system', 'workers'] }); }
    catch { toast({ title: t('error') }); }
    finally { setBusy(null); }
  };
  const task = (key: string, body: { enabled?: boolean; run?: true }, done?: string) =>
    act(`task:${key}`, () => api(`/system/workers/tasks/${key}`, { method: 'POST', json: body }), done);
  const workerAlive = w.processes.some((p) => p.kind === 'worker' && p.alive);
  const restarting = !!w.restart_requested_at && Date.now() - new Date(w.restart_requested_at).getTime() < 60_000;
  const queueTask = w.tasks.find((x) => x.key === 'queue');

  return (
    <div className="space-y-4">
      {!workerAlive && (
        <div className="card flex items-center gap-3 border-danger/40 p-4 text-sm">
          <AlertTriangle className="shrink-0 text-danger" /> <span>{t('workerDown')}</span>
        </div>
      )}

      {/* Processes */}
      <Card title={t('processes')} description={t('processesHint')} action={
        <button type="button" disabled={busy === 'restart' || !workerAlive}
          onClick={async () => { if (await appConfirm(t('restartConfirm'), { danger: false, confirmLabel: t('restart') })) act('restart', () => api('/system/workers/restart', { method: 'POST' }), t('restartSent')); }}
          className="flex items-center gap-1.5 rounded-xl border border-border px-3 py-1.5 text-sm font-medium hover:border-primary disabled:opacity-50">
          <RotateCcw size={15} className={clsx(restarting && 'animate-spin')} /> {t('restart')}
        </button>}>
        <ul className="divide-y divide-border text-sm">
          {w.processes.map((p) => (
            <li key={p.name} className="flex items-center gap-3 py-2.5">
              {p.alive ? <CheckCircle2 size={18} className="shrink-0 text-success" /> : <XCircle size={18} className="shrink-0 text-danger" />}
              {p.kind === 'worker' ? <Cpu size={16} className="shrink-0 text-muted" /> : <Server size={16} className="shrink-0 text-muted" />}
              <div className="min-w-0 flex-1">
                <div className="font-medium">{t(`proc_${p.kind}` as never)} <span className="font-normal text-muted">· {p.host} · PID {p.pid}</span></div>
                <div className="text-xs text-muted">
                  {p.alive ? t('upFor', { t: uptime(p.started_at) }) : t('stopped', { t: ago(new Date(Date.now() - p.age_s * 1000).toISOString()) })}
                  {p.memory_mb != null && <> · {p.memory_mb} MB</>}{p.node && <> · Node {p.node}</>}
                </div>
              </div>
              <span className="shrink-0 text-xs text-muted">{t('beat', { s: p.age_s })}</span>
            </li>
          ))}
          {!w.processes.length && <li className="py-2.5 text-muted">{t('noProcesses')}</li>}
        </ul>
        <p className="mt-2 text-xs text-muted">{t('restartHint')}</p>
      </Card>

      {/* Periodic tasks */}
      <Card title={t('tasks')} description={t('tasksHint')}>
        <ul className="divide-y divide-border">
          {w.tasks.map((x) => {
            const requested = !!x.run_requested_at;
            return (
              <li key={x.key} className={clsx('py-3', !x.enabled && 'opacity-70')}>
                <div className="flex items-start gap-3">
                  <div className="mt-0.5">
                    {x.running || requested ? <Loader2 size={18} className="animate-spin text-primary" />
                      : x.last_ok === false ? <XCircle size={18} className="text-danger" />
                      : x.last_ok ? <CheckCircle2 size={18} className="text-success" /> : <span className="block h-[18px] w-[18px] rounded-full border-2 border-border" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="font-medium">{t(`t_${x.key}` as never)}</span>
                      <span className="text-xs text-muted">{every(x.every_s, t)}</span>
                      {!x.enabled && <span className="rounded-full bg-warning/15 px-2 py-0.5 text-xs">{t('paused')}</span>}
                    </div>
                    <div className="text-xs text-muted">{t(`d_${x.key}` as never)}</div>
                    {x.key !== 'queue' && (
                      <div className="mt-1 text-xs text-muted">
                        {t('lastRun')}: {ago(x.last_finished_at ?? x.last_started_at)}{x.last_ms != null && <> · {x.last_ms < 1000 ? `${x.last_ms} ms` : `${(x.last_ms / 1000).toFixed(1)} s`}</>}
                        {' · '}{t('runs', { n: x.runs })}{x.failures > 0 && <> · <span className="text-danger">{t('failures', { n: x.failures })}</span></>}
                        {x.key === 'geocode' && x.last_info && <> · {t('geoInfo', { called: Number(x.last_info.called ?? 0), cached: Number(x.last_info.cached ?? 0) })}</>}
                      </div>
                    )}
                    {x.last_ok === false && x.last_error && <div className="mt-1 break-words text-xs text-danger">{x.last_error}</div>}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {x.key !== 'queue' && (
                      <button type="button" disabled={busy === `task:${x.key}` || requested || x.running || !workerAlive} onClick={() => task(x.key, { run: true }, t('runSent'))}
                        title={t('runNow')} aria-label={t('runNow')} className="grid h-8 w-8 place-items-center rounded-lg border border-border hover:border-primary disabled:opacity-40">
                        <Play size={14} />
                      </button>
                    )}
                    <Switch on={x.enabled} busy={busy === `task:${x.key}`} label={x.enabled ? t('pause') : t('resume')}
                      onClick={async () => {
                        if (x.enabled && !(await appConfirm(t(x.key === 'queue' ? 'pauseQueueConfirm' : 'pauseConfirm', { name: t(`t_${x.key}` as never) }), { danger: x.key === 'queue', confirmLabel: t('pause') }))) return;
                        task(x.key, { enabled: !x.enabled });
                      }} />
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </Card>

      {/* Job queue */}
      <Card title={t('queue')} description={t('queueHint')}>
        {queueTask && !queueTask.enabled && <p className="mb-2 flex items-center gap-1.5 rounded-xl bg-warning/10 px-3 py-2 text-xs"><Pause size={13} /> {t('queuePaused')}</p>}
        {!w.queue.length ? <p className="text-sm text-muted">{t('queueEmpty')}</p> : (
          <ul className="divide-y divide-border text-sm">
            {w.queue.map((k) => (
              <li key={k.kind} className="py-2.5">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <button type="button" onClick={() => setOpen(open === k.kind ? null : k.kind)} className="flex items-center gap-1 font-mono font-medium">
                    <ChevronDown size={14} className={clsx('transition', open === k.kind && 'rotate-180')} /> {k.kind}
                  </button>
                  <span className="text-xs text-muted">
                    {t('qReady', { n: k.ready })} · {t('qScheduled', { n: k.scheduled })} · {t('qRunning', { n: k.running })}
                    {k.retrying > 0 && <> · <span className="text-warning">{t('qRetrying', { n: k.retrying })}</span></>}
                    {k.oldest_s > 60 && <> · {t('qOldest', { m: Math.round(k.oldest_s / 60) })}</>}
                  </span>
                  <span className="flex-1" />
                  <button type="button" disabled={busy === `q:${k.kind}`} onClick={() => act(`q:${k.kind}`, () => api('/system/workers/jobs/retry', { method: 'POST', json: { kind: k.kind } }), t('retried'))}
                    className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs hover:border-primary disabled:opacity-50"><RefreshCw size={12} /> {t('retryNow')}</button>
                  <button type="button" disabled={busy === `q:${k.kind}`}
                    onClick={async () => { if (await appConfirm(t('deleteConfirm', { kind: k.kind, n: k.ready + k.scheduled }))) act(`q:${k.kind}`, () => api('/system/workers/jobs/delete', { method: 'POST', json: { kind: k.kind } }), t('deleted')); }}
                    className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs hover:border-danger hover:text-danger disabled:opacity-50"><Trash2 size={12} /> {t('delete')}</button>
                </div>
                {k.last_error && <div className="mt-1 truncate text-xs text-danger">{k.last_error}</div>}
                {open === k.kind && <JobList kind={k.kind} />}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* Geocoding (map) */}
      <Card title={t('geocode')} description={t('geocodeHint')}>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
          <span className="flex items-center gap-1.5">{w.geocode.configured ? <CheckCircle2 size={16} className="text-success" /> : <XCircle size={16} className="text-danger" />} {w.geocode.configured ? t('keyOk') : t('keyMissing')}</span>
          <span><MapPin size={14} className="mr-1 inline text-muted" />{t('usedToday', { used: fmt.number(w.geocode.used_today), limit: fmt.number(w.geocode.limit) })}</span>
          <span>{t('pendingGeo', { c: fmt.number(w.geocode.pending_customers), s: fmt.number(w.geocode.pending_stores) })}</span>
        </div>
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-2">
          <div className={clsx('h-full rounded-full', w.geocode.used_today >= w.geocode.limit ? 'bg-warning' : 'bg-primary')} style={{ width: `${Math.min(100, (w.geocode.used_today / Math.max(1, w.geocode.limit)) * 100)}%` }} />
        </div>
        <p className="mt-2 text-xs text-muted">{t('geocodeLimitHint')}</p>
      </Card>
    </div>
  );
}

function JobList({ kind }: { kind: string }) {
  const t = useTranslations('workers');
  const fmt = useFormatter();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['system', 'workers', 'jobs', kind], queryFn: () => api<Job[]>(`/system/workers/jobs?kind=${kind}`), refetchInterval: 5000 });
  const one = async (id: number, op: 'retry' | 'delete') => {
    try { await api(`/system/workers/jobs/${op}`, { method: 'POST', json: { id } }); toast({ title: op === 'retry' ? t('retried') : t('deleted') }); qc.invalidateQueries({ queryKey: ['system', 'workers'] }); }
    catch { toast({ title: t('error') }); }
  };
  if (!q.data) return <Loader2 size={14} className="mt-2 animate-spin text-muted" />;
  return (
    <ul className="mt-2 space-y-1 rounded-xl bg-surface-2 p-2 text-xs">
      {q.data.map((j) => (
        <li key={j.id} className="flex items-center gap-2">
          <span className="w-16 shrink-0 font-mono text-muted">#{j.id}</span>
          <span className="min-w-0 flex-1 truncate">
            {j.locked_at ? t('jobRunning') : new Date(j.run_at) > new Date() ? t('jobAt', { t: fmt.relativeTime(new Date(j.run_at), new Date()) }) : t('jobReady')}
            {j.attempts > 0 && <> · {t('attempts', { n: j.attempts })}</>}
            {j.last_error && <span className="text-danger"> · {j.last_error}</span>}
          </span>
          {!j.locked_at && <>
            <button type="button" onClick={() => one(j.id, 'retry')} title={t('retryNow')} aria-label={t('retryNow')} className="text-muted hover:text-primary"><RefreshCw size={13} /></button>
            <button type="button" onClick={() => one(j.id, 'delete')} title={t('delete')} aria-label={t('delete')} className="text-muted hover:text-danger"><Trash2 size={13} /></button>
          </>}
        </li>
      ))}
      {!q.data.length && <li className="text-muted">{t('queueEmpty')}</li>}
    </ul>
  );
}
