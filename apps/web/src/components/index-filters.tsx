'use client';
// Filters of the index pages. Which filters a user sees comes from Settings → Indexes
// (organisation → role → user); values persist for the browser session.
import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'next-intl';
import { Check, ListFilter, Search, X } from 'lucide-react';
import { api } from '@/lib/api';
import { tabStore } from '@/lib/tab-store';
import { useMe } from './app-shell';
import { Popover } from './customer-views';
import type { LookupValue } from './lookup-select';
import { SearchSelect } from './search-select';

export type IndexKey = 'customers' | 'tree' | 'stores';
type Kind =
  | { t: 'enum'; values: readonly string[]; label: (v: string) => string }
  | { t: 'name' | 'id'; list: string }
  | { t: 'city'; source: 'customers' | 'branches' }
  | { t: 'manager' } | { t: 'bool' } | { t: 'range' }
  | { t: 'text' };
type CustomFilter = { key: string; type: string; label: { el?: string; en?: string }; options: string[] };

/** Custom fields available as filters (Module Forms), from /me. */
function useCustomFilters() {
  const { data: me } = useMe();
  return ((me?.tenant as { custom_filters?: CustomFilter[] } | undefined)?.custom_filters ?? []);
}
/** Label of any filter key (built-in from the messages, custom from its field). */
export function useFilterLabel() {
  const tf = useTranslations('filters');
  const locale = useLocale();
  const custom = useCustomFilters();
  return (k: string) => {
    const c = custom.find((x) => x.key === k);
    if (c) return (locale === 'en' ? c.label.en || c.label.el : c.label.el || c.label.en) || k;
    return tf.has(k) ? tf(k as never) : k;
  };
}

export const FILTER_GROUPS = ['c', 'b', 's'] as const;
export const DEFAULT_FILTERS: Record<IndexKey, string[]> = {
  customers: ['c_status', 'c_mine', 'c_archived'],
  tree: ['c_status', 'c_mine', 'c_archived'],
  stores: ['b_city', 'b_geo_zone', 'b_tour', 'b_ongoing_status', 'b_status', 'c_mine'],
};

export function useDefs() {
  const ts = useTranslations('status');
  const tf = useTranslations('filters');
  const custom = useCustomFilters();
  return useMemo<Record<string, Kind>>(() => ({
    ...Object.fromEntries(custom.map((c) => [c.key, (
      c.type === 'select' || c.type === 'multiselect' ? { t: 'enum', values: c.options, label: (v: string) => v }
        : c.type === 'bool' ? { t: 'enum', values: ['true', 'false'], label: (v: string) => tf(v === 'true' ? 'yes' : 'no') }
          : c.type === 'number' ? { t: 'range' } : { t: 'text' }) as Kind])),
    c_status: { t: 'enum', values: ['active', 'prospect', 'negotiation', 'inactive'], label: (v) => ts(v as never) },
    c_kind: { t: 'enum', values: ['group', 'company'], label: (v) => tf(`kind_${v}` as never) },
    c_category: { t: 'name', list: 'customer_category' },
    c_source: { t: 'name', list: 'customer_source' },
    c_payment_terms: { t: 'name', list: 'payment_terms' },
    c_prefecture: { t: 'name', list: 'prefecture' },
    c_city: { t: 'city', source: 'customers' },
    c_geo_zone: { t: 'id', list: 'geo_zone' },
    c_manager: { t: 'manager' },
    c_value: { t: 'range' },
    c_created: { t: 'enum', values: ['7', '30', '90', '365'], label: (v) => tf('lastDays', { n: Number(v) }) },
    c_updated: { t: 'enum', values: ['7', '30', '90', '365'], label: (v) => tf('lastDays', { n: Number(v) }) },
    c_mine: { t: 'bool' },
    c_archived: { t: 'bool' },
    c_risk: { t: 'enum', values: ['high', 'medium', 'any'], label: (v) => tf(`risk_${v}` as never) },
    c_no_contact: { t: 'enum', values: ['30', '60', '90', '180', '365'], label: (v) => tf('noContactDays', { n: Number(v) }) },
    b_status: { t: 'enum', values: ['active', 'inactive'], label: (v) => tf(`bstatus_${v}` as never) },
    b_city: { t: 'city', source: 'branches' },
    b_prefecture: { t: 'name', list: 'prefecture' },
    b_geo_zone: { t: 'id', list: 'geo_zone' },
    b_fee_schedule: { t: 'id', list: 'fee_schedule' },
    b_tour: { t: 'id', list: 'tour' },
    b_ongoing_status: { t: 'id', list: 'ongoing_status' },
    b_seasonality: { t: 'enum', values: ['all_year', 'summer', 'winter', 'custom'], label: (v) => tf(`season_${v}` as never) },
    s_kind: { t: 'name', list: 'space_kind' },
    s_area: { t: 'range' },
  }), [ts, tf, custom]);
}

