'use client';
// Calendar: day / week time grid (24-hour clock, drag to move, drag the lower edge to change the duration,
// click an empty slot to add), month grid, agenda list, mini month, filters by type and keyboard shortcuts.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent } from 'react';
import clsx from 'clsx';
import { useLocale, useTranslations } from 'next-intl';
import { CalendarDays, CheckCircle2, ChevronLeft, ChevronRight, Flag, Keyboard, MapPin, Plus, Users, X } from 'lucide-react';
import type { CalEvent } from '@/lib/api';
import { date, time } from '@/lib/format';
import type { CrmType } from '@/lib/crm';
import { ProviderLogo, type BusyBlock } from './calendar-sync';

export type Ev = CalEvent & {
  status?: string; all_day?: boolean; priority?: number; type_icon?: string | null; type_color?: string | null; type_name?: string | null;
  customer_id?: string | null; owner_id?: string; owner_name?: string | null; can_edit?: boolean;
};
export type View = 'day' | 'week' | 'month' | 'agenda';

const HOUR = 48;                       // px per hour in the time grid
const PX = HOUR / 60;                  // px per minute
const SNAP = 15;                       // minutes
const AGENDA_DAYS = 30;

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const monday = (d: Date) => addDays(startOfDay(d), -((d.getDay() + 6) % 7));
const key = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const minutesOf = (d: Date) => d.getHours() * 60 + d.getMinutes();
const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
/** ISO-8601 week number */
export function isoWeek(d: Date) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - y0.getTime()) / 86_400_000 + 1) / 7);
}
/** Colour of an activity type (theme tokens: primary, info, success …) */
const evStyle = (c?: string | null): CSSProperties => {
  const v = c && c !== 'muted' ? `var(--${c})` : 'var(--muted)';
  return { borderColor: v, background: `color-mix(in srgb, ${v} 14%, var(--surface))`, ['--ev' as string]: v };
};
const hatch = 'bg-[repeating-linear-gradient(135deg,transparent,transparent_5px,var(--surface-2)_5px,var(--surface-2)_10px)]';

/** The range to fetch for a view */
export function rangeOf(view: View, day: Date): [Date, Date] {
  if (view === 'day') return [startOfDay(day), addDays(day, 1)];
  if (view === 'week') { const s = monday(day); return [s, addDays(s, 7)]; }
  if (view === 'agenda') return [startOfDay(day), addDays(day, AGENDA_DAYS)];
  const s = monday(new Date(day.getFullYear(), day.getMonth(), 1));
  return [s, addDays(s, 42)];
}

/** Side-by-side columns for overlapping events of one day */
function layout(items: { id: string; s: number; e: number }[]) {
  const out = new Map<string, { col: number; cols: number }>();
  const sorted = [...items].sort((a, b) => a.s - b.s || b.e - a.e);
  let cluster: { id: string; s: number; e: number; col: number }[] = [];
  let end = -1;
  const flush = () => { const n = Math.max(1, ...cluster.map((c) => c.col + 1)); cluster.forEach((c) => out.set(c.id, { col: c.col, cols: n })); cluster = []; };
  for (const it of sorted) {
    if (it.s >= end) { flush(); end = -1; }
    const used = new Set(cluster.filter((c) => c.e > it.s).map((c) => c.col));
    let col = 0; while (used.has(col)) col++;
    cluster.push({ ...it, col });
    end = Math.max(end, it.e);
  }
  flush();
  return out;
}

