'use client';
// Colour rules on the index pages (Settings → Indexes → Colour rules). The server sends the matching
// rule ids of every row (`color_rules`); this file turns them into a stripe, a soft tint and badges,
// and shows the legend above the list (a tap on a rule filters the list by its conditions).
import type { CSSProperties } from 'react';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { api } from '@/lib/api';
import { MULTI_SEP, type IndexFilterState, type IndexKey } from './index-filters';

export const RULE_COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'gray'] as const;
export type RuleColor = (typeof RULE_COLORS)[number];
export const RULE_STYLES = ['stripe', 'badge', 'tint'] as const;
export type RuleStyle = (typeof RULE_STYLES)[number];
/** Mid-tone hues that read on both the light and the dark surface. */
export const COLOR_HEX: Record<RuleColor, string> = {
  red: '#e5484d', orange: '#ef6c1a', yellow: '#d9a100', green: '#2f9e5b',
  teal: '#0f9f94', blue: '#3b6ee0', purple: '#8a4fd1', gray: '#8b8f99',
};
export const hexOf = (c: string) => COLOR_HEX[c as RuleColor] ?? COLOR_HEX.gray;

export type ColorRule = {
  id: string; index_key: IndexKey; scope: 'organization' | 'personal'; name: string; label: string | null;
  color: RuleColor; style: RuleStyle; filters: RuleFilters;
};
/** A rule condition is one value, or a list ("any of") for list fields. */
export type RuleFilters = Record<string, string | string[]>;
/** Rule conditions ⇄ filter state (a list is kept one value per line there). */
export const toState = (f: RuleFilters) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Array.isArray(v) ? v.join(MULTI_SEP) : v]));
export const fromState = (v: Record<string, string>): RuleFilters => Object.fromEntries(Object.entries(v).map(([k, x]) => {
  const l = x.split(MULTI_SEP).filter(Boolean);
  return [k, l.length > 1 ? l : x];
}));

/** The rules that apply to me (all three indexes, one request). */
export function useIndexColors() {
  return useQuery({ queryKey: ['index-colors'], staleTime: 300_000, queryFn: () => api<{ rules: Record<IndexKey, ColorRule[]> }>('/index-colors') });
}

/** Card decoration for a row: first stripe rule → stripe, first tint rule → tint, every badge rule → badge. */
export function useRowColors(index: IndexKey) {
  const rules = useIndexColors().data?.rules[index] ?? [];
  const byId = new Map(rules.map((r) => [r.id, r]));
  return (ids: unknown, shadow = true): { style?: CSSProperties; badges: ColorRule[] } => {
    const matched = Array.isArray(ids) ? (ids as string[]).map((id) => byId.get(id)).filter((r): r is ColorRule => !!r) : [];
    if (!matched.length) return { badges: [] };
    return { style: decor(matched, shadow), badges: matched.filter((r) => r.style === 'badge') };
  };
}

export function decor(matched: Pick<ColorRule, 'style' | 'color'>[], shadow = true): CSSProperties | undefined {
  const stripe = matched.find((r) => r.style === 'stripe');
  const tint = matched.find((r) => r.style === 'tint');
  if (!stripe && !tint) return undefined;
  const st: CSSProperties = {};
  if (stripe) st.boxShadow = `inset 4px 0 0 ${hexOf(stripe.color)}${shadow ? ', var(--shadow)' : ''}`;
  if (tint) st.background = `color-mix(in oklab, ${hexOf(tint.color)} 10%, var(--surface))`;
  return st;
}

export function RuleBadge({ rule, className }: { rule: Pick<ColorRule, 'color' | 'name' | 'label'>; className?: string }) {
  const c = hexOf(rule.color);
  return (
    <span className={clsx('inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold leading-4 text-text', className)}
      style={{ background: `color-mix(in oklab, ${c} 14%, transparent)`, borderColor: `color-mix(in oklab, ${c} 45%, transparent)` }}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: c }} />
      <span className="truncate">{rule.label || rule.name}</span>
    </span>
  );
}

export function RuleBadges({ rules, className }: { rules: ColorRule[]; className?: string }) {
  if (!rules.length) return null;
  return <div className={clsx('flex min-w-0 flex-wrap gap-1', className)}>{rules.map((r) => <RuleBadge key={r.id} rule={r} />)}</div>;
}

/** Legend above a list: one chip per rule; a tap adds the rule's conditions to the filters. */
export function ColorLegend({ index, filters }: { index: IndexKey; filters: IndexFilterState }) {
  const t = useTranslations('colorRules');
  const rules = useIndexColors().data?.rules[index] ?? [];
  if (!rules.length) return null;
  const applied = (r: ColorRule) => Object.entries(toState(r.filters)).every(([k, v]) => filters.values[k] === v);
  return (
    <div className="-mx-1 mb-3 flex gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none]" role="list" aria-label={t('legend')}>
      {rules.map((r) => {
        const on = applied(r);
        return (
          <button key={r.id} role="listitem" type="button" title={on ? t('legendRemove') : t('legendApply')}
            onClick={() => (on ? filters.remove(Object.keys(r.filters)) : filters.replace({ ...filters.values, ...toState(r.filters) }))}
            className={clsx('flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition',
              on ? 'border-primary bg-primary-soft text-primary' : 'border-border bg-surface text-text hover:border-primary/50')}>
            <StyleSwatch color={r.color} style={r.style} />
            <span className="max-w-[12rem] truncate">{r.label || r.name}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Tiny picture of how a rule shows: a bar (stripe), a dot (badge) or a filled square (tint). */
export function StyleSwatch({ color, style, size = 12 }: { color: string; style: string; size?: number }) {
  const c = hexOf(color);
  if (style === 'stripe') return <span className="shrink-0 rounded-full" style={{ width: 4, height: size + 2, background: c }} />;
  if (style === 'tint') return <span className="shrink-0 rounded-[4px] border" style={{ width: size, height: size, background: `color-mix(in oklab, ${c} 22%, transparent)`, borderColor: c }} />;
  return <span className="shrink-0 rounded-full" style={{ width: size - 4, height: size - 4, background: c }} />;
}