/** Filter state for one index page; `query` is ready to append to the list request. */
/** Several values of one filter ("any of") are kept as one string, one value per line. */
export const MULTI_SEP = '\n';
export const splitMulti = (v: string | undefined) => (v ?? '').split(MULTI_SEP).filter(Boolean);
/** Query string of filter values; a list becomes a repeated parameter (f_x=a&f_x=b). */
export const filterQuery = (values: Record<string, string>) => Object.entries(values)
  .flatMap(([k, v]) => splitMulti(v).map((x) => `f_${encodeURIComponent(k)}=${encodeURIComponent(x)}`)).join('&');
/** Filters that can take several values (lists); dates, ranges, yes/no and free text take one. */
const SINGLE_ONLY = new Set(['c_created', 'c_updated', 'c_no_contact', 'c_risk']);
export const canMulti = (k: string, kind: Kind | undefined) => !!kind && !SINGLE_ONLY.has(k) && ['enum', 'name', 'id', 'city', 'manager'].includes(kind.t);

export function useIndexFilters(index: IndexKey) {
  const { data: me } = useMe();
  const visible = (me?.tenant as { index_filters?: Record<IndexKey, string[]> } | undefined)?.index_filters?.[index] ?? DEFAULT_FILTERS[index];
  const storageKey = `ixf.${index}`;
  const [values, setValues] = useState<Record<string, string>>({});
  useEffect(() => { try { setValues(JSON.parse(tabStore.getItem(storageKey) ?? '{}')); } catch {} }, [storageKey]);
  const save = (v: Record<string, string>) => { setValues(v); try { tabStore.setItem(storageKey, JSON.stringify(v)); } catch {} };
  // Every set value applies (a saved view may use filters that are hidden in this user's menu: they show as chips)
  const active = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '' && v != null));
  const query = filterQuery(active);
  return {
    index, visible, values: active,
    set: (k: string, v: string) => save({ ...values, [k]: v }),
    remove: (keys: string[]) => save(Object.fromEntries(Object.entries(values).filter(([k]) => !keys.includes(k)))),
    reset: () => save({}),
    replace: (v: Record<string, string>) => save({ ...v }),
    query,
    count: new Set(Object.keys(active).map((k) => k.replace(/_(min|max)$/, ''))).size,
  };
}
export type IndexFilterState = ReturnType<typeof useIndexFilters>;

/** The same filter state kept in memory (colour-rule editor): every filter of `visible` can be set. */
export function useLocalFilterState(index: IndexKey, visible: string[], initial: Record<string, string>): IndexFilterState {
  const [values, setValues] = useState<Record<string, string>>(initial);
  const active = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '' && v != null));
  return {
    index, visible, values: active,
    set: (k: string, v: string) => setValues((x) => ({ ...x, [k]: v })),
    remove: (keys: string[]) => setValues((x) => Object.fromEntries(Object.entries(x).filter(([k]) => !keys.includes(k)))),
    reset: () => setValues({}),
    replace: (v: Record<string, string>) => setValues({ ...v }),
    query: filterQuery(active),
    count: new Set(Object.keys(active).map((k) => k.replace(/_(min|max)$/, ''))).size,
  };
}