// --------------------------------------------------------------------------------------------- mini month
export function MiniMonth({ value, onPick, marks }: { value: Date; onPick: (d: Date) => void; marks: Set<string> }) {
  const locale = useLocale();
  const [month, setMonth] = useState(() => new Date(value.getFullYear(), value.getMonth(), 1));
  useEffect(() => { setMonth(new Date(value.getFullYear(), value.getMonth(), 1)); }, [value]);
  const start = monday(month);
  const today = new Date();
  return (
    <div className="select-none">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-sm font-semibold capitalize">{date(month, locale, { month: 'long', year: 'numeric' })}</span>
        <span className="flex">
          <button type="button" aria-label="prev" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} className="grid h-7 w-7 place-items-center rounded-lg text-muted hover:bg-surface-2"><ChevronLeft size={16} /></button>
          <button type="button" aria-label="next" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} className="grid h-7 w-7 place-items-center rounded-lg text-muted hover:bg-surface-2"><ChevronRight size={16} /></button>
        </span>
      </div>
      <div className="grid grid-cols-[1.5rem_repeat(7,1fr)] text-center text-xs">
        <span />
        {Array.from({ length: 7 }, (_, i) => <span key={i} className="py-1 text-[10px] uppercase text-muted">{date(addDays(new Date(2024, 0, 1), i), locale, { weekday: 'narrow' })}</span>)}
        {Array.from({ length: 6 }, (_, w) => (
          <MiniWeek key={w} start={addDays(start, w * 7)} month={month} value={value} today={today} marks={marks} onPick={onPick} />
        ))}
      </div>
    </div>
  );
}
function MiniWeek({ start, month, value, today, marks, onPick }: { start: Date; month: Date; value: Date; today: Date; marks: Set<string>; onPick: (d: Date) => void }) {
  return (<>
    <span className="grid place-items-center text-[10px] text-muted/70 tabular">{isoWeek(start)}</span>
    {Array.from({ length: 7 }, (_, i) => {
      const d = addDays(start, i);
      const sel = sameDay(d, value), isToday = sameDay(d, today);
      return (
        <button key={i} type="button" onClick={() => onPick(d)}
          className={clsx('relative mx-auto grid h-7 w-7 place-items-center rounded-full tabular transition',
            sel ? 'bg-primary font-semibold text-white' : isToday ? 'font-bold text-primary ring-1 ring-primary' : d.getMonth() === month.getMonth() ? 'hover:bg-surface-2' : 'text-muted/50 hover:bg-surface-2')}>
          {d.getDate()}
          {marks.has(key(d)) && !sel && <span className="absolute bottom-0.5 h-1 w-1 rounded-full bg-primary" />}
        </button>
      );
    })}
  </>);
}

// --------------------------------------------------------------------------------------------- time grid
type Drag = { id: string; mode: 'move' | 'resize'; x0: number; y0: number; col0: number; dMin: number; dDay: number; moved: boolean };

