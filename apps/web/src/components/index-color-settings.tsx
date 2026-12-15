'use client';
// Settings → Indexes → Colour rules (one item per index): organisation rules (admins, optionally per role),
// personal rules, hiding organisation rules for oneself, order (drag & drop or arrows) and the rule editor
// with "field + value" conditions, colour band, style and a live "matches N" preview.
import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'next-intl';
import { ArrowDown, ArrowUp, Check, Eye, EyeOff, GripVertical, Loader2, PenLine, Plus, ShieldCheck, Trash2, X } from 'lucide-react';
import { api } from '@/lib/api';
import { appConfirm } from './confirm';
import { Dialog } from './customer-dialogs';
import { useMe } from './app-shell';
import { useToast } from './providers';
import { FILTER_GROUPS, FilterControl, useFilterChips, useFilterLabel, useLocalFilterState, useOptionsFor, type IndexKey } from './index-filters';
import { decor, fromState, hexOf, RULE_COLORS, RULE_STYLES, RuleBadge, StyleSwatch, toState, type RuleColor, type RuleFilters, type RuleStyle } from './index-colors';

type SettingsRule = {
  id: string; index_key: IndexKey; scope: 'organization' | 'personal'; name: string; label: string | null;
  color: RuleColor; style: RuleStyle; roles: string[]; filters: RuleFilters; enabled: boolean; position: number;
};
export type ColorRuleSettings = {
  organization: SettingsRule[]; mine: SettingsRule[]; hidden: string[]; my_role: string; can_edit_organization: boolean; max: number;
};
type Role = { key: string; name: string };

const smallBtn = 'flex items-center gap-1.5 rounded-xl border border-border px-3 py-1.5 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';
const iconBtn = 'grid h-8 w-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-text disabled:opacity-30';
const label = 'mb-2 text-xs font-semibold uppercase tracking-wide text-muted';

export function useColorRuleSettings() {
  return useQuery({ queryKey: ['settings', 'index-colors'], queryFn: () => api<ColorRuleSettings>('/settings/index-colors') });
}

/** Rule keys usable on an index: its filters (not the archive switch) + custom fields. */
function useRuleKeys(index: IndexKey, available: string[]) {
  const { data: me } = useMe();
  const custom = ((me?.tenant as { custom_filters?: { key: string }[] } | undefined)?.custom_filters ?? [])
    .map((c) => c.key);
  return useMemo(() => [...available.filter((k) => k !== 'c_archived'), ...custom], [available, custom]);
}

