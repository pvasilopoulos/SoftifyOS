'use client';
// Date + time with a 24-hour clock everywhere (a browser's <input type="datetime-local"> follows the operating
// system and may show AM/PM). Same value as datetime-local: "YYYY-MM-DDTHH:mm" ('' = empty).
import { useEffect, useId, useState } from 'react';
import clsx from 'clsx';

const TIMES = Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`);

/** "930", "9:3", "09.30", "21" → "09:30" / "21:00"; null when it is not a time */
export function normTime(s: string): string | null {
  const x = s.trim().replace(/[.,h ]/g, ':');
  if (!x) return null;
  let h: number, m: number;
  if (x.includes(':')) { const [a, b = '0'] = x.split(':'); h = Number(a); m = Number(b.padEnd(2, '0').slice(0, 2)); }
  else if (/^\d{1,2}$/.test(x)) { h = Number(x); m = 0; }
  else if (/^\d{3,4}$/.test(x)) { h = Number(x.slice(0, -2)); m = Number(x.slice(-2)); }
  else return null;
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function DateTime24({ id, value, onChange, className, invalid, disabled, min, ariaLabel, defaultTime = '09:00' }: {
  id?: string; value: string; onChange: (v: string) => void; className?: string; invalid?: boolean; disabled?: boolean; min?: string;
  ariaLabel?: string; defaultTime?: string;
}) {
  const list = useId();
  const d = value ? value.slice(0, 10) : '';
  const tm = value ? value.slice(11, 16) : '';
  const [text, setText] = useState(tm);
  useEffect(() => { setText(tm); }, [tm]);
  const commit = (raw: string) => {
    const n = normTime(raw);
    if (!raw.trim()) { setText(tm); return; }
    if (!n) { setText(tm); return; }
    setText(n);
    onChange(`${d || new Date().toLocaleDateString('en-CA')}T${n}`);
  };
  return (
    <div className="flex gap-2">
      <input id={id} type="date" className={clsx(className, 'min-w-0 flex-1')} aria-invalid={invalid} disabled={disabled} aria-label={ariaLabel}
        min={min ? min.slice(0, 10) : undefined} value={d}
        onChange={(e) => onChange(e.target.value ? `${e.target.value}T${tm || defaultTime}` : '')} />
      <input type="text" inputMode="numeric" autoComplete="off" placeholder="--:--" list={list} aria-invalid={invalid} disabled={disabled}
        aria-label={ariaLabel ? `${ariaLabel} (hh:mm)` : undefined}
        className={clsx(className, '!w-[5.75rem] shrink-0 text-center tabular-nums')} value={text}
        onChange={(e) => { setText(e.target.value); const n = /^\d{2}:\d{2}$/.test(e.target.value) ? normTime(e.target.value) : null; if (n && d) onChange(`${d}T${n}`); }}
        onBlur={(e) => commit(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit((e.target as HTMLInputElement).value); } }} />
      <datalist id={list}>{TIMES.map((x) => <option key={x} value={x} />)}</datalist>
    </div>
  );
}
