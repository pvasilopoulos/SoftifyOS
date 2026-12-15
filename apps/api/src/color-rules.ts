// Colour rules of the index pages: "if [filter conditions] → colour band (stripe / badge / tint)".
// The conditions use the same catalogue and SQL as the index filters, and are evaluated on the server
// for the rows of the page being listed (array of matching rule ids per row, in priority order).
import type postgres from 'postgres';
import type { Tx } from './db.js';
import type { Session } from './auth.js';
import { asQuery, filterExpr, FILTER_KEYS, parseFilters, type IndexKey } from './filters.js';

type Frag = postgres.PendingQuery<postgres.Row[]>;
export const RULE_COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'gray'] as const;
export const RULE_STYLES = ['stripe', 'badge', 'tint'] as const;
export const MAX_RULES = 20; // per index, per organisation / per user
/** Keys a rule may use: built-in filters (not the archive switch) and custom fields, with _min/_max for ranges. */
export const RULE_FILTER_KEY = new RegExp(`^(${FILTER_KEYS.filter((k) => k !== 'c_archived').join('|')}|cf_[cbs]_[a-z][a-z0-9_]{1,39}?)(_min|_max)?$`);

export type Rule = {
  id: string; index_key: IndexKey; scope: 'organization' | 'personal'; name: string; label: string | null;
  color: string; style: string; filters: Record<string, string | string[]>;
};

/** Rules that apply to this user on one index (or all): their own first, then the organisation's. */
export async function effectiveRules(tx: Tx, s: Session, index?: IndexKey): Promise<Rule[]> {
  const [m] = await tx`SELECT prefs->'color_rules_hidden' AS hidden FROM memberships WHERE tenant_id = ${s.tenantId} AND user_id = ${s.userId}`;
  const hidden = Array.isArray(m?.hidden) ? (m.hidden as string[]) : [];
  return tx<Rule[]>`
    SELECT id, index_key, scope, name, label, color, style, filters FROM index_color_rules
    WHERE tenant_id = ${s.tenantId} AND enabled ${index ? tx`AND index_key = ${index}` : tx``}
      AND ((scope = 'personal' AND owner_id = ${s.userId})
        OR (scope = 'organization' AND (roles = '{}' OR ${s.role} = ANY (roles)) AND NOT (id = ANY (${hidden}::uuid[]))))
    ORDER BY index_key, (scope = 'organization'), position, created_at`;
}

/** Does the rule look at store or space fields? (those also colour the stores inside the tree) */
export const touchesStores = (r: Rule) => Object.keys(r.filters).some((k) => /^(b_|s_|cf_b_|cf_s_)/.test(k));

/**
 * `, <array of matching rule ids> AS color_rules` for a list query. Store-target rules see the store (alias.b)
 * and its customer; customer-target rules see the customer and mean "has a store matching" for store fields.
 */
export function rulesColumn(tx: Tx, s: Session, rules: Rule[], index: IndexKey, target: 'customers' | 'stores', alias: { c: string; b?: string }): Frag {
  if (!rules.length) return tx``;
  const cases = rules.map((r) => {
    const e = filterExpr(tx, parseFilters(asQuery(r.filters), index), s, target, alias);
    return e ? tx`CASE WHEN ${e} THEN ${r.id}::text END` : tx`${r.id}::text`;
  });
  const arr = cases.reduce((acc, c, i) => (i === 0 ? c : tx`${acc}, ${c}`));
  return tx`, array_remove(ARRAY[${arr}], NULL) AS color_rules`;
}