export function ColorRulesEditor({ index, available, roles }: { index: IndexKey; available: string[]; roles: Role[] }) {
  const t = useTranslations('colorRules');
  const ts = useTranslations('settings');
  const toast = useToast();
  const qc = useQueryClient();
  const { data } = useColorRuleSettings();
  const keys = useRuleKeys(index, available);
  const [editing, setEditing] = useState<{ scope: 'organization' | 'personal'; rule?: SettingsRule } | null>(null);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['settings', 'index-colors'] });
    qc.invalidateQueries({ queryKey: ['index-colors'] });
    qc.invalidateQueries({ queryKey: ['customers'] });
    qc.invalidateQueries({ queryKey: ['branches'] });
  };
  const fail = () => toast({ title: ts('error') });
  const mut = useMutation({
    mutationFn: ({ url, method, json }: { url: string; method: string; json?: object }) => api(url, { method, json }),
    onSuccess: refresh, onError: fail,
  });
  if (!data) return <Loader2 className="mx-auto animate-spin text-muted" />;
  const org = data.organization.filter((r) => r.index_key === index);
  const mine = data.mine.filter((r) => r.index_key === index);
  const hidden = new Set(data.hidden);
  const canOrg = data.can_edit_organization;
  const roleName = (k: string) => roles.find((r) => r.key === k)?.name ?? k;
  const reorder = (scope: 'organization' | 'personal', ids: string[]) =>
    mut.mutate({ url: '/settings/index-colors-order', method: 'PUT', json: { index_key: index, scope, ids } });
  const save = (r: SettingsRule, patch: Partial<SettingsRule>) => {
    const n = { ...r, ...patch };
    mut.mutate({ url: `/settings/index-colors/${r.id}`, method: 'PUT', json: { name: n.name, label: n.label, color: n.color, style: n.style, roles: n.roles, filters: n.filters, enabled: n.enabled } });
  };
  const remove = async (r: SettingsRule) => {
    if (await appConfirm(t('confirmDelete', { name: r.name }))) mut.mutate({ url: `/settings/index-colors/${r.id}`, method: 'DELETE' });
  };
  const visibleForMe = (r: SettingsRule) => !r.roles.length || r.roles.includes(data.my_role);

  return (
    <div>
      <p className="mb-2 text-sm text-muted">{t('hint')}</p>
      <p className="mb-4 text-xs text-muted">{t('priorityHint')}</p>

      <div className="flex items-center justify-between gap-2">
        <div className={label}>{t('organization')}</div>
        {canOrg && <button type="button" disabled={org.length >= data.max} onClick={() => setEditing({ scope: 'organization' })} className={clsx(smallBtn, 'mb-2')}><Plus size={14} /> {t('new')}</button>}
      </div>
      <RuleList index={index} rules={org} busy={mut.isPending} canEdit={canOrg} onReorder={(ids) => reorder('organization', ids)}
        empty={t('emptyOrg')}
        sub={(r) => [r.roles.length ? r.roles.map(roleName).join(', ') : t('allRoles'), !visibleForMe(r) ? t('notYourRole') : hidden.has(r.id) ? t('hiddenForMe') : null].filter(Boolean).join(' · ')}
        dim={(r) => !r.enabled || hidden.has(r.id) || !visibleForMe(r)}
        actions={(r) => (<>
          {r.enabled && visibleForMe(r) && (
            <button type="button" disabled={mut.isPending} onClick={() => mut.mutate({ url: '/me/index-colors-hidden', method: 'PUT', json: { id: r.id, hidden: !hidden.has(r.id) } })}
              title={hidden.has(r.id) ? t('showForMe') : t('hideForMe')} aria-label={hidden.has(r.id) ? t('showForMe') : t('hideForMe')} className={iconBtn}>
              {hidden.has(r.id) ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          )}
          {canOrg && <EditButtons r={r} busy={mut.isPending} onToggle={() => save(r, { enabled: !r.enabled })} onEdit={() => setEditing({ scope: 'organization', rule: r })} onDelete={() => remove(r)} />}
        </>)} />
      {!canOrg && <p className="mt-2 flex items-center gap-1.5 text-xs text-muted"><ShieldCheck size={13} /> {ts('adminOnly')}</p>}

      <div className="mt-6 flex items-center justify-between gap-2">
        <div className={label}>{t('mine')}</div>
        <button type="button" disabled={mine.length >= data.max} onClick={() => setEditing({ scope: 'personal' })} className={clsx(smallBtn, 'mb-2')}><Plus size={14} /> {t('newMine')}</button>
      </div>
      <RuleList index={index} rules={mine} busy={mut.isPending} canEdit onReorder={(ids) => reorder('personal', ids)} empty={t('emptyMine')}
        dim={(r) => !r.enabled}
        actions={(r) => <EditButtons r={r} busy={mut.isPending} onToggle={() => save(r, { enabled: !r.enabled })} onEdit={() => setEditing({ scope: 'personal', rule: r })} onDelete={() => remove(r)} />} />
      <p className="mt-2 text-xs text-muted">{t('mineFirst')}</p>

      {editing && (
        <RuleDialog index={index} keys={keys} scope={editing.scope} rule={editing.rule} roles={roles} onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); refresh(); toast({ title: ts('saved') }); }} />
      )}
    </div>
  );
}

function EditButtons({ r, busy, onToggle, onEdit, onDelete }: { r: SettingsRule; busy: boolean; onToggle: () => void; onEdit: () => void; onDelete: () => void }) {
  const t = useTranslations('colorRules');
  return (<>
    <button type="button" role="switch" aria-checked={r.enabled} disabled={busy} onClick={onToggle} title={r.enabled ? t('disable') : t('enable')} aria-label={r.enabled ? t('disable') : t('enable')}
      className={clsx('relative mx-1 h-5 w-9 shrink-0 rounded-full transition disabled:opacity-60', r.enabled ? 'bg-primary' : 'bg-border')}>
      <span className={clsx('absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all', r.enabled ? 'left-[18px]' : 'left-0.5')} />
    </button>
    <button type="button" disabled={busy} onClick={onEdit} title={t('edit')} aria-label={t('edit')} className={iconBtn}><PenLine size={15} /></button>
    <button type="button" disabled={busy} onClick={onDelete} title={t('delete')} aria-label={t('delete')} className={clsx(iconBtn, 'hover:bg-danger-soft hover:text-danger')}><Trash2 size={15} /></button>
  </>);
}

