'use client';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import clsx from 'clsx';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'next-intl';
import { ChevronLeft, ChevronRight, Keyboard, Plus, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { api } from '@/lib/api';
import { date, time } from '@/lib/format';
import { ActivityEditor } from '@/components/crm-editor';
import { useCrmMeta } from '@/lib/crm';
import { CalendarSyncDialog, type BusyBlock } from '@/components/calendar-sync';
import { useToast } from '@/components/providers';
import { useRouter } from '@/i18n/navigation';
import {
  addDays, Agenda, AGENDA_DAYS, CalendarFilters, dayKey, isoWeek, MiniMonth, monday, MonthGrid, rangeOf, sameDay, ShortcutsHint, startOfDay, TimeGrid,
  type Ev, type View,
} from '@/components/calendar-board';

const VIEWS: View[] = ['day', 'week', 'month', 'agenda'];
const stored = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v == null ? d : (JSON.parse(v) as T); } catch { return d; } };
const store = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };

export default function CalendarPage() {
  return <Suspense><CalendarInner /></Suspense>;
}

function CalendarInner() {
  const t = useTranslations('calendar');
  const ts = useTranslations('calSync');
  const locale = useLocale();
  const toast = useToast();
  const router = useRouter();
  const sp = useSearchParams();
  const qc = useQueryClient();
  const meta = useCrmMeta();

  const [view, setViewState] = useState<View>('week');
  const [day, setDay] = useState(() => startOfDay(new Date()));
  const [everyone, setEveryoneState] = useState(false);
  const [hidden, setHiddenState] = useState<Set<string>>(new Set());
  const [showBusy, setShowBusyState] = useState(true);
  const [showDone, setShowDoneState] = useState(true);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [editor, setEditor] = useState<{ id?: string; due?: string } | null>(null);

  // Remember the view and the filters on this device (phone: day view the first time)
  useEffect(() => {
    setViewState(stored<View>('cal.view', window.matchMedia('(min-width: 768px)').matches ? 'week' : 'day'));
    setEveryoneState(stored('cal.everyone', false));
    setHiddenState(new Set(stored<string[]>('cal.hidden', [])));
    setShowBusyState(stored('cal.busy', true));
    setShowDoneState(stored('cal.done', true));
  }, []);
  const setView = (v: View) => { setViewState(v); store('cal.view', v); };
  const setEveryone = (v: boolean) => { setEveryoneState(v); store('cal.everyone', v); };
  const setHidden = (s: Set<string>) => { setHiddenState(s); store('cal.hidden', [...s]); };
  const setShowBusy = (v: boolean) => { setShowBusyState(v); store('cal.busy', v); };
  const setShowDone = (v: boolean) => { setShowDoneState(v); store('cal.done', v); };

  // Back from Google / Microsoft: show the result and the sync settings
  useEffect(() => {
    const r = sp.get('sync');
    if (!r) return;
    toast({ title: r.startsWith('connected_') ? ts('connectedOk', { provider: ts(`p_${r.slice(10)}` as never) }) : ts(`r_${r}` as never) });
    setSyncOpen(true);
    router.replace('/calendar');
  }, [sp]); // eslint-disable-line react-hooks/exhaustive-deps

  const canAll = !!meta.data?.can.all;
  const all = canAll && everyone;
  const [from, to] = useMemo(() => rangeOf(view, day), [view, day]);
  const eventsKey = ['events', from.toISOString(), to.toISOString(), all];
  const evQ = useQuery({
    queryKey: eventsKey,
    queryFn: () => api<Ev[]>(`/events?from=${from.toISOString()}&to=${to.toISOString()}&all=${all ? 1 : 0}`),
    placeholderData: (prev) => prev,
  });
  const busyQ = useQuery({
    queryKey: ['calendar-busy', from.toISOString(), to.toISOString()], enabled: !all && showBusy,
    queryFn: () => api<BusyBlock[]>(`/calendar/busy?from=${from.toISOString()}&to=${to.toISOString()}`),
    placeholderData: (prev) => prev,
  });
  const events = (evQ.data ?? []).filter((e) => !hidden.has(e.kind) && (showDone || e.status !== 'done'));
  const busy = !all && showBusy ? busyQ.data ?? [] : [];
  const marks = useMemo(() => new Set((evQ.data ?? []).map((e) => dayKey(new Date(e.starts_at)))), [evQ.data]);

  const step = (n: number) => setDay((d) => view === 'month' ? new Date(d.getFullYear(), d.getMonth() + n, 1)
    : addDays(d, n * (view === 'week' ? 7 : view === 'agenda' ? AGENDA_DAYS : 1)));
  const goToday = () => setDay(startOfDay(new Date()));
  const create = (at?: Date) => {
    const d = at ? new Date(at) : new Date(day);
    if (!at) { const n = new Date(); if (sameDay(d, n)) d.setHours(n.getHours() + 1, 0, 0, 0); else d.setHours(9, 0, 0, 0); }
    setEditor({ due: d.toISOString() });
  };
  const openDay = (d: Date) => { setDay(startOfDay(d)); setView('day'); };

  // Drag & drop: optimistic, then saved
  const move = async (e: Ev, start: Date, dur: number) => {
    const end = new Date(start.getTime() + dur * 60000);
    qc.setQueryData<Ev[]>(eventsKey, (old) => old?.map((x) => (x.id === e.id ? { ...x, starts_at: start.toISOString(), ends_at: end.toISOString() } : x)));
    try {
      await api(`/crm/activities/${e.id}/time`, { method: 'PATCH', json: { due_at: start.toISOString(), duration_min: dur } });
      toast({ title: t('moved', { title: e.title, when: `${date(start, locale, { weekday: 'short', day: 'numeric', month: 'short' })} ${time(start, locale)}–${time(end, locale)}` }) });
    } catch {
      toast({ title: t('moveFailed') });
    }
    qc.invalidateQueries({ queryKey: ['events'] });
    qc.invalidateQueries({ queryKey: ['crm'] });
  };

  // Keyboard: T today, ←/→, D/W/M/A views, N new, ? help
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.ctrlKey || e.metaKey || e.altKey || editor || syncOpen || el.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
      const k = e.key.toLowerCase();
      if (k === 't') goToday();
      else if (e.key === 'ArrowLeft') step(-1);
      else if (e.key === 'ArrowRight') step(1);
      else if (k === 'd') setView('day');
      else if (k === 'w') setView('week');
      else if (k === 'm') setView('month');
      else if (k === 'a') setView('agenda');
      else if (k === 'n') create();
      else if (e.key === '?') setKeysOpen((v) => !v);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }); // re-bound every render: uses the current view / day

  const heading = view === 'month' ? date(day, locale, { month: 'long', year: 'numeric' })
    : view === 'week' ? `${date(from, locale, { day: 'numeric', ...(from.getMonth() !== addDays(to, -1).getMonth() ? { month: 'short' } : {}) })} – ${date(addDays(to, -1), locale, { day: 'numeric', month: 'short', year: 'numeric' })}`
    : view === 'agenda' ? `${date(from, locale, { day: 'numeric', month: 'short' })} – ${date(addDays(to, -1), locale, { day: 'numeric', month: 'short', year: 'numeric' })}`
    : date(day, locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const isCurrent = view === 'month' ? day.getMonth() === new Date().getMonth() && day.getFullYear() === new Date().getFullYear()
    : new Date() >= from && new Date() < to;
  const days = view === 'day' ? [day] : Array.from({ length: 7 }, (_, i) => addDays(monday(day), i));
  const total = events.length;
  const filtersActive = hidden.size > 0 || !showDone || !showBusy;

  const filters = (
    <CalendarFilters types={meta.data?.types ?? []} hidden={hidden} setHidden={setHidden} showBusy={showBusy} setShowBusy={setShowBusy}
      showDone={showDone} setShowDone={setShowDone} canAll={canAll} everyone={everyone} setEveryone={setEveryone} />
  );
  const btn = 'grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-border bg-surface text-muted transition hover:border-primary hover:text-text';

  return (
    <div className="lg:grid lg:grid-cols-[15.5rem_minmax(0,1fr)] lg:gap-5">
      {/* Side panel (desktop) */}
      <aside className="hidden space-y-5 lg:block">
        <button type="button" onClick={() => create()} className="flex w-full items-center justify-center gap-2 rounded-2xl bg-primary px-4 py-2.5 font-semibold text-white shadow-sm hover:bg-primary-600">
          <Plus size={18} /> {t('new')}
        </button>
        <div className="card p-3"><MiniMonth value={day} onPick={(d) => setDay(startOfDay(d))} marks={marks} /></div>
        <div className="card p-3">{filters}</div>
      </aside>

      <div className="min-w-0">
        {/* Toolbar */}
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h1 className="mr-1 text-xl font-bold lg:hidden">{t('title')}</h1>
          <button type="button" onClick={goToday} disabled={isCurrent} title={`${t('today')} (T)`}
            className="h-9 rounded-xl border border-border bg-surface px-3 text-sm font-medium hover:border-primary disabled:opacity-50">{t('today')}</button>
          <div className="flex">
            <button type="button" onClick={() => step(-1)} aria-label={t('prev')} title={`${t('prev')} (←)`} className={clsx(btn, 'rounded-r-none')}><ChevronLeft size={18} /></button>
            <button type="button" onClick={() => step(1)} aria-label={t('next')} title={`${t('next')} (→)`} className={clsx(btn, '-ml-px rounded-l-none')}><ChevronRight size={18} /></button>
          </div>
          <div className="min-w-0 basis-full sm:basis-auto sm:flex-1">
            <div className="truncate text-lg font-semibold capitalize leading-tight">{heading}</div>
            <div className="text-xs text-muted">
              {view === 'week' && <>{t('wk')} {isoWeek(from)} · </>}
              {t('events', { count: total })}{evQ.isFetching && ' · …'}
            </div>
          </div>
          <div className="flex rounded-xl border border-border bg-surface p-0.5" role="tablist">
            {VIEWS.map((v) => (
              <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)} title={`${t(v)} (${v[0].toUpperCase()})`}
                className={clsx('rounded-lg px-2.5 py-1 text-sm font-medium transition sm:px-3', view === v ? 'bg-primary text-white shadow-sm' : 'text-muted hover:text-text')}>{t(v)}</button>
            ))}
          </div>
          <div className="relative flex gap-1.5">
            <button type="button" onClick={() => setFiltersOpen((v) => !v)} aria-label={t('filters')} title={t('filters')} className={clsx(btn, 'relative lg:hidden', filtersOpen && 'border-primary text-primary')}>
              <SlidersHorizontal size={17} />{filtersActive && <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-primary" />}
            </button>
            <button type="button" onClick={() => setSyncOpen(true)} aria-label={ts('title')} title={ts('title')} className={btn}><RefreshCw size={17} /></button>
            <button type="button" onClick={() => setKeysOpen((v) => !v)} aria-label={t('shortcuts')} title={`${t('shortcuts')} (?)`} className={clsx(btn, 'hidden md:grid')}><Keyboard size={17} /></button>
            <button type="button" onClick={() => create()} aria-label={t('new')} title={`${t('new')} (N)`} className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-primary text-white shadow-sm hover:bg-primary-600 lg:hidden"><Plus size={19} /></button>
            {keysOpen && <ShortcutsHint onClose={() => setKeysOpen(false)} />}
          </div>
        </div>

        {/* Filters + mini month (phone / tablet) */}
        {filtersOpen && (
          <div className="card mb-3 grid gap-4 p-3 sm:grid-cols-2 lg:hidden">
            <MiniMonth value={day} onPick={(d) => { setDay(startOfDay(d)); }} marks={marks} />
            {filters}
          </div>
        )}

        {(view === 'day' || view === 'week') && (
          <TimeGrid days={days} events={events} busy={busy} everyone={all}
            onOpen={(id) => setEditor({ id })} onCreate={(at) => create(at)} onMove={move} />
        )}
        {view === 'month' && (<>
          <MonthGrid anchor={day} selected={day} events={events} busy={busy} onSelect={(d) => setDay(startOfDay(d))}
            onOpenDay={openDay} onOpen={(id) => setEditor({ id })} onCreate={(d) => { const x = new Date(d); x.setHours(9, 0, 0, 0); create(x); }} />
          {/* phone: the selected day's list under the grid */}
          <div className="mt-3 md:hidden">
            <Agenda from={day} days={1} events={events} busy={busy} everyone={all} onOpen={(id) => setEditor({ id })} />
          </div>
        </>)}
        {view === 'agenda' && <Agenda from={from} days={AGENDA_DAYS} events={events} busy={busy} everyone={all} onOpen={(id) => setEditor({ id })} />}
        {(view === 'day' || view === 'week') && <p className="mt-2 hidden text-xs text-muted md:block">{t('gridHint')}</p>}
      </div>

      {syncOpen && <CalendarSyncDialog onClose={() => setSyncOpen(false)} />}
      {editor && <ActivityEditor id={editor.id} preset={editor.id ? undefined : { due_at: editor.due, type: 'meeting' }} onClose={() => setEditor(null)} />}
    </div>
  );
}
