// Colour rules of the index pages (Settings → Indexes): organisation rules (optionally per role, admins),
// personal rules (everyone), hiding organisation rules for oneself, order, and a live "matches N" preview.
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { withTenant, type Tx } from '../db.js';
import { can, requireAuth, type Session } from '../auth.js';
import { asQuery, filterSql, INDEXES, parseFilters } from '../filters.js';
import { effectiveRules, MAX_RULES, RULE_COLORS, RULE_FILTER_KEY, RULE_STYLES } from '../color-rules.js';
import { audit } from './settings.js';

const roleKey = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);
const value = z.string().trim().min(1).max(200);
// one value, or a list ("any of") for list fields
const filters = z.record(z.string().regex(RULE_FILTER_KEY), z.union([value, z.array(value).min(1).max(50)]))
  .refine((f) => Object.keys(f).length >= 1 && Object.keys(f).length <= 12, { message: 'conditions' });
const body = z.object({
  index_key: z.enum(INDEXES),
  scope: z.enum(['organization', 'personal']),
  name: z.string().trim().min(1).max(60),
  label: z.string().trim().max(24).nullable().default(null),
  color: z.enum(RULE_COLORS),
  style: z.enum(RULE_STYLES),
  roles: z.array(roleKey).max(30).default([]),
  filters,
  enabled: z.boolean().default(true),
});
const idParam = z.object({ id: z.string().uuid() });
const forbid = (reply: FastifyReply) => reply.code(403).send({ error: 'forbidden' });