export function TimeGrid({ days, events, busy, everyone, onOpen, onCreate, onMove }: {
  days: Date[]; events: Ev[]; busy: BusyBlock[]; everyone: boolean;
  onOpen: (id: string) => void; onCreate: (at: Date) => void; onMove: (e: Ev, start: Date, durationMin: number) => void;
}) {
  const t = useTranslations('calendar');
  const locale = useLocale();
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => new Date());
  const [drag, setDrag] = useState<Drag | null>(null);
  useEffect(() => { const i = setInterval(() => setNow(new Date()), 60_000); return () => clearInterval(i); }, []);
  // Open at 07:00, or an hour before now when today is shown
  useEffect(() => {
    const showsToday = days.some((d) => sameDay(d, new Date()));
    const m = showsToday ? Math.max(0, minutesOf(new Date()) - 90) : 7 * 60;
    scroller.current?.scrollTo({ top: m * PX });
  }, [days.length, days[0]?.getTime()]); // eslint-disable-line react-hooks/exhaustive-deps

  const timed = events.filter((e) => !e.all_day);
  const allDay = events.filter((e) => e.all_day);
  const busyTimed = busy.filter((b) => !b.all_day);
  const busyAllDay = busy.filter((b) => b.all_day);
  const perDay = days.map((d) => {
    const evs = timed.filter((e) => sameDay(new Date(e.starts_at), d));
    const bs = busyTimed.filter((b) => sameDay(new Date(b.starts_at), d));
    const lay = layout([
      ...evs.map((e) => ({ id: e.id, s: minutesOf(new Date(e.starts_at)), e: minutesOf(new Date(e.starts_at)) + Math.max(20, (new Date(e.ends_at).getTime() - new Date(e.starts_at).getTime()) / 60000) })),
      ...bs.map((b) => ({ id: `b:${b.id}`, s: minutesOf(new Date(b.starts_at)), e: minutesOf(new Date(b.starts_at)) + Math.max(20, (new Date(b.ends_at).getTime() - new Date(b.starts_at).getTime()) / 60000) })),
    ]);
    return { d, evs, bs, lay };
  });

  const colWidth = () => (scroller.current ? (scroller.current.clientWidth - 56) / days.length : 1);
  const startDrag = (ev: RPointerEvent, e: Ev, mode: Drag['mode'], col: number) => {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    if (!e.can_edit) { if (mode === 'move') setDrag({ id: e.id, mode, x0: ev.clientX, y0: ev.clientY, col0: col, dMin: 0, dDay: 0, moved: false }); return; }
    (ev.target as HTMLElement).setPointerCapture(ev.pointerId);
    setDrag({ id: e.id, mode, x0: ev.clientX, y0: ev.clientY, col0: col, dMin: 0, dDay: 0, moved: false });
  };
  const moveDrag = (ev: RPointerEvent) => {
    if (!drag) return;
    const dx = ev.clientX - drag.x0, dy = ev.clientY - drag.y0;
    const moved = drag.moved || Math.abs(dx) > 4 || Math.abs(dy) > 4;
    const e = events.find((x) => x.id === drag.id);
    if (!e?.can_edit) { setDrag({ ...drag, moved }); return; }
    const dMin = Math.round(dy / PX / SNAP) * SNAP;
    const dDay = drag.mode === 'move' ? Math.max(-drag.col0, Math.min(days.length - 1 - drag.col0, Math.round(dx / colWidth()))) : 0;
    if (dMin !== drag.dMin || dDay !== drag.dDay || moved !== drag.moved) setDrag({ ...drag, dMin, dDay, moved });
  };
  const endDrag = () => {
    if (!drag) return;
    const e = events.find((x) => x.id === drag.id);
    setDrag(null);
    if (!e) return;
    if (!drag.moved) { onOpen(e.id); return; }
    if (!e.can_edit || (drag.dMin === 0 && drag.dDay === 0)) return;
    const s = new Date(e.starts_at);
    const dur = Math.round((new Date(e.ends_at).getTime() - s.getTime()) / 60000);
    if (drag.mode === 'move') {
      const n = addDays(s, drag.dDay); n.setHours(s.getHours(), s.getMinutes() + drag.dMin, 0, 0);
      onMove(e, n, dur);
    } else onMove(e, s, Math.max(SNAP, dur + drag.dMin));
  };
  const geom = (e: Ev) => {
    const s = new Date(e.starts_at);
    let top = minutesOf(s), len = Math.max(20, (new Date(e.ends_at).getTime() - s.getTime()) / 60000), shift = 0;
    if (drag?.id === e.id && drag.moved && e.can_edit) {
      if (drag.mode === 'move') { top = Math.max(0, Math.min(24 * 60 - SNAP, top + drag.dMin)); shift = drag.dDay; }
      else len = Math.max(SNAP, len + drag.dMin);
    }
    return { top, len, shift };
  };
  const clickSlot = (ev: React.MouseEvent<HTMLDivElement>, d: Date) => {
    if (ev.target !== ev.currentTarget) return;
    const y = ev.clientY - ev.currentTarget.getBoundingClientRect().top;
    const m = Math.min(24 * 60 - 30, Math.floor(y / PX / 30) * 30);
    const at = new Date(d); at.setHours(0, m, 0, 0);
    onCreate(at);
  };
  const nowM = minutesOf(now);

  return (
    <div className="card overflow-hidden p-0">
      {/* Day headers + all-day row */}
      <div className="grid border-b border-border" style={{ gridTemplateColumns: `3.5rem repeat(${days.length}, minmax(0, 1fr))` }}>
        <div className="flex items-end justify-center pb-1 text-[10px] text-muted">{days.length > 1 ? `${t('wk')} ${isoWeek(days[0])}` : ''}</div>
        {days.map((d) => {
          const today = sameDay(d, now);
          return (
            <div key={key(d)} className="border-l border-border px-1 py-2 text-center">
              <div className={clsx('text-[11px] uppercase tracking-wide', today ? 'font-semibold text-primary' : 'text-muted')}>{date(d, locale, { weekday: days.length > 1 ? 'short' : 'long' })}</div>
              <div className={clsx('mx-auto mt-0.5 grid h-8 w-8 place-items-center rounded-full text-lg tabular', today ? 'bg-primary font-semibold text-white' : 'font-medium')}>{d.getDate()}</div>
            </div>
          );
        })}
        <div className="flex items-center justify-center border-t border-border text-[10px] text-muted">{t('allDayShort')}</div>
        {days.map((d) => (
          <div key={key(d)} className="min-h-[1.75rem] space-y-0.5 border-l border-t border-border p-0.5">
            {allDay.filter((e) => sameDay(new Date(e.starts_at), d)).map((e) => (
              <button key={e.id} type="button" onClick={() => onOpen(e.id)} style={evStyle(e.type_color)}
                className={clsx('block w-full truncate rounded-md border-l-[3px] px-1.5 py-0.5 text-left text-xs font-medium', e.status === 'done' && 'line-through opacity-60')}>{e.title}</button>
            ))}
            {busyAllDay.filter((b) => sameDay(new Date(b.starts_at), d)).map((b) => (
              <div key={b.id} className={clsx('flex items-center gap-1 truncate rounded-md border border-dashed border-border px-1.5 py-0.5 text-xs text-muted', hatch)}>
                <ProviderLogo p={b.provider} size={11} /> <span className="truncate">{b.title || t('busy')}</span>
              </div>
            ))}
          </div>
        ))}
      </div>

      {/* Hours */}
      <div ref={scroller} className="relative h-[calc(100dvh-16rem)] min-h-[24rem] overflow-y-auto overscroll-contain">
        <div className="grid" style={{ gridTemplateColumns: `3.5rem repeat(${days.length}, minmax(0, 1fr))`, height: 24 * HOUR }}>
          <div className="relative">
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} className="absolute right-2 -translate-y-1/2 text-[11px] tabular text-muted" style={{ top: h * HOUR }}>{h ? hhmm(h * 60) : ''}</span>
            ))}
            {days.some((d) => sameDay(d, now)) && (
              <span className="absolute right-1 z-10 -translate-y-1/2 rounded bg-danger px-1 text-[10px] font-semibold tabular text-white" style={{ top: nowM * PX }}>{hhmm(nowM)}</span>
            )}
          </div>
          <div className="contents">
            {perDay.map(({ d, evs, bs, lay }, ci) => {
              const today = sameDay(d, now);
              const weekend = d.getDay() === 0 || d.getDay() === 6;
              return (
                <div key={key(d)} onClick={(ev) => clickSlot(ev, d)}
                  title={t('clickToAdd')}
                  className={clsx('relative cursor-cell border-l border-border', weekend && 'bg-surface-2/40')}
                  style={{ backgroundImage: `linear-gradient(to bottom, var(--border) 1px, transparent 1px), linear-gradient(to bottom, color-mix(in srgb, var(--border) 45%, transparent) 1px, transparent 1px)`, backgroundSize: `100% ${HOUR}px, 100% ${HOUR / 2}px` }}>
                  {/* outside working hours */}
                  <div className="pointer-events-none absolute inset-x-0 top-0 bg-surface-2/50" style={{ height: 8 * HOUR }} />
                  <div className="pointer-events-none absolute inset-x-0 bg-surface-2/50" style={{ top: 18 * HOUR, height: 6 * HOUR }} />
                  {bs.map((b) => {
                    const s = new Date(b.starts_at), g = lay.get(`b:${b.id}`)!;
                    const len = Math.max(20, (new Date(b.ends_at).getTime() - s.getTime()) / 60000);
                    return (
                      <div key={b.id} className={clsx('pointer-events-none absolute overflow-hidden rounded-md border border-dashed border-border px-1.5 py-0.5 text-[11px] text-muted', hatch)}
                        style={{ top: minutesOf(s) * PX, height: len * PX - 2, left: `calc(${(g.col / g.cols) * 100}% + 2px)`, width: `calc(${100 / g.cols}% - 4px)` }}>
                        <div className="flex items-center gap-1 truncate font-medium text-text/80"><ProviderLogo p={b.provider} size={11} /> {b.title || t('busy')}</div>
                        <div className="tabular">{time(b.starts_at, locale)}–{time(b.ends_at, locale)}</div>
                      </div>
                    );
                  })}
                  {evs.map((e) => {
                    const g = lay.get(e.id)!;
                    const { top, len, shift } = geom(e);
                    const dragging = drag?.id === e.id && drag.moved && e.can_edit;
                    const s = new Date(e.starts_at);
                    const showStart = dragging && drag.mode === 'move' ? hhmm(top) : time(s, locale);
                    const showEnd = hhmm(top + len);
                    const short = len < 40;
                    return (
                      <div key={e.id} role="button" tabIndex={0} onKeyDown={(k) => { if (k.key === 'Enter') onOpen(e.id); }}
                        onPointerDown={(ev) => startDrag(ev, e, 'move', ci)} onPointerMove={(ev) => { ev.stopPropagation(); moveDrag(ev); }}
                        onPointerUp={(ev) => { ev.stopPropagation(); endDrag(); }} onPointerCancel={() => setDrag(null)}
                        style={{ ...evStyle(e.type_color), top: top * PX + 1, height: len * PX - 2, left: `calc(${(dragging ? 0 : g.col / g.cols) * 100}% + ${shift * 100}% + 2px)`, width: dragging ? 'calc(100% - 4px)' : `calc(${100 / g.cols}% - 4px)` }}
                        title={`${showStart}–${showEnd} ${e.title}${e.customer_name ? ` · ${e.customer_name}` : ''}`}
                        className={clsx('group absolute select-none md:touch-none overflow-hidden rounded-md border-l-[3px] px-1.5 text-left text-xs shadow-sm outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-primary',
                          short ? 'py-0' : 'py-1', e.can_edit ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer',
                          dragging && 'z-20 shadow-lg ring-2 ring-[var(--ev)]', e.status === 'done' && !dragging && 'opacity-60')}>
                        <div className={clsx('flex items-center gap-1 font-semibold leading-tight', short && 'truncate')}>
                          {e.status === 'done' && <CheckCircle2 size={11} className="shrink-0 text-success" />}
                          {(e.priority ?? 0) >= 3 && <Flag size={10} className="shrink-0 text-danger" />}
                          <span className={clsx('truncate', e.status === 'done' && 'line-through')}>{short ? `${showStart} ${e.title}` : e.title}</span>
                        </div>
                        {!short && <div className="truncate tabular text-[11px] text-muted">{showStart}–{showEnd}</div>}
                        {len >= 60 && (e.customer_name || e.location) && <div className="truncate text-[11px] text-muted">{e.customer_name ?? e.location}</div>}
                        {len >= 75 && everyone && e.owner_name && <div className="truncate text-[11px] text-muted">{e.owner_name}</div>}
                        {e.can_edit && (
                          <span onPointerDown={(ev) => startDrag(ev, e, 'resize', ci)} onPointerMove={(ev) => { ev.stopPropagation(); moveDrag(ev); }} onPointerUp={(ev) => { ev.stopPropagation(); endDrag(); }}
                            className="absolute inset-x-0 bottom-0 h-2 cursor-ns-resize opacity-0 group-hover:opacity-100" aria-hidden>
                            <span className="mx-auto mt-0.5 block h-0.5 w-6 rounded-full bg-[var(--ev)]" />
                          </span>
                        )}
                      </div>
                    );
                  })}
                  {today && (
                    <div className="pointer-events-none absolute inset-x-0 z-10 border-t-2 border-danger" style={{ top: nowM * PX }}>
                      <span className="absolute -left-1.5 -top-[6px] h-2.5 w-2.5 rounded-full bg-danger" />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------------------------- month
export function MonthGrid({ anchor, selected, events, busy, onSelect, onOpenDay, onOpen, onCreate }: {
  anchor: Date; selected: Date; events: Ev[]; busy: BusyBlock[];
  onSelect: (d: Date) => void; onOpenDay: (d: Date) => void; onOpen: (id: string) => void; onCreate: (d: Date) => void;
}) {
  const t = useTranslations('calendar');
  const locale = useLocale();
  const start = monday(new Date(anchor.getFullYear(), anchor.getMonth(), 1));
  const today = new Date();
  const byDay = useMemo(() => {
    const m = new Map<string, Ev[]>();
    for (const e of events) { const k = key(new Date(e.starts_at)); m.set(k, [...(m.get(k) ?? []), e]); }
    return m;
  }, [events]);
  const busyDays = useMemo(() => new Set(busy.map((b) => key(new Date(b.starts_at)))), [busy]);
  return (
    <div className="card overflow-hidden p-0">
      <div className="grid grid-cols-[2rem_repeat(7,minmax(0,1fr))] border-b border-border text-center">
        <span />
        {Array.from({ length: 7 }, (_, i) => <div key={i} className="border-l border-border py-2 text-[11px] uppercase tracking-wide text-muted">{date(addDays(new Date(2024, 0, 1), i), locale, { weekday: 'short' })}</div>)}
      </div>
      {Array.from({ length: 6 }, (_, w) => (
        <div key={w} className="grid grid-cols-[2rem_repeat(7,minmax(0,1fr))] border-b border-border last:border-b-0">
          <div className="pt-2 text-center text-[10px] tabular text-muted/70">{isoWeek(addDays(start, w * 7))}</div>
          {Array.from({ length: 7 }, (_, i) => {
            const d = addDays(start, w * 7 + i);
            const list = (byDay.get(key(d)) ?? []).sort((a, b) => Number(!!b.all_day) - Number(!!a.all_day) || a.starts_at.localeCompare(b.starts_at));
            const inMonth = d.getMonth() === anchor.getMonth();
            const isToday = sameDay(d, today), sel = sameDay(d, selected);
            return (
              <div key={i} onClick={() => onSelect(d)} onDoubleClick={() => onCreate(d)}
                className={clsx('group relative min-h-[3.5rem] cursor-pointer border-l border-border p-1 md:min-h-[7.5rem]', !inMonth && 'bg-surface-2/40', sel && 'bg-primary-soft/40')}>
                <div className="flex items-center justify-between">
                  <button type="button" onClick={(ev) => { ev.stopPropagation(); onOpenDay(d); }} title={t('openDay')}
                    className={clsx('grid h-7 w-7 place-items-center rounded-full text-sm tabular hover:bg-surface-2', isToday ? 'bg-primary font-semibold text-white hover:bg-primary' : inMonth ? 'font-medium' : 'text-muted/60')}>{d.getDate()}</button>
                  <button type="button" onClick={(ev) => { ev.stopPropagation(); onCreate(d); }} aria-label={t('new')}
                    className="hidden h-6 w-6 place-items-center rounded-md text-muted opacity-0 hover:bg-surface-2 hover:text-primary group-hover:opacity-100 md:grid"><Plus size={14} /></button>
                </div>
                {/* phone: dots */}
                <div className="mt-0.5 flex flex-wrap justify-center gap-0.5 md:hidden">
                  {list.slice(0, 4).map((e) => <span key={e.id} className="h-1.5 w-1.5 rounded-full" style={{ background: `var(--${e.type_color ?? 'primary'})` }} />)}
                  {!list.length && busyDays.has(key(d)) && <span className="h-1.5 w-1.5 rounded-full bg-muted/50" />}
                </div>
                {/* desktop: chips */}
                <div className="mt-0.5 hidden space-y-0.5 md:block">
                  {list.slice(0, 3).map((e) => (
                    <button key={e.id} type="button" onClick={(ev) => { ev.stopPropagation(); onOpen(e.id); }}
                      className={clsx('flex w-full items-center gap-1 truncate rounded px-1 py-0.5 text-left text-xs hover:bg-surface-2', e.all_day && 'font-medium', e.status === 'done' && 'opacity-60')}
                      style={e.all_day ? evStyle(e.type_color) : undefined}>
                      {!e.all_day && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: `var(--${e.type_color ?? 'primary'})` }} />}
                      {!e.all_day && <span className="shrink-0 tabular text-muted">{time(e.starts_at, locale)}</span>}
                      <span className={clsx('truncate', e.status === 'done' && 'line-through')}>{e.title}</span>
                    </button>
                  ))}
                  {list.length > 3 && <button type="button" onClick={(ev) => { ev.stopPropagation(); onOpenDay(d); }} className="px-1 text-xs font-medium text-muted hover:text-primary">{t('more', { n: list.length - 3 })}</button>}
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// --------------------------------------------------------------------------------------------- agenda
export function Agenda({ from, days, events, busy, everyone, onOpen }: { from: Date; days: number; events: Ev[]; busy: BusyBlock[]; everyone: boolean; onOpen: (id: string) => void }) {
  const t = useTranslations('calendar');
  const locale = useLocale();
  const today = new Date();
  const groups = Array.from({ length: days }, (_, i) => addDays(from, i)).map((d) => ({
    d,
    rows: [
      ...events.filter((e) => sameDay(new Date(e.starts_at), d)).map((e) => ({ k: 'e' as const, at: e.all_day ? '' : e.starts_at, e })),
      ...busy.filter((b) => sameDay(new Date(b.starts_at), d)).map((b) => ({ k: 'b' as const, at: b.all_day ? '' : b.starts_at, b })),
    ].sort((x, y) => x.at.localeCompare(y.at)),
  })).filter((g) => g.rows.length);
  if (!groups.length) return <div className="card py-16 text-center text-muted"><CalendarDays className="mx-auto mb-2 opacity-40" size={36} />{t('emptyRange')}</div>;
  return (
    <div className="card divide-y divide-border p-0">
      {groups.map(({ d, rows }) => (
        <section key={key(d)} className="flex flex-col gap-1 p-3 sm:flex-row sm:gap-4">
          <div className="flex w-36 shrink-0 items-baseline gap-2 sm:block">
            <div className={clsx('text-2xl font-semibold tabular leading-none', sameDay(d, today) && 'text-primary')}>{d.getDate()}</div>
            <div className="text-xs uppercase tracking-wide text-muted">{date(d, locale, { weekday: 'long' })} · {date(d, locale, { month: 'short' })}</div>
            {sameDay(d, today) && <span className="mt-1 inline-block rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-white">{t('today')}</span>}
          </div>
          <ul className="min-w-0 flex-1 space-y-1">
            {rows.map((r) => r.k === 'e' ? (
              <li key={r.e.id}>
                <button type="button" onClick={() => onOpen(r.e.id)} className={clsx('flex w-full items-start gap-3 rounded-xl px-2 py-1.5 text-left hover:bg-surface-2', r.e.status === 'done' && 'opacity-60')}>
                  <span className="w-24 shrink-0 pt-0.5 text-sm tabular text-muted">{r.e.all_day ? t('allDay') : `${time(r.e.starts_at, locale)}–${time(r.e.ends_at, locale)}`}</span>
                  <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: `var(--${r.e.type_color ?? 'primary'})` }} />
                  <span className="min-w-0 flex-1">
                    <span className={clsx('flex items-center gap-1.5 font-medium', r.e.status === 'done' && 'line-through')}>
                      {(r.e.priority ?? 0) >= 3 && <Flag size={12} className="shrink-0 text-danger" />}{r.e.title}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
                      {r.e.type_name && <span>{r.e.type_name}</span>}
                      {r.e.customer_name && <span className="flex items-center gap-1"><Users size={11} />{r.e.customer_name}</span>}
                      {r.e.location && <span className="flex items-center gap-1"><MapPin size={11} />{r.e.location}</span>}
                      {everyone && r.e.owner_name && <span>· {r.e.owner_name}</span>}
                    </span>
                  </span>
                  {r.e.status === 'done' && <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-success" />}
                </button>
              </li>
            ) : (
              <li key={`b-${r.b.id}`} className="flex items-start gap-3 rounded-xl px-2 py-1.5 text-muted">
                <span className="w-24 shrink-0 pt-0.5 text-sm tabular">{r.b.all_day ? t('allDay') : `${time(r.b.starts_at, locale)}–${time(r.b.ends_at, locale)}`}</span>
                <span className="mt-0.5 shrink-0"><ProviderLogo p={r.b.provider} size={14} /></span>
                <span className="min-w-0 flex-1 truncate text-sm">{r.b.title || t('busy')} <span className="text-xs">· {t('busy')}</span></span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

// --------------------------------------------------------------------------------------------- filters
export function CalendarFilters({ types, hidden, setHidden, showBusy, setShowBusy, showDone, setShowDone, canAll, everyone, setEveryone }: {
  types: CrmType[]; hidden: Set<string>; setHidden: (s: Set<string>) => void;
  showBusy: boolean; setShowBusy: (v: boolean) => void; showDone: boolean; setShowDone: (v: boolean) => void;
  canAll: boolean; everyone: boolean; setEveryone: (v: boolean) => void;
}) {
  const t = useTranslations('calendar');
  const box = 'h-4 w-4 shrink-0 accent-[var(--primary)]';
  return (
    <div className="space-y-4 text-sm">
      {canAll && (
        <div>
          <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted">{t('whose')}</div>
          <div className="flex rounded-xl bg-surface-2 p-0.5">
            {[false, true].map((v) => (
              <button key={String(v)} type="button" onClick={() => setEveryone(v)}
                className={clsx('flex-1 rounded-lg px-2 py-1 text-xs font-medium', everyone === v ? 'bg-surface shadow-sm' : 'text-muted')}>{v ? t('everyone') : t('mine')}</button>
            ))}
          </div>
        </div>
      )}
      <div>
        <div className="mb-1.5 flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-muted">
          {t('types')}
          {hidden.size > 0 && <button type="button" onClick={() => setHidden(new Set())} className="font-normal normal-case text-primary">{t('showAll')}</button>}
        </div>
        <ul className="space-y-1">
          {types.filter((x) => x.active).map((x) => (
            <li key={x.key}>
              <label className="flex cursor-pointer items-center gap-2 rounded-lg px-1 py-0.5 hover:bg-surface-2">
                <input type="checkbox" className="peer sr-only" checked={!hidden.has(x.key)}
                  onChange={() => { const n = new Set(hidden); if (n.has(x.key)) n.delete(x.key); else n.add(x.key); setHidden(n); }} />
                <span className="grid h-4 w-4 shrink-0 place-items-center rounded border-2 text-white" style={{ borderColor: `var(--${x.color})`, background: hidden.has(x.key) ? 'transparent' : `var(--${x.color})` }}>
                  {!hidden.has(x.key) && <svg viewBox="0 0 12 12" className="h-2.5 w-2.5"><path d="M2 6.5 5 9l5-6" fill="none" stroke="currentColor" strokeWidth="2" /></svg>}
                </span>
                <span className="truncate">{x.name}</span>
              </label>
            </li>
          ))}
        </ul>
      </div>
      <div className="space-y-1.5">
        <label className="flex items-center gap-2"><input type="checkbox" className={box} checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> {t('showDone')}</label>
        <label className="flex items-center gap-2"><input type="checkbox" className={box} checked={showBusy} onChange={(e) => setShowBusy(e.target.checked)} /> {t('showBusy')}</label>
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------------------------- shortcuts
export function ShortcutsHint({ onClose }: { onClose: () => void }) {
  const t = useTranslations('calendar');
  const rows: [string, string][] = [['T', t('k_today')], ['← →', t('k_step')], ['D', t('day')], ['W', t('week')], ['M', t('month')], ['A', t('agenda')], ['N', t('new')], ['?', t('k_help')]];
  return (
    <div className="card absolute right-0 top-11 z-30 w-60 p-3 text-sm shadow-xl">
      <div className="mb-2 flex items-center justify-between font-semibold"><span className="flex items-center gap-1.5"><Keyboard size={15} /> {t('shortcuts')}</span>
        <button type="button" onClick={onClose} aria-label="close" className="text-muted"><X size={15} /></button></div>
      <ul className="space-y-1">{rows.map(([k, l]) => <li key={k} className="flex justify-between gap-2"><span className="text-muted">{l}</span><kbd className="rounded border border-border bg-surface-2 px-1.5 text-xs">{k}</kbd></li>)}</ul>
    </div>
  );
}

export { addDays, startOfDay, sameDay, monday, key as dayKey, AGENDA_DAYS };
