// Offers workflow: create → versions → submit for approval → approve/reject → send → customer accepts/rejects
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { mailList, optEmails } from '../email-list.js';
import { decodeCursor, encodeCursor, searchKey, sql, withTenant, type Tx } from '../db.js';
import { APPROVAL_LEVEL, can, COOKIE, requireAuth, type Session } from '../auth.js';
import { publish } from '../realtime.js';
import { enqueue } from '../jobs.js';
import { env } from '../env.js';
import { audit } from './settings.js';
import { emitEvents, type EventSource, type WebhookEvent } from '../webhooks.js';
import { applyForm } from '../forms.js';
import { runRules } from '../crm.js';
import { fill, readSettings, renderHtml, template, TEMPLATE_KEYS, type EmailSettings } from '../email.js';

/** Webhook event with the offer's current headline data. */
async function offerEvent(tx: Tx, tenantId: string, id: string, event: WebhookEvent, source: EventSource) {
  const [o] = await tx`
    SELECT o.id, o.number, o.status, o.current_version AS version, o.total_amount::float8 AS total, o.valid_until,
           o.customer_id, c.external_id AS customer_external_id, c.name AS customer_name
    FROM offers o JOIN customers c ON c.id = o.customer_id WHERE o.id = ${id}`;
  if (o) await emitEvents(tx, tenantId, [{ event, data: { ...o } }], source);
  // CRM automation (e.g. "call 3 days after sending")
  const trigger = ({ 'offer.created': 'offer_created', 'offer.sent': 'offer_sent', 'offer.accepted': 'offer_accepted', 'offer.rejected': 'offer_rejected' } as const)[event as 'offer.created'];
  if (o && trigger) await runRules(tx, tenantId, trigger, { customer_id: o.customer_id, offer_id: o.id, actor_id: source.type === 'user' ? source.user_id : null });
}
const by = (s: Session): EventSource => ({ type: 'user', user_id: s.userId });

const STATUSES = ['draft', 'in_progress', 'pending_approval', 'approved', 'sent', 'accepted', 'rejected'] as const;
const EDITABLE = new Set(['draft', 'in_progress', 'approved', 'sent', 'rejected']);

const customSchema = z.record(z.string().max(40), z.any()).optional();
type Row = Record<string, unknown>;
/** Form rules for the lines (offer_item): the same line of the previous version (same product / description) counts as "stored". */
async function applyItems(tx: Tx, s: Session, items: Item[], prev: Row[]) {
  const errs: Record<string, string> = {};
  for (const [i, it] of items.entries()) {
    const was = prev.find((p) => (it.product_id && p.product_id === it.product_id) || p.description === it.description) ?? null;
    const e = await applyForm(tx, s, 'offer_item', it as Row, was);
    for (const [k, v] of Object.entries(e)) errs[`items.${i}.${k}`] = v;
  }
  return errs;
}

const itemSchema = z.object({
  product_id: z.string().uuid().nullish(),
  space_id: z.string().uuid().nullish(),
  description: z.string().trim().min(1).max(500),
  unit: z.string().trim().max(20).default('τεμ.'),
  quantity: z.coerce.number().positive().max(1e7),
  unit_price: z.coerce.number().min(0).max(1e9),
  discount: z.coerce.number().min(0).max(100).default(0),
  vat_rate: z.coerce.number().min(0).max(100).default(24),
});
type Item = z.infer<typeof itemSchema>;

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Server-side totals: never trust amounts sent by the client. */
function computeLines(items: Item[]) {
  const lines = items.map((it, i) => {
    const net = r2(it.quantity * it.unit_price * (1 - it.discount / 100));
    return { ...it, position: i + 1, net, vat: r2(net * it.vat_rate / 100) };
  });
  const net = r2(lines.reduce((a, l) => a + l.net, 0));
  const vat = r2(lines.reduce((a, l) => a + l.vat, 0));
  return { lines, net, vat, total: r2(net + vat) };
}

async function insertVersion(tx: Tx, s: Session, offerId: string, version: number, items: Item[], branchId: string | null, note?: string | null) {
  const c = computeLines(items);
  // A line's space must belong to the offer's store; anything else is dropped
  const wanted = [...new Set(items.map((i) => i.space_id).filter((x): x is string => !!x))];
  const ok = new Set<string>(wanted.length && branchId
    ? (await tx`SELECT id FROM spaces WHERE branch_id = ${branchId} AND id IN ${tx(wanted)}`).map((r) => r.id as string) : []);
  const [v] = await tx`
    INSERT INTO offer_versions (tenant_id, offer_id, version, net_amount, vat_amount, total_amount, created_by, note)
    VALUES (${s.tenantId}, ${offerId}, ${version}, ${c.net}, ${c.vat}, ${c.total}, ${s.userId}, ${note ?? null})
    RETURNING id`;
  if (c.lines.length) {
    await tx`INSERT INTO offer_items ${tx(c.lines.map((l) => ({
      tenant_id: s.tenantId, version_id: v.id, position: l.position, product_id: l.product_id ?? null,
      space_id: l.space_id && ok.has(l.space_id) ? l.space_id : null,
      description: l.description, unit: l.unit, quantity: l.quantity, unit_price: l.unit_price,
      discount: l.discount, vat_rate: l.vat_rate, net_amount: l.net, vat_amount: l.vat,
    })))}`;
  }
  return c;
}