export default async function colorRuleRoutes(app: FastifyInstance) {
  await app.register(async (r) => {
    r.addHook('preHandler', requireAuth);

    // What the lists use: the rules that apply to me, per index
    r.get('/index-colors', async (req) => {
      const rules = await withTenant(req.session.tenantId, (tx) => effectiveRules(tx, req.session));
      return { rules: Object.fromEntries(INDEXES.map((ix) => [ix, rules.filter((x) => x.index_key === ix)])) };
    });

    // Settings: every organisation rule (with roles / enabled), my own rules and the ones I hid
    r.get('/settings/index-colors', async (req) => {
      const s = req.session;
      return withTenant(s.tenantId, async (tx) => {
        const rows = await tx`
          SELECT id, index_key, scope, name, label, color, style, roles, filters, enabled, position
          FROM index_color_rules
          WHERE tenant_id = ${s.tenantId} AND (scope = 'organization' OR owner_id = ${s.userId})
          ORDER BY index_key, position, created_at`;
        const [m] = await tx`SELECT prefs->'color_rules_hidden' AS hidden FROM memberships WHERE tenant_id = ${s.tenantId} AND user_id = ${s.userId}`;
        return {
          organization: rows.filter((x) => x.scope === 'organization'),
          mine: rows.filter((x) => x.scope === 'personal'),
          hidden: Array.isArray(m?.hidden) ? m.hidden : [],
          my_role: s.role,
          can_edit_organization: can(s, 'settings.manage'),
          max: MAX_RULES,
        };
      });
    });

    r.post('/settings/index-colors', async (req, reply) => {
      const s = req.session;
      const b = body.parse(req.body);
      if (b.scope === 'organization' && !can(s, 'settings.manage')) return forbid(reply);
      return withTenant(s.tenantId, async (tx) => {
        const owner = b.scope === 'personal' ? s.userId : null;
        const [{ n, pos }] = await tx`
          SELECT count(*)::int AS n, coalesce(max(position) + 1, 0)::int AS pos FROM index_color_rules
          WHERE tenant_id = ${s.tenantId} AND index_key = ${b.index_key} AND scope = ${b.scope}
            ${owner ? tx`AND owner_id = ${owner}` : tx``}`;
        if (n >= MAX_RULES) return reply.code(409).send({ error: 'too_many_rules', max: MAX_RULES });
        const [row] = await tx`
          INSERT INTO index_color_rules (tenant_id, index_key, scope, owner_id, roles, name, label, color, style, filters, enabled, position, created_by)
          VALUES (${s.tenantId}, ${b.index_key}, ${b.scope}, ${owner}, ${b.scope === 'organization' ? b.roles : []}, ${b.name}, ${b.label || null},
                  ${b.color}, ${b.style}, ${tx.json(b.filters)}, ${b.enabled}, ${pos}, ${s.userId})
          RETURNING id`;
        if (b.scope === 'organization') await audit(tx, s, 'index_colors.create', row.id, b);
        return { id: row.id };
      });
    });

    /** Loads a rule the user may change (own personal rule, or an organisation rule for admins). */
    const editable = async (tx: Tx, s: Session, id: string) => {
      const [row] = await tx`SELECT id, scope, owner_id, index_key FROM index_color_rules WHERE tenant_id = ${s.tenantId} AND id = ${id}`;
      if (!row) return { row: null, ok: false };
      return { row, ok: row.scope === 'personal' ? row.owner_id === s.userId : can(s, 'settings.manage') };
    };

    r.put('/settings/index-colors/:id', async (req, reply) => {
      const s = req.session;
      const { id } = idParam.parse(req.params);
      const b = body.omit({ index_key: true, scope: true }).parse(req.body);
      return withTenant(s.tenantId, async (tx) => {
        const { row, ok } = await editable(tx, s, id);
        if (!row) return reply.code(404).send({ error: 'not_found' });
        if (!ok) return forbid(reply);
        await tx`
          UPDATE index_color_rules SET name = ${b.name}, label = ${b.label || null}, color = ${b.color}, style = ${b.style},
            roles = ${row.scope === 'organization' ? b.roles : []}, filters = ${tx.json(b.filters)}, enabled = ${b.enabled}, updated_at = now()
          WHERE id = ${id}`;
        if (row.scope === 'organization') await audit(tx, s, 'index_colors.update', id, b);
        return { ok: true };
      });
    });

    r.delete('/settings/index-colors/:id', async (req, reply) => {
      const s = req.session;
      const { id } = idParam.parse(req.params);
      return withTenant(s.tenantId, async (tx) => {
        const { row, ok } = await editable(tx, s, id);
        if (!row) return reply.code(404).send({ error: 'not_found' });
        if (!ok) return forbid(reply);
        await tx`DELETE FROM index_color_rules WHERE id = ${id}`;
        if (row.scope === 'organization') await audit(tx, s, 'index_colors.delete', id);
        return { ok: true };
      });
    });

    // New order of one list (organisation rules of an index, or my rules of an index)
    r.put('/settings/index-colors-order', async (req, reply) => {
      const s = req.session;
      const b = z.object({ index_key: z.enum(INDEXES), scope: z.enum(['organization', 'personal']), ids: z.array(z.string().uuid()).max(MAX_RULES) }).parse(req.body);
      if (b.scope === 'organization' && !can(s, 'settings.manage')) return forbid(reply);
      await withTenant(s.tenantId, (tx) => tx`
        UPDATE index_color_rules r SET position = x.pos - 1, updated_at = now()
        FROM unnest(${b.ids}::uuid[]) WITH ORDINALITY AS x(id, pos)
        WHERE r.id = x.id AND r.tenant_id = ${s.tenantId} AND r.index_key = ${b.index_key} AND r.scope = ${b.scope}
          ${b.scope === 'personal' ? tx`AND r.owner_id = ${s.userId}` : tx``}`);
      return { ok: true };
    });

    // Hide / show an organisation rule for me
    r.put('/me/index-colors-hidden', async (req) => {
      const s = req.session;
      const b = z.object({ id: z.string().uuid(), hidden: z.boolean() }).parse(req.body);
      await withTenant(s.tenantId, (tx) => tx`
        UPDATE memberships SET prefs = jsonb_set(prefs, '{color_rules_hidden}', (
          SELECT coalesce(jsonb_agg(DISTINCT v), '[]') FROM (
            SELECT jsonb_array_elements_text(coalesce(prefs->'color_rules_hidden', '[]')) AS v
            UNION ALL SELECT ${b.id}::text WHERE ${b.hidden}
          ) x WHERE ${b.hidden} OR v <> ${b.id}))
        WHERE tenant_id = ${s.tenantId} AND user_id = ${s.userId}`);
      return { ok: true };
    });

    // How many records the conditions match now (capped at 10.001, like the saved views)
    r.post('/settings/index-colors/preview', async (req) => {
      const s = req.session;
      const T = s.tenantId;
      const b = z.object({ index_key: z.enum(INDEXES), filters }).parse(req.body);
      return withTenant(T, async (tx) => {
        const f = parseFilters(asQuery(b.filters), b.index_key);
        const [{ n }] = b.index_key === 'stores'
          ? await tx`SELECT count(*)::int AS n FROM (SELECT 1 FROM branches b JOIN customers c ON c.id = b.customer_id
              WHERE b.tenant_id = ${T} AND c.archived_at IS NULL ${filterSql(tx, f, s, 'stores', { c: 'c', b: 'b' })} LIMIT 10001) x`
          : await tx`SELECT count(*)::int AS n FROM (SELECT 1 FROM customers WHERE tenant_id = ${T} AND archived_at IS NULL
              ${filterSql(tx, f, s, 'customers', { c: 'customers' })} LIMIT 10001) x`;
        return { count: n as number, capped: n > 10000 };
      });
    });
  });
}