/** Option lists, loaded only for the filters that are visible. */
function useOptions(visible: string[], defs: Record<string, Kind>) {
  const lists = [...new Set(visible.map((k) => defs[k]).filter((d): d is Extract<Kind, { list: string }> => !!d && 'list' in d).map((d) => d.list))];
  const lookups = useQuery({
    queryKey: ['filter-lookups', lists], enabled: lists.length > 0, staleTime: 300_000,
    queryFn: async () => Object.fromEntries(await Promise.all(lists.map(async (l) => [l, await api<LookupValue[]>(`/lookups?list=${l}`)] as const))),
  });
  const custCities = useQuery({ queryKey: ['customer-cities'], enabled: visible.includes('c_city'), staleTime: 300_000, queryFn: () => api<{ city: string; customers: number }[]>('/customers/cities') });
  const storeCities = useQuery({ queryKey: ['branch-cities'], enabled: visible.includes('b_city'), staleTime: 300_000, queryFn: () => api<{ city: string; stores: number }[]>('/branches/cities') });
  const users = useQuery({ queryKey: ['users'], enabled: visible.includes('c_manager'), staleTime: 300_000, queryFn: () => api<{ id: string; full_name: string }[]>('/users') });
  return { lookups: lookups.data ?? {}, custCities: custCities.data ?? [], storeCities: storeCities.data ?? [], users: users.data ?? [] };
}

export function useOptionsFor(state: IndexFilterState) {
  const defs = useDefs();
  const tf = useTranslations('filters');
  const locale = useLocale();
  const o = useOptions(state.visible, defs);
  const optionsOf = (key: string): { value: string; label: string; hint?: string }[] => {
    const d = defs[key];
    if (!d) return [];
    switch (d.t) {
      case 'enum': return d.values.map((v) => ({ value: v, label: d.label(v) }));
      case 'name': return (o.lookups[d.list] ?? []).filter((v) => v.active || splitMulti(state.values[key]).includes(v.name)).map((v) => ({ value: v.name, label: v.name }));
      case 'id': return (o.lookups[d.list] ?? []).filter((v) => v.active || splitMulti(state.values[key]).includes(v.id)).map((v) => ({ value: v.id, label: v.name }));
      case 'city': return d.source === 'customers'
        ? o.custCities.map((c) => ({ value: c.city, label: c.city, hint: c.customers.toLocaleString(locale) }))
        : o.storeCities.map((c) => ({ value: c.city, label: c.city, hint: c.stores.toLocaleString(locale) }));
      case 'manager': return [{ value: 'me', label: tf('me') }, ...o.users.map((u) => ({ value: u.id, label: u.full_name }))];
      default: return [];
    }
  };
  return { defs, optionsOf };
}