/** Atomic per-tenant, per-year sequence: OFF-2026-0049 */
async function nextNumber(tx: Tx, tenantId: string) {
  const year = new Date().getFullYear();
  const [t] = await tx`SELECT offer_prefix FROM tenants WHERE id = ${tenantId}`;
  const [r] = await tx`
    INSERT INTO tenant_counters (tenant_id, key, value) VALUES (${tenantId}, ${'offer_seq:' + year}, 1)
    ON CONFLICT (tenant_id, key) DO UPDATE SET value = tenant_counters.value + 1
    RETURNING value`;
  return `${t?.offer_prefix ?? 'OFF'}-${year}-${String(r.value).padStart(4, '0')}`;
}

async function usersWithRole(tx: Tx, tenantId: string, minRole: string) {
  // Everyone whose role may sign this step (role approval level ≥ step level)
  const rows = await tx`
    SELECT m.user_id FROM memberships m JOIN roles r ON r.tenant_id = m.tenant_id AND r.key = m.role
    WHERE m.tenant_id = ${tenantId} AND r.approval_level >= ${APPROVAL_LEVEL[minRole] ?? 99}`;
  return rows.map((r) => r.user_id as string);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function logActivity(tx: Tx, s: Session, offer: Record<string, any>, kind: string, title: string, body?: string) {
  await tx`INSERT INTO activities (tenant_id, customer_id, offer_id, actor_id, kind, title, body)
           VALUES (${s.tenantId}, ${offer.customer_id}, ${offer.id}, ${s.userId}, ${kind}, ${title}, ${body ?? null})`;
}

const appUrl = (path: string) => `${env.appUrl.replace(/\/$/, '')}${path}`;

/** Everything an offer email needs: offer, customer, sender, organisation branding and email settings. */
async function emailContext(tx: Tx, s: Session, id: string) {
  const [d] = await tx`
    SELECT o.number, o.total_amount, o.valid_until, c.name AS customer_name, c.email AS customer_email,
           co.name AS company_name, co.vat AS company_vat, ow.email AS owner_email, ow.full_name AS owner_name,
           me.full_name AS sender_name, me.email AS sender_email,
           t.id AS tenant_id, t.name AS tenant_name, t.brand_name, t.brand_badge, t.currency, t.email_settings, t.smtp_enc IS NOT NULL AS own_smtp,
           (SELECT (extract(epoch FROM a.updated_at) * 1000)::bigint FROM tenant_assets a WHERE a.tenant_id = t.id AND a.kind = 'logo') AS logo_v
    FROM offers o JOIN customers c ON c.id = o.customer_id JOIN tenants t ON t.id = o.tenant_id
    LEFT JOIN companies co ON co.id = o.company_id LEFT JOIN users ow ON ow.id = o.owner_id
    LEFT JOIN users me ON me.id = ${s.userId}
    WHERE o.id = ${id}`;
  if (!d) return null;
  const brand = (d.company_name as string | null) ?? (d.brand_name as string | null) ?? (d.tenant_name as string);
  return {
    ...d, brand, settings: readSettings(d.email_settings),
    color: (d.brand_badge as { from?: string } | null)?.from ?? null,
    logo_url: d.logo_v ? appUrl(`/api/brand/${d.tenant_id}/logo?v=${d.logo_v}`) : null,
  } as typeof d & { brand: string; settings: EmailSettings; color: string | null; logo_url: string | null };
}

function emailVars(d: NonNullable<Awaited<ReturnType<typeof emailContext>>>, locale: 'el' | 'en', link: string): Record<string, string> {
  const loc = locale === 'el' ? 'el-GR' : 'en-GB';
  return {
    customer: d.customer_name, number: d.number, link, company: d.brand,
    sender: d.sender_name ?? d.owner_name ?? d.brand,
    total: Number(d.total_amount).toLocaleString(loc, { style: 'currency', currency: d.currency ?? 'EUR' }),
    valid_until: d.valid_until ? new Date(d.valid_until).toLocaleDateString(loc) : '—',
  };
}

export default async function offerRoutes(app: FastifyInstance) {
  // ======================= Authenticated =======================
  await app.register(async (r) => {
    r.addHook('preHandler', requireAuth);

    r.get('/products', async (req) => {
      const q = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
      const key = q.q ? `%${searchKey(q.q)}%` : null;
      const T = req.session.tenantId;
      return withTenant(T, (tx) => tx`
        SELECT id, sku, name, unit, unit_price, vat_rate FROM products
        WHERE tenant_id = ${T} AND active ${key ? tx`AND search LIKE ${key}` : tx``}
        ORDER BY name LIMIT 20`);
    });

    r.get('/companies', async (req) => {
      const T = req.session.tenantId;
      return withTenant(T, (tx) => tx`SELECT id, name, vat FROM companies WHERE tenant_id = ${T} ORDER BY name`);
    });

    r.get('/approval-flow', async (req) => {
      const T = req.session.tenantId;
      return withTenant(T, (tx) => tx`SELECT step, title, required_role, min_amount FROM approval_flow_steps WHERE tenant_id = ${T} ORDER BY step`);
    });

    r.put('/approval-flow', async (req, reply) => {
      if (!can(req.session, 'settings.manage')) return reply.code(403).send({ error: 'forbidden' });
      const steps = z.array(z.object({
        title: z.string().trim().min(1).max(100),
        required_role: z.enum(['sales', 'manager', 'admin', 'owner']),
        min_amount: z.coerce.number().min(0).default(0),
      })).max(10).parse(req.body);
      const T = req.session.tenantId;
      await withTenant(T, async (tx) => {
        await tx`DELETE FROM approval_flow_steps WHERE tenant_id = ${T}`;
        if (steps.length) await tx`INSERT INTO approval_flow_steps ${tx(steps.map((s, i) => ({ tenant_id: T, step: i + 1, ...s })))}`;
        await audit(tx, req.session, 'approvals.update', null, steps);
      });
      return { ok: true };
    });

    // ---- List (keyset) ----
    r.get('/offers', async (req) => {
      const q = z.object({
        status: z.enum(STATUSES).optional(),
        customer: z.string().uuid().optional(),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(30),
      }).parse(req.query);
      const cur = decodeCursor<[string, string]>(q.cursor);
      const T = req.session.tenantId;
      return withTenant(T, async (tx) => {
        const rows = await tx`
          SELECT o.id, o.number, o.status, o.current_version, o.total_amount, o.valid_until, o.created_at,
                 c.name AS customer_name, b.name AS branch_name
          FROM offers o
          JOIN customers c ON c.id = o.customer_id
          LEFT JOIN branches b ON b.id = o.branch_id
          WHERE o.tenant_id = ${T}
            ${q.status ? tx`AND o.status = ${q.status}` : tx``}
            ${q.customer ? tx`AND o.customer_id = ${q.customer}` : tx``}
            ${cur ? tx`AND (o.created_at, o.id) < (${cur[0]}::timestamptz, ${cur[1]}::uuid)` : tx``}
          ORDER BY o.created_at DESC, o.id DESC
          LIMIT ${q.limit + 1}`;
        const more = rows.length > q.limit;
        const items = more ? rows.slice(0, q.limit) : rows;
        const last = items.at(-1);
        return { items, nextCursor: more && last ? encodeCursor([last.created_at, last.id]) : null };
      });
    });

    // ---- Create ----
    r.post('/offers', async (req, reply) => {
      if (!can(req.session, 'offers.edit')) return reply.code(403).send({ error: 'forbidden' });
      const b = z.object({
        customer_id: z.string().uuid(),
        branch_id: z.string().uuid().nullish(),
        space_id: z.string().uuid().nullish(),
        company_id: z.string().uuid().nullish(),
        valid_until: z.coerce.date().nullish(),
        notes: z.string().max(5000).nullish(),
        items: z.array(itemSchema).min(1).max(500),
        custom: customSchema,
      }).parse(req.body);
      const s = req.session;
      const offer = await withTenant(s.tenantId, async (tx) => {
        const [parent] = await tx`SELECT * FROM customers WHERE id = ${b.customer_id}`;
        const fields = { ...(await applyForm(tx, s, 'offer', b as Row, null, parent)), ...(await applyItems(tx, s, b.items, [])) };
        if (Object.keys(fields).length) return { fields };
        const number = await nextNumber(tx, s.tenantId);
        const [o] = await tx`
          INSERT INTO offers (tenant_id, number, customer_id, branch_id, space_id, company_id, owner_id, status, current_version, valid_until, notes, custom)
          VALUES (${s.tenantId}, ${number}, ${b.customer_id}, ${b.branch_id ?? null}, ${b.space_id ?? null},
                  ${b.company_id ?? null}, ${s.userId}, 'draft', 1, ${(b.valid_until as Date | string | null) ?? null}, ${b.notes ?? null}, ${tx.json((b.custom ?? {}) as never)})
          RETURNING id, number, customer_id`;
        await offerEvent(tx, s.tenantId, o.id, 'offer.created', by(s));
        const c = await insertVersion(tx, s, o.id, 1, b.items, b.branch_id ?? null);
        await tx`UPDATE offers SET net_amount = ${c.net}, vat_amount = ${c.vat}, total_amount = ${c.total} WHERE id = ${o.id}`;
        await logActivity(tx, s, o, 'offer_updated', 'Νέα προσφορά', `${o.number} · v.01`);
        return o;
      });
      await publish({ tenantId: s.tenantId, type: 'offer.updated', data: { id: offer.id } });
      return reply.code(201).send(offer);
    });

    // ---- Detail (any version) ----
    r.get('/offers/:id', async (req, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const { version } = z.object({ version: z.coerce.number().int().positive().optional() }).parse(req.query);
      const s = req.session;
      return withTenant(s.tenantId, async (tx) => {
        const [offer] = await tx`
          SELECT o.*, c.name AS customer_name, b.name AS branch_name, sp.name AS space_name,
                 co.name AS company_name, co.vat AS company_vat, u.full_name AS owner_name
          FROM offers o JOIN customers c ON c.id = o.customer_id
          LEFT JOIN branches b ON b.id = o.branch_id
          LEFT JOIN spaces sp ON sp.id = o.space_id
          LEFT JOIN companies co ON co.id = o.company_id
          LEFT JOIN users u ON u.id = o.owner_id
          WHERE o.id = ${id}`;
        if (!offer) return reply.code(404).send({ error: 'not_found' });
        const v = version ?? offer.current_version;
        const versions = await tx`
          SELECT v.version, v.net_amount, v.vat_amount, v.total_amount, v.created_at, v.note, u.full_name AS created_by_name
          FROM offer_versions v LEFT JOIN users u ON u.id = v.created_by
          WHERE v.tenant_id = ${s.tenantId} AND v.offer_id = ${id} ORDER BY v.version DESC`;
        const items = await tx`
          SELECT i.id, i.position, i.product_id, i.space_id, sp.name AS space_name, i.description, i.unit, i.quantity, i.unit_price, i.discount, i.vat_rate, i.net_amount, i.vat_amount
          FROM offer_items i JOIN offer_versions v ON v.id = i.version_id LEFT JOIN spaces sp ON sp.id = i.space_id
          WHERE v.tenant_id = ${s.tenantId} AND v.offer_id = ${id} AND v.version = ${v}
          ORDER BY i.position`;
        const approvals = await tx`
          SELECT a.id, a.step, a.title, a.required_role, a.status, a.decided_at, a.comment, u.full_name AS approver_name
          FROM offer_approvals a LEFT JOIN users u ON u.id = a.approver_id
          WHERE a.offer_id = ${id} AND a.version = ${offer.current_version} ORDER BY a.step`;
        const nextStep = approvals.find((a) => a.status === 'pending');
        const { public_token, ...rest } = offer;
        return {
          offer: rest,
          version: v,
          versions,
          items,
          approvals,
          publicUrl: public_token ? appUrl(`/el/p/${public_token}`) : null,
          can: {
            edit: EDITABLE.has(offer.status) && can(s, 'offers.edit'),
            submit: ['draft', 'in_progress'].includes(offer.status) && can(s, 'offers.edit'),
            approve: offer.status === 'pending_approval' && !!nextStep && (s.level ?? 0) >= (APPROVAL_LEVEL[nextStep.required_role] ?? 99),
            send: ['approved', 'sent'].includes(offer.status) && can(s, 'offers.edit'),
          },
        };
      });
    });

    // ---- New version (edit items) ----
    r.put('/offers/:id/items', async (req, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const b = z.object({
        items: z.array(itemSchema).min(1).max(500),
        note: z.string().max(500).nullish(),
        valid_until: z.coerce.date().nullish(),
        branch_id: z.string().uuid().nullish(),
        space_id: z.string().uuid().nullish(),
        company_id: z.string().uuid().nullish(),
        notes: z.string().max(5000).nullish(),
        custom: customSchema,
      }).parse(req.body);
      const s = req.session;
      if (!can(s, 'offers.edit')) return reply.code(403).send({ error: 'forbidden' });
      const res = await withTenant(s.tenantId, async (tx) => {
        const [o] = await tx`SELECT * FROM offers WHERE id = ${id} FOR UPDATE`;
        if (!o) return { code: 404 as const };
        if (!EDITABLE.has(o.status)) return { code: 409 as const };
        const prev = await tx`
          SELECT i.* FROM offer_items i JOIN offer_versions v ON v.id = i.version_id
          WHERE v.offer_id = ${id} AND v.version = ${o.current_version} ORDER BY i.position`;
        const fields = { ...(await applyForm(tx, s, 'offer', b as Row, o)), ...(await applyItems(tx, s, b.items, prev)) };
        if (Object.keys(fields).length) return { code: 400 as const, fields };
        const v = o.current_version + 1;
        const c = await insertVersion(tx, s, id, v, b.items, b.branch_id === undefined ? o.branch_id : b.branch_id, b.note);
        // A new version invalidates previous approvals and the public link
        await tx`
          UPDATE offers SET current_version = ${v}, status = 'draft', public_token = NULL, sent_at = NULL,
                 net_amount = ${c.net}, vat_amount = ${c.vat}, total_amount = ${c.total}, updated_at = now(),
                 valid_until = coalesce(${b.valid_until ?? null}, valid_until),
                 branch_id = ${b.branch_id === undefined ? tx`branch_id` : b.branch_id},
                 space_id = ${b.space_id === undefined ? tx`space_id` : b.space_id},
                 company_id = ${b.company_id === undefined ? tx`company_id` : b.company_id},
                 notes = ${b.notes === undefined ? tx`notes` : b.notes},
                 custom = ${b.custom === undefined ? tx`custom` : tx.json(b.custom as never)}
          WHERE id = ${id}`;
        await logActivity(tx, s, o, 'offer_updated', 'Νέα έκδοση προσφοράς', `${o.number} · v.${String(v).padStart(2, '0')}`);
        return { code: 200 as const, version: v };
      });
      if (res.code !== 200) return reply.code(res.code).send({ error: res.code === 404 ? 'not_found' : 'not_editable' });
      await publish({ tenantId: s.tenantId, type: 'offer.updated', data: { id } });
      const { code: _code, ...body } = res;
      return body;
    });

    // ---- Submit for approval (creates steps from the tenant's flow) ----
    r.post('/offers/:id/submit', async (req, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const s = req.session;
      const res = await withTenant(s.tenantId, async (tx) => {
        const [o] = await tx`SELECT id, number, status, current_version, customer_id, net_amount FROM offers WHERE id = ${id} FOR UPDATE`;
        if (!o) return { code: 404 as const };
        if (!['draft', 'in_progress'].includes(o.status)) return { code: 409 as const };
        const steps = await tx`
          SELECT step, title, required_role FROM approval_flow_steps
          WHERE tenant_id = ${s.tenantId} AND min_amount <= ${o.net_amount} ORDER BY step`;
        await tx`DELETE FROM offer_approvals WHERE offer_id = ${id} AND version = ${o.current_version}`;
        if (!steps.length) {
          await tx`UPDATE offers SET status = 'approved', updated_at = now() WHERE id = ${id}`;
          await offerEvent(tx, s.tenantId, id, 'offer.approved', by(s));
          await logActivity(tx, s, o, 'approval', 'Αυτόματη έγκριση', `${o.number} · κάτω από τα όρια έγκρισης`);
          return { code: 200 as const, status: 'approved' };
        }
        await tx`INSERT INTO offer_approvals ${tx(steps.map((st, i) => ({
          tenant_id: s.tenantId, offer_id: id, version: o.current_version, step: i + 1, title: st.title, required_role: st.required_role,
        })))}`;
        await tx`UPDATE offers SET status = 'pending_approval', updated_at = now() WHERE id = ${id}`;
        await offerEvent(tx, s.tenantId, id, 'offer.submitted', by(s));
        await logActivity(tx, s, o, 'offer_updated', 'Υποβολή για έγκριση', `${o.number} · ${steps[0].title}`);
        const approvers = (await usersWithRole(tx, s.tenantId, steps[0].required_role)).filter((u) => u !== s.userId);
        if (approvers.length) {
          await enqueue('notify', {
            tenantId: s.tenantId, userIds: approvers, title: `Αίτημα έγκρισης: ${o.number}`,
            body: `Βήμα: ${steps[0].title}`, url: `/el/offers/${id}`,
          }, tx);
        }
        return { code: 200 as const, status: 'pending_approval' };
      });
      if (res.code !== 200) return reply.code(res.code).send({ error: res.code === 404 ? 'not_found' : 'invalid_status' });
      await publish({ tenantId: s.tenantId, type: 'offer.updated', data: { id } });
      const { code: _code, ...body } = res;
      return body;
    });

    // ---- Approve / reject the current step ----
    r.post('/offers/:id/decision', async (req, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const b = z.object({ decision: z.enum(['approve', 'reject']), comment: z.string().max(1000).nullish() }).parse(req.body);
      const s = req.session;
      const res = await withTenant(s.tenantId, async (tx) => {
        const [o] = await tx`SELECT id, number, status, current_version, customer_id, owner_id FROM offers WHERE id = ${id} FOR UPDATE`;
        if (!o) return { code: 404 as const, error: 'not_found' };
        if (o.status !== 'pending_approval') return { code: 409 as const, error: 'invalid_status' };
        const [step] = await tx`
          SELECT id, step, title, required_role FROM offer_approvals
          WHERE offer_id = ${id} AND version = ${o.current_version} AND status = 'pending' ORDER BY step LIMIT 1`;
        if (!step) return { code: 409 as const, error: 'nothing_to_approve' };
        if ((s.level ?? 0) < (APPROVAL_LEVEL[step.required_role] ?? 99)) return { code: 403 as const, error: 'forbidden' };

        await tx`UPDATE offer_approvals SET status = ${b.decision === 'approve' ? 'approved' : 'rejected'},
                   approver_id = ${s.userId}, decided_at = now(), comment = ${b.comment ?? null} WHERE id = ${step.id}`;

        let status = 'pending_approval';
        let notify: { users: string[]; title: string; body: string } | null = null;
        if (b.decision === 'reject') {
          status = 'in_progress';
          await logActivity(tx, s, o, 'approval', 'Απόρριψη έγκρισης', `${step.title}${b.comment ? ' · ' + b.comment : ''}`);
          notify = { users: [o.owner_id], title: `Επιστροφή για αλλαγές: ${o.number}`, body: b.comment || step.title };
        } else {
          const [next] = await tx`
            SELECT step, title, required_role FROM offer_approvals
            WHERE offer_id = ${id} AND version = ${o.current_version} AND status = 'pending' ORDER BY step LIMIT 1`;
          await logActivity(tx, s, o, 'approval', 'Έγκριση προσφοράς', `${step.title} · ${o.number}`);
          if (next) {
            const approvers = (await usersWithRole(tx, s.tenantId, next.required_role)).filter((u) => u !== s.userId);
            if (approvers.length) await enqueue('notify', { tenantId: s.tenantId, userIds: approvers, title: `Αίτημα έγκρισης: ${o.number}`, body: `Βήμα: ${next.title}`, url: `/el/offers/${id}` }, tx);
            notify = { users: [o.owner_id], title: `Έγκριση βήματος: ${o.number}`, body: step.title };
          } else {
            status = 'approved';
            notify = { users: [o.owner_id], title: `Εγκρίθηκε: ${o.number}`, body: 'Η προσφορά είναι έτοιμη για αποστολή' };
          }
        }
        if (status !== 'pending_approval') await tx`UPDATE offers SET status = ${status}, updated_at = now() WHERE id = ${id}`;
        if (status === 'approved') await offerEvent(tx, s.tenantId, id, 'offer.approved', by(s));
        if (notify && notify.users[0] && notify.users[0] !== s.userId) {
          await enqueue('notify', { tenantId: s.tenantId, userIds: notify.users, title: notify.title, body: notify.body, url: `/el/offers/${id}` }, tx);
        }
        return { code: 200 as const, status };
      });
      if (res.code !== 200) return reply.code(res.code).send({ error: res.error });
      await publish({ tenantId: s.tenantId, type: 'offer.updated', data: { id, status: res.status } });
      const { code: _code, ...body } = res;
      return body;
    });

    // ---- Send to customer: public link (+ email if SMTP configured) ----
    /** Subject and text the send dialog starts from (organisation template, filled in), plus the customer's email. */
    r.get('/offers/:id/email-draft', async (req, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const q = z.object({ locale: z.enum(['el', 'en']).default('el'), template: z.enum(TEMPLATE_KEYS).default('offer_send') }).parse(req.query);
      const s = req.session;
      const d = await withTenant(s.tenantId, (tx) => emailContext(tx, s, id));
      if (!d) return reply.code(404).send({ error: 'not_found' });
      const tpl = template(d.settings, q.template, q.locale);
      const vars = emailVars(d, q.locale, '{link}');
      return { to: d.customer_email, subject: fill(tpl.subject, vars), body: fill(tpl.body, vars), track: d.settings.track_opens, own_smtp: d.own_smtp, can_send: env.smtpConfigured || d.own_smtp };
    });

    r.post('/offers/:id/send', async (req, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const b = z.object({
        email: optEmails(1000),   // one or more addresses (a; b)
        cc: optEmails(1000),
        subject: z.string().trim().max(300).nullish(),
        message: z.string().max(5000).nullish(),     // the email text (edited in the dialog); template if empty
        template: z.enum(TEMPLATE_KEYS).default('offer_send'),
        locale: z.enum(['el', 'en']).default('el'),
      }).parse(req.body ?? {});
      const s = req.session;
      const res = await withTenant(s.tenantId, async (tx) => {
        const [o] = await tx`
          SELECT o.id, o.number, o.status, o.customer_id, o.public_token, o.current_version
          FROM offers o WHERE o.id = ${id} FOR UPDATE OF o`;
        if (!o) return { code: 404 as const };
        if (!['approved', 'sent'].includes(o.status)) return { code: 409 as const };
        const token = o.public_token ?? randomBytes(24).toString('base64url');
        const first = o.status !== 'sent';
        await tx`UPDATE offers SET status = 'sent', public_token = ${token}, sent_at = ${first ? tx`now()` : tx`coalesce(sent_at, now())`},
                 sent_to = coalesce(${b.email ?? null}, sent_to), updated_at = now() WHERE id = ${id}`;
        if (first) await offerEvent(tx, s.tenantId, id, 'offer.sent', by(s));
        const url = appUrl(`/${b.locale}/p/${token}`);
        let messageId: string | null = null;
        if (b.email) {
          const d = (await emailContext(tx, s, id))!;
          const tpl = template(d.settings, b.template, b.locale);
          const vars = emailVars(d, b.locale, url);
          const subject = (b.subject?.trim() || fill(tpl.subject, vars)).slice(0, 300);
          // The link is always included: {link} where the text has it, else the button below the text
          const body = fill(b.message?.trim() || tpl.body, vars);
          const track = d.settings.track_opens ? randomBytes(24).toString('base64url') : null;
          const [m] = await tx`
            INSERT INTO email_messages (tenant_id, offer_id, customer_id, user_id, kind, to_addr, cc_addr, subject, track_token)
            VALUES (${s.tenantId}, ${id}, ${o.customer_id}, ${s.userId}, ${b.template === 'offer_reminder' ? 'reminder' : 'offer'}, ${b.email}, ${b.cc ?? null}, ${subject}, ${track})
            RETURNING id`;
          messageId = m.id;
          const label = b.locale === 'el' ? 'Προβολή & αποδοχή προσφοράς' : 'View & accept the offer';
          const html = renderHtml({
            brand: d.brand, logoUrl: d.logo_url, color: d.color, body, signature: d.settings.signature,
            button: { label, url }, footer: [d.company_name ?? d.brand, d.company_vat ? `ΑΦΜ ${d.company_vat}` : null].filter(Boolean).join(' · '),
            pixelUrl: track ? appUrl(`/api/public/e/${track}.gif`) : null,
          });
          const replyTo = d.settings.reply_to_owner ? (d.owner_email ?? d.sender_email) : (d.settings.reply_to ?? null);
          const bcc = [b.cc && mailList(b.cc), d.settings.bcc_sender ? d.sender_email : null].filter(Boolean).join(', ') || null;
          await enqueue('email', {
            to: mailList(b.email), subject, text: body.includes(url) ? body : `${body}\n\n${label}: ${url}`, html,
            tenantId: s.tenantId, messageId: m.id as string, fromName: d.settings.from_name || d.brand, replyTo, bcc,
          }, tx);
        }
        await logActivity(tx, s, o, 'email_sent', b.template === 'offer_reminder' ? 'Υπενθύμιση προσφοράς' : 'Αποστολή προσφοράς',
          `${o.number} · v.${String(o.current_version).padStart(2, '0')}${b.email ? ' → ' + b.email : ''}`);
        const own = b.email ? (await tx`SELECT smtp_enc IS NOT NULL AS own FROM tenants WHERE id = ${s.tenantId}`)[0].own : false;
        return { code: 200 as const, url, emailed: !!b.email && (env.smtpConfigured || own), message_id: messageId };
      });
      if (res.code !== 200) return reply.code(res.code).send({ error: res.code === 404 ? 'not_found' : 'not_approved' });
      await publish({ tenantId: s.tenantId, type: 'offer.updated', data: { id } });
      const { code: _code, ...body } = res;
      return body;
    });
  });

  // ======================= Public (customer link, no login) =======================
  const tokenParam = z.object({ token: z.string().min(20).max(64).regex(/^[A-Za-z0-9_-]+$/) });

  // The token is the only key here: unguessable (192 bits), cleared when a new version is created.
  async function loadPublic(token: string) {
    const [o] = await sql`
      SELECT o.id, o.tenant_id, o.number, o.status, o.current_version, o.net_amount, o.vat_amount, o.total_amount,
             o.valid_until, o.sent_at, o.responded_at, o.responder_name, o.notes, o.owner_id, o.customer_id, o.signature,
             c.name AS customer_name, b.name AS branch_name, sp.name AS space_name,
             co.name AS company_name, co.vat AS company_vat, t.name AS tenant_name, u.full_name AS owner_name, u.email AS owner_email
      FROM offers o JOIN customers c ON c.id = o.customer_id JOIN tenants t ON t.id = o.tenant_id
      LEFT JOIN branches b ON b.id = o.branch_id LEFT JOIN spaces sp ON sp.id = o.space_id
      LEFT JOIN companies co ON co.id = o.company_id LEFT JOIN users u ON u.id = o.owner_id
      WHERE o.public_token = ${token}`;
    return o;
  }

  app.get('/public/offers/:token', async (req, reply) => {
    const { token } = tokenParam.parse(req.params);
    const o = await loadPublic(token);
    if (!o) return reply.code(404).send({ error: 'not_found' });
    const items = await sql`
      SELECT i.position, sp.name AS space_name, i.description, i.unit, i.quantity, i.unit_price, i.discount, i.vat_rate, i.net_amount, i.vat_amount
      FROM offer_items i JOIN offer_versions v ON v.id = i.version_id LEFT JOIN spaces sp ON sp.id = i.space_id
      WHERE v.tenant_id = ${o.tenant_id} AND v.offer_id = ${o.id} AND v.version = ${o.current_version} ORDER BY i.position`;
    // Customer opened the link (not counted for the team's own browsers, which carry a session cookie)
    if (!req.cookies[COOKIE] && (req.query as { preview?: string }).preview === undefined) {
      const [v] = await sql`
        UPDATE offers SET view_count = view_count + 1, viewed_at = coalesce(viewed_at, now()), last_viewed_at = now()
        WHERE id = ${o.id} RETURNING view_count, (SELECT email_settings FROM tenants WHERE id = ${o.tenant_id}) AS es`;
      if (v?.view_count === 1 && o.status === 'sent') {
        await withTenant(o.tenant_id, async (tx) => {
          await tx`INSERT INTO activities (tenant_id, customer_id, offer_id, kind, title, body)
                   VALUES (${o.tenant_id}, ${o.customer_id}, ${o.id}, 'offer_viewed', 'Ο πελάτης άνοιξε την προσφορά', ${o.number})`;
          if (o.owner_id && readSettings(v.es).notify_view) {
            await enqueue('notify', { tenantId: o.tenant_id, userIds: [o.owner_id], title: `👀 ${o.number}`, body: `${o.customer_name} άνοιξε την προσφορά`, url: `/el/offers/${o.id}` }, tx);
          }
        });
        await publish({ tenantId: o.tenant_id, type: 'offer.updated', data: { id: o.id } });
      }
    }
    const { id: _i, tenant_id: _t, owner_id: _o, customer_id: _c, ...pub } = o;
    const expired = !!o.valid_until && new Date(o.valid_until) < new Date(new Date().toDateString());
    return { offer: pub, items, expired };
  });

  app.post('/public/offers/:token/respond', async (req, reply) => {
    const { token } = tokenParam.parse(req.params);
    const b = z.object({
      decision: z.enum(['accept', 'reject']), name: z.string().trim().min(2).max(120), note: z.string().max(2000).nullish(),
      email: z.string().trim().email().max(320).nullish(),
      // Drawn signature (PNG data URL), required for acceptance
      signature: z.string().max(300000).regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/).nullish(),
      agree: z.boolean().optional(),
    }).parse(req.body);
    if (b.decision === 'accept' && (!b.signature || !b.agree)) return reply.code(400).send({ error: 'signature_required' });
    const o = await loadPublic(token);
    if (!o) return reply.code(404).send({ error: 'not_found' });
    if (o.status !== 'sent') return reply.code(409).send({ error: 'already_responded' });
    if (o.valid_until && new Date(o.valid_until) < new Date(new Date().toDateString())) return reply.code(410).send({ error: 'expired' });
    const status = b.decision === 'accept' ? 'accepted' : 'rejected';
    await withTenant(o.tenant_id, async (tx) => {
      const [u] = await tx`
        UPDATE offers SET status = ${status}, responded_at = now(), responder_name = ${b.name}, response_note = ${b.note ?? null},
               responder_email = ${b.email ?? null}, signature = ${b.decision === 'accept' ? b.signature! : null},
               responder_ip = ${req.ip}, responder_ua = ${String(req.headers['user-agent'] ?? '').slice(0, 500)}, updated_at = now()
        WHERE id = ${o.id} AND status = 'sent' RETURNING id`;
      if (!u) return;
      await offerEvent(tx, o.tenant_id, o.id, status === 'accepted' ? 'offer.accepted' : 'offer.rejected', { type: 'customer' });
      await tx`INSERT INTO activities (tenant_id, customer_id, offer_id, kind, title, body)
               VALUES (${o.tenant_id}, ${o.customer_id}, ${o.id}, 'approval',
                       ${status === 'accepted' ? 'Αποδοχή από τον πελάτη' : 'Απόρριψη από τον πελάτη'},
                       ${`${o.number} · ${b.name}${b.note ? ' · ' + b.note : ''}`})`;
      if (o.owner_id) {
        await enqueue('notify', {
          tenantId: o.tenant_id, userIds: [o.owner_id],
          title: status === 'accepted' ? `🎉 Αποδοχή: ${o.number}` : `Απόρριψη: ${o.number}`,
          body: `${o.customer_name} · ${b.name}`, url: `/el/offers/${o.id}`,
        }, tx);
      }
    });
    await publish({ tenantId: o.tenant_id, type: 'offer.updated', data: { id: o.id, status } });
    return { ok: true, status };
  });
}