/** Ordered rule list: drag & drop on desktop, arrows everywhere. */
function RuleList({ index, rules, busy, canEdit, onReorder, actions, sub, dim, empty }: {
  index: IndexKey; rules: SettingsRule[]; busy: boolean; canEdit: boolean; onReorder: (ids: string[]) => void;
  actions: (r: SettingsRule) => React.ReactNode; sub?: (r: SettingsRule) => string; dim: (r: SettingsRule) => boolean; empty: string;
}) {
  const t = useTranslations('colorRules');
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  if (!rules.length) return <p className="rounded-2xl border border-dashed border-border px-3 py-4 text-center text-sm text-muted">{empty}</p>;
  const ids = rules.map((r) => r.id);
  const move = (from: number, to: number) => { const n = [...ids]; const [x] = n.splice(from, 1); n.splice(to, 0, x); onReorder(n); };
  return (
    <ul className="divide-y divide-border rounded-2xl border border-border">
      {rules.map((r, i) => (
        <li key={r.id} draggable={canEdit && !busy}
          onDragStart={(e) => { setDrag(r.id); e.dataTransfer.effectAllowed = 'move'; }}
          onDragOver={(e) => { if (drag) { e.preventDefault(); setOver(r.id); } }}
          onDragLeave={() => setOver((o) => (o === r.id ? null : o))}
          onDrop={(e) => { e.preventDefault(); if (drag && drag !== r.id) move(ids.indexOf(drag), i); setDrag(null); setOver(null); }}
          onDragEnd={() => { setDrag(null); setOver(null); }}
          className={clsx('flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-2.5 sm:flex-nowrap', over === r.id && drag !== r.id && 'bg-primary-soft/60', drag === r.id && 'opacity-50')}>
          {canEdit && <GripVertical size={16} className="hidden shrink-0 cursor-grab text-muted sm:block" aria-hidden />}
          <span className="w-4 shrink-0 text-center text-xs text-muted tabular">{i + 1}</span>
          <div className={clsx('flex min-w-0 flex-1 basis-[calc(100%-3rem)] items-start gap-2.5 sm:basis-auto', dim(r) && 'opacity-50')}>
            <span className="mt-1 flex w-4 shrink-0 justify-center"><StyleSwatch color={r.color} style={r.style} size={14} /></span>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm font-medium">
                <span className="truncate">{r.name}</span>
                {r.style === 'badge' && r.label && <RuleBadge rule={r} />}
                {!r.enabled && <span className="text-xs font-normal text-muted">({t('disabled')})</span>}
              </div>
              <RuleSummary index={index} filters={r.filters} />
              {sub && <div className="text-xs text-muted">{sub(r)}</div>}
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center">
            {canEdit && <>
              <button type="button" disabled={busy || i === 0} onClick={() => move(i, i - 1)} aria-label={t('up')} className={iconBtn}><ArrowUp size={15} /></button>
              <button type="button" disabled={busy || i === rules.length - 1} onClick={() => move(i, i + 1)} aria-label={t('down')} className={iconBtn}><ArrowDown size={15} /></button>
            </>}
            {actions(r)}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** "Status: In negotiation · Annual value: 50000 – …" */
function RuleSummary({ index, filters }: { index: IndexKey; filters: RuleFilters }) {
  const keys = useMemo(() => [...new Set(Object.keys(filters).map((k) => k.replace(/_(min|max)$/, '')))], [filters]);
  const state = useLocalFilterState(index, keys, toState(filters));
  const chips = useFilterChips(state);
  return <div className="text-xs text-muted [overflow-wrap:anywhere]">{chips.map((c) => c.label).join(' · ')}</div>;
}

function RuleDialog({ index, keys, scope, rule, roles, onClose, onSaved }: {
  index: IndexKey; keys: string[]; scope: 'organization' | 'personal'; rule?: SettingsRule; roles: Role[]; onClose: () => void; onSaved: () => void;
}) {
  const t = useTranslations('colorRules');
  const tf = useTranslations('filters');
  const ts = useTranslations('settings');
  const locale = useLocale();
  const [name, setName] = useState(rule?.name ?? '');
  const [text, setText] = useState(rule?.label ?? '');
  const [color, setColor] = useState<RuleColor>(rule?.color ?? 'blue');
  const [style, setStyle] = useState<RuleStyle>(rule?.style ?? 'stripe');
  const [roleSel, setRoleSel] = useState<string[]>(rule?.roles ?? []);
  const [fields, setFields] = useState<string[]>(() => [...new Set(Object.keys(rule?.filters ?? {}).map((k) => k.replace(/_(min|max)$/, '')))]);
  const state = useLocalFilterState(index, keys, toState(rule?.filters ?? {}));
  const { defs, optionsOf } = useOptionsFor(state);
  const labelOf = useFilterLabel();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Live count, a moment after the last change
  const [debounced, setDebounced] = useState(state.values);
  const valuesKey = JSON.stringify(state.values);
  useEffect(() => { const id = setTimeout(() => setDebounced(JSON.parse(valuesKey)), 400); return () => clearTimeout(id); }, [valuesKey]);
  const preview = useQuery({
    queryKey: ['index-colors-preview', index, debounced], enabled: Object.keys(debounced).length > 0, staleTime: 30_000,
    queryFn: () => api<{ count: number; capped: boolean }>('/settings/index-colors/preview', { method: 'POST', json: { index_key: index, filters: fromState(debounced) } }),
  });

  const add = (k: string) => {
    if (!k || fields.includes(k)) return;
    setFields([...fields, k]);
    if (defs[k]?.t === 'bool') state.set(k, '1');
  };
  const drop = (k: string) => { setFields(fields.filter((x) => x !== k)); state.remove([k, `${k}_min`, `${k}_max`]); };
  const unused = keys.filter((k) => !fields.includes(k) && defs[k]);
  const groupOf = (k: string) => (k.startsWith('cf_') ? k.slice(3, 4) : k.slice(0, 1));

  const submit = async () => {
    setError(null);
    if (!name.trim()) { setError(t('nameRequired')); return; }
    if (!state.count) { setError(t('noConditions')); return; }
    setSaving(true);
    try {
      const json = { name: name.trim(), label: style === 'badge' ? text.trim() || null : null, color, style, roles: scope === 'organization' ? roleSel : [], filters: fromState(state.values), enabled: rule?.enabled ?? true };
      if (rule) await api(`/settings/index-colors/${rule.id}`, { method: 'PUT', json });
      else await api('/settings/index-colors', { method: 'POST', json: { ...json, index_key: index, scope } });
      onSaved();
    } catch (e) {
      setError((e as { code?: string })?.code === 'too_many_rules' ? t('tooMany') : ts('error'));
    } finally { setSaving(false); }
  };

  const field = 'w-full min-w-0 rounded-xl border border-border bg-surface-2 px-3 py-2 text-sm outline-none focus:border-primary';
  const sample = { color, style, name: name || t('namePh'), label: text || null };
  const count = preview.data ? (preview.data.capped ? t('matchesMany') : t('matches', { count: preview.data.count, n: preview.data.count.toLocaleString(locale) })) : null;

  return (
    <Dialog title={rule ? t('editTitle') : scope === 'organization' ? t('newTitle') : t('newMineTitle')} onClose={onClose} wide>
      <div className="space-y-5">
        {/* Conditions: field + value */}
        <section>
          <div className={label}>{t('conditions')}</div>
          <p className="-mt-1 mb-2 text-xs text-muted">{t('conditionsHint')}</p>
          <div className="space-y-2">
            {fields.map((k) => (
              <div key={k} className="flex items-start gap-2 rounded-2xl border border-border p-3">
                <div className="min-w-0 flex-1">
                  {defs[k]?.t === 'bool'
                    ? <div className="text-sm"><span className="font-medium">{labelOf(k)}</span> <span className="text-muted">· {t('yes')}</span></div>
                    : defs[k] ? <FilterControl k={k} kind={defs[k]} state={state} options={optionsOf(k)} multi /> : <span className="text-sm text-muted">{k}</span>}
                </div>
                <button type="button" onClick={() => drop(k)} aria-label={t('removeCondition')} title={t('removeCondition')} className={iconBtn}><X size={16} /></button>
              </div>
            ))}
          </div>
          {unused.length > 0 && (
            <label className="mt-2 flex items-center gap-2 rounded-xl border border-dashed border-primary/50 px-3 py-1 text-sm text-primary">
              <Plus size={15} className="shrink-0" />
              <select value="" onChange={(e) => add(e.target.value)} aria-label={t('addCondition')}
                className="min-w-0 flex-1 bg-transparent py-1.5 font-medium outline-none">
                <option value="">{t('addCondition')}</option>
                {FILTER_GROUPS.map((g) => {
                  const ks = unused.filter((k) => groupOf(k) === g);
                  return ks.length ? <optgroup key={g} label={tf(`g_${g}`)}>{ks.map((k) => <option key={k} value={k}>{labelOf(k)}</option>)}</optgroup> : null;
                })}
              </select>
            </label>
          )}
          <div className="mt-2 flex min-h-5 items-center gap-1.5 text-sm">
            {state.count > 0 && (preview.isFetching ? <Loader2 size={14} className="animate-spin text-muted" /> : count && <><Check size={15} className="text-success" /> <span className="font-medium">{count}</span></>)}
          </div>
        </section>

        {/* Look */}
        <section className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-3">
            <div>
              <div className={label}>{t('name')}</div>
              <input className={field} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder={t('namePh')} />
            </div>
            <div>
              <div className={label}>{t('style')}</div>
              <div className="grid grid-cols-3 gap-1 rounded-2xl bg-surface-2 p-1">
                {RULE_STYLES.map((s) => (
                  <button key={s} type="button" aria-pressed={style === s} onClick={() => setStyle(s)}
                    className={clsx('flex min-w-0 items-center justify-center gap-1.5 rounded-xl px-2 py-2 text-sm font-medium transition', style === s ? 'bg-surface text-primary shadow-sm' : 'text-muted hover:text-text')}>
                    <StyleSwatch color={color} style={s} /> <span className="truncate">{t(`style_${s}`)}</span>
                  </button>
                ))}
              </div>
              <p className="mt-1 text-xs text-muted">{t(`styleHint_${style}`)}</p>
            </div>
            {style === 'badge' && (
              <div>
                <div className={label}>{t('label')}</div>
                <input className={field} value={text} maxLength={24} onChange={(e) => setText(e.target.value)} placeholder={name || t('labelPh')} />
              </div>
            )}
            <div>
              <div className={label}>{t('color')}</div>
              <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('color')}>
                {RULE_COLORS.map((c) => (
                  <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={t(`color_${c}`)} title={t(`color_${c}`)} onClick={() => setColor(c)}
                    className={clsx('grid h-9 w-9 place-items-center rounded-full ring-offset-2 ring-offset-[var(--surface)] transition', color === c && 'ring-2 ring-[var(--text)]')}
                    style={{ background: hexOf(c) }}>
                    {color === c && <Check size={16} className="text-white" />}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="space-y-3">
            <div>
              <div className={label}>{t('preview')}</div>
              <div className="card flex items-center gap-3 p-3" style={decor([sample])}>
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-primary-soft text-sm font-bold text-primary">ΑΒ</span>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{t('sampleName')}</div>
                  <div className="text-xs text-muted">{t('sampleLine')}</div>
                  {style === 'badge' && <RuleBadge rule={sample} className="mt-1" />}
                </div>
              </div>
            </div>
            {scope === 'organization' && roles.length > 0 && (
              <div>
                <div className={label}>{t('roles')}</div>
                <div className="flex flex-wrap gap-1.5">
                  <button type="button" onClick={() => setRoleSel([])}
                    className={clsx('rounded-full border px-3 py-1.5 text-sm', !roleSel.length ? 'border-primary bg-primary-soft font-medium text-primary' : 'border-border')}>{t('allRoles')}</button>
                  {roles.map((r) => {
                    const on = roleSel.includes(r.key);
                    return (
                      <button key={r.key} type="button" aria-pressed={on} onClick={() => setRoleSel(on ? roleSel.filter((x) => x !== r.key) : [...roleSel, r.key])}
                        className={clsx('rounded-full border px-3 py-1.5 text-sm', on ? 'border-primary bg-primary-soft font-medium text-primary' : 'border-border')}>{r.name}</button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </section>

        {error && <p className="rounded-xl bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p>}
        <div className="flex flex-col-reverse gap-2 border-t border-border pt-4 sm:flex-row sm:justify-end">
          <button type="button" onClick={onClose} className="flex items-center justify-center gap-2 rounded-xl border border-border bg-surface px-4 py-2.5 font-medium">{ts('cancel')}</button>
          <button type="button" disabled={saving} onClick={submit} className="flex items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2.5 font-semibold text-white shadow-sm disabled:opacity-60">
            {saving ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />} {t('save')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