/** The filter button + popover (grouped: customer, store, space). */
export function IndexFilterMenu({ state }: { state: IndexFilterState }) {
  const t = useTranslations('customers');
  const tf = useTranslations('filters');
  const [open, setOpen] = useState(false);
  const { defs, optionsOf } = useOptionsFor(state);
  const groups = FILTER_GROUPS.map((g) => ({ g, keys: state.visible.filter((k) => (k.startsWith(`${g}_`) || k.startsWith(`cf_${g}_`)) && defs[k]) })).filter((x) => x.keys.length);
  const labelOf = useFilterLabel();
  const showGroupTitles = groups.length > 1;

  return (
    <div className="relative">
      <button onClick={() => setOpen(!open)} aria-expanded={open} aria-label={t('filters')} title={t('filters')}
        className={clsx('relative grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-border bg-surface text-muted transition hover:text-text', state.count && 'border-primary bg-primary-soft text-primary')}>
        <ListFilter size={18} />
        {state.count > 0 && <span className="absolute -right-1.5 -top-1.5 grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1 text-[11px] font-bold text-white">{state.count}</span>}
      </button>
      <Popover open={open} onClose={() => setOpen(false)}>
        <div className="mb-3 flex items-center justify-between">
          <span className="font-semibold">{t('filters')}</span>
          {state.count > 0 && <button onClick={state.reset} className="text-sm font-medium text-primary">{t('clearFilters')}</button>}
        </div>
        {!groups.length && <p className="text-sm text-muted">{tf('none')}</p>}
        <div className="space-y-5">
          {groups.map(({ g, keys }) => {
            const choices = keys.filter((k) => defs[k].t !== 'bool');
            const toggles = keys.filter((k) => defs[k].t === 'bool');
            return (
              <section key={g}>
                {showGroupTitles && (
                  <div className="mb-2 flex items-baseline justify-between gap-2 border-b border-border pb-1.5">
                    <span className="text-sm font-semibold">{tf(`g_${g}`)}</span>
                    {g !== 'c' && <span className="truncate text-[11px] text-muted">{tf(`hint_${state.index}_${g}`)}</span>}
                  </div>
                )}
                <div className="space-y-3">
                  {choices.map((k) => <FilterControl key={k} k={k} kind={defs[k]} state={state} options={optionsOf(k)} />)}
                  {toggles.length > 0 && (
                    <div className="space-y-0.5">
                      {toggles.map((k) => (
                        <label key={k} className="flex cursor-pointer items-center justify-between rounded-xl px-1 py-1.5 text-sm">
                          {labelOf(k)}
                          <input type="checkbox" className="h-5 w-5 accent-[var(--primary)]" checked={state.values[k] === '1'} onChange={(e) => state.set(k, e.target.checked ? '1' : '')} />
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            );
          })}
        </div>
        <button onClick={() => setOpen(false)} className="mt-4 w-full rounded-xl bg-primary py-2.5 font-semibold text-white sm:hidden">{t('done')}</button>
      </Popover>
    </div>
  );
}

export function FilterControl({ k, kind, state, options, multi }: { k: string; kind: Kind; state: IndexFilterState; options: { value: string; label: string; hint?: string }[]; multi?: boolean }) {
  const t = useTranslations('customers');
  const tf = useTranslations('filters');
  const name = useFilterLabel()(k);
  const label = <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted">{name}</div>;
  if (kind.t === 'text') {
    return (
      <div>
        {label}
        <TextFilter value={state.values[k] ?? ''} onChange={(v) => state.set(k, v)} placeholder={tf('contains')} />
      </div>
    );
  }
  if (kind.t === 'range') {
    const box = 'w-full min-w-0 rounded-xl border border-border bg-surface-2 px-3 py-2 text-sm outline-none focus:border-primary';
    return (
      <div>
        {label}
        <div className="grid grid-cols-2 gap-2">
          <input type="number" min={0} inputMode="decimal" placeholder={tf('min')} className={box} value={state.values[`${k}_min`] ?? ''} onChange={(e) => state.set(`${k}_min`, e.target.value)} />
          <input type="number" min={0} inputMode="decimal" placeholder={tf('max')} className={box} value={state.values[`${k}_max`] ?? ''} onChange={(e) => state.set(`${k}_max`, e.target.value)} />
        </div>
      </div>
    );
  }
  const value = state.values[k] ?? '';
  // Several values ("any of"): the colour-rule editor, or a list a rule put on the page
  if (canMulti(k, kind) && (multi || splitMulti(value).length > 1)) {
    const sel = splitMulti(value);
    return (
      <div>
        {label}
        <MultiSelect options={options} value={sel} onChange={(v) => state.set(k, v.join(MULTI_SEP))} placeholder={tf('searchIn', { name })} ariaLabel={name} />
      </div>
    );
  }
  if (kind.t === 'enum' && options.length <= 5) {
    return (
      <div>
        {label}
        <div className="flex flex-wrap gap-1.5">
          {[{ value: '', label: t('all') }, ...options].map((o) => (
            <button key={o.value || 'all'} onClick={() => state.set(k, o.value)}
              className={clsx('rounded-full border px-3 py-1.5 text-sm', value === o.value ? 'border-primary bg-primary-soft font-medium text-primary' : 'border-border')}>{o.label}</button>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div>
      {label}
      <SearchSelect value={value} onChange={(v) => state.set(k, v)} allLabel={t('all')} placeholder={tf('searchIn', { name })} ariaLabel={name}
        options={value && !options.some((o) => o.value === value) ? [{ value, label: value }, ...options] : options} />
    </div>
  );
}

/** Pick any number of values: pills for short lists, a searchable checklist otherwise. */
function MultiSelect({ options, value, onChange, placeholder, ariaLabel }: {
  options: { value: string; label: string; hint?: string }[]; value: string[]; onChange: (v: string[]) => void; placeholder: string; ariaLabel: string;
}) {
  const tf = useTranslations('filters');
  const [q, setQ] = useState('');
  const flip = (v: string) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v]);
  // values no longer in the list (inactive) stay visible so they can be removed
  const all = [...options, ...value.filter((v) => !options.some((o) => o.value === v)).map((v) => ({ value: v, label: v, hint: undefined as string | undefined }))];
  if (all.length <= 6) {
    return (
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={ariaLabel}>
        {all.map((o) => (
          <button key={o.value} type="button" aria-pressed={value.includes(o.value)} onClick={() => flip(o.value)}
            className={clsx('flex items-center gap-1 rounded-full border px-3 py-1.5 text-sm', value.includes(o.value) ? 'border-primary bg-primary-soft font-medium text-primary' : 'border-border')}>
            {value.includes(o.value) && <Check size={14} />}{o.label}
          </button>
        ))}
      </div>
    );
  }
  const shown = all.filter((o) => !q || o.label.toLocaleLowerCase().includes(q.toLocaleLowerCase()));
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface-2">
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1 border-b border-border p-2">
          {value.map((v) => (
            <button key={v} type="button" onClick={() => flip(v)} title={tf('removeValue')}
              className="flex max-w-full items-center gap-1 rounded-full bg-primary-soft px-2.5 py-1 text-xs font-medium text-primary">
              <span className="truncate">{all.find((o) => o.value === v)?.label ?? v}</span><X size={12} className="shrink-0" />
            </button>
          ))}
        </div>
      )}
      <label className="flex items-center gap-2 border-b border-border px-3">
        <Search size={15} className="shrink-0 text-muted" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={placeholder} aria-label={placeholder} className="w-full min-w-0 bg-transparent py-2 text-sm outline-none" />
      </label>
      <ul className="max-h-52 overflow-auto py-1" role="listbox" aria-multiselectable="true" aria-label={ariaLabel}>
        {shown.map((o) => (
          <li key={o.value}>
            <label className="flex cursor-pointer items-center gap-2.5 px-3 py-1.5 text-sm hover:bg-surface">
              <input type="checkbox" className="h-4 w-4 shrink-0 accent-[var(--primary)]" checked={value.includes(o.value)} onChange={() => flip(o.value)} />
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
              {o.hint && <span className="text-xs text-muted tabular">{o.hint}</span>}
            </label>
          </li>
        ))}
        {!shown.length && <li className="px-3 py-2 text-sm text-muted">{tf('noMatches')}</li>}
      </ul>
    </div>
  );
}

/** Free-text filter (custom text fields), applied after a short pause. */
function TextFilter({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  useEffect(() => { if (v === value) return; const id = setTimeout(() => onChange(v.trim()), 400); return () => clearTimeout(id); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v]);
  return <input className="w-full min-w-0 rounded-xl border border-border bg-surface-2 px-3 py-2 text-sm outline-none focus:border-primary" placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} />;
}

/** Removable chips for the active filters. */
export function useFilterChips(state: IndexFilterState) {
  const tf0 = useFilterLabel();
  const tfm = useTranslations('filters');
  const tf = (k: string) => tf0(k);
  const { defs, optionsOf } = useOptionsFor(state);
  const keys = [...new Set(Object.keys(state.values).map((k) => k.replace(/_(min|max)$/, '')))].filter((k) => defs[k]);
  return keys.map((k) => {
    const d = defs[k];
    let text: string;
    if (d.t === 'bool') text = tf(k);
    else if (d.t === 'range') text = `${tf(k)}: ${state.values[`${k}_min`] ?? '…'} – ${state.values[`${k}_max`] ?? '…'}`;
    else text = `${tf(k)}: ${splitMulti(state.values[k]).map((v) => optionsOf(k).find((o) => o.value === v)?.label ?? v).join(` ${tfm('or')} `)}`;
    return { key: k, label: text, onRemove: () => state.remove([k, `${k}_min`, `${k}_max`]) };
  });
}
