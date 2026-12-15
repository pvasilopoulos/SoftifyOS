// Customers → Map: customers or stores on Google Maps, with the same search and filters as the lists.
// The viewport is loaded as points (≤ MAX_POINTS) or, when there are more, as grid clusters computed in SQL.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { likeAny, narrowSearch, searchPatterns, withTenant, type Tx } from '../db.js';
import { can, requireAuth, type Session } from '../auth.js';
import { env } from '../env.js';
import { filterSql, parseFilters } from '../filters.js';
import { effectiveRules, rulesColumn } from '../color-rules.js';
import { audit } from './settings.js';

export const MAX_POINTS = 800;
const OPEN_OFFERS = ['draft', 'in_progress', 'pending_approval', 'approved', 'sent'];
const layer = z.enum(['stores', 'customers']);
const coord = (min: number, max: number) => z.coerce.number().min(min).max(max);
const listQuery = z.object({ layer, q: z.string().trim().max(100).optional() });
const boxQuery = listQuery.extend({
  n: coord(-90, 90), s: coord(-90, 90), e: coord(-180, 180), w: coord(-180, 180),
  // cluster grid (the map's size on screen ÷ ~64 px)
  gx: z.coerce.number().int().min(2).max(40).default(12), gy: z.coerce.number().int().min(2).max(40).default(8),
});
const itemParams = z.object({ layer, id: z.string().uuid() });

type Layer = z.infer<typeof layer>;

/**
 * FROM … WHERE … of a layer: same conditions as the Stores / Customers lists (search, f_* filters, not archived).
 * Wrapped in an object: a bare query fragment returned from an async function would be awaited (run) on its own.
 */
async function source(tx: Tx, s: Session, L: Layer, query: Record<string, unknown>, q?: string) {
  const T = s.tenantId;
  const key = await narrowSearch(tx, T, q && q.length >= 2 ? searchPatterns(q) : null, L === 'stores' ? ['branches', 'customers'] : ['customers']);
  if (L === 'stores') {
    const f = parseFilters(query, 'stores');
    return { from: tx`FROM branches t JOIN customers c ON c.id = t.customer_id
      WHERE t.tenant_id = ${T} AND c.archived_at IS NULL
        ${filterSql(tx, f, s, 'stores', { c: 'c', b: 't' })}
        ${key ? tx`AND ((${likeAny(tx, 't.search', key)}) OR t.customer_id IN (SELECT id FROM customers WHERE tenant_id = ${T} AND (${likeAny(tx, 'search', key)})))` : tx``}` };
  }
  const f = parseFilters(query, 'customers');
  return { from: tx`FROM customers t
    WHERE t.tenant_id = ${T} AND t.archived_at IS NULL
      ${filterSql(tx, f, s, 'customers', { c: 't' })}
      ${key ? tx`AND (${likeAny(tx, 't.search', key)})` : tx``}` };
}

export default async function mapRoutes(app: FastifyInstance) {
  await app.register(async (r) => {
    r.addHook('preHandler', requireAuth);

    // What the map page needs: the browser key (restricted to the app's domain), and whether addresses get located
    r.get('/map/config', async (req) => ({
      browserKey: env.maps.browserKey || null,
      mapId: env.maps.mapId,
      geocoding: Boolean(env.maps.serverKey),
      canEdit: can(req.session, 'customers.edit'),
    }));

    // Counts for the current search / filters: located, waiting, not found, without an address; and their bounds
    r.get('/map/stats', async (req) => {
      const q = listQuery.parse(req.query);
      const s = req.session;
      return withTenant(s.tenantId, async (tx) => {
        const { from } = await source(tx, s, q.layer, req.query as Record<string, unknown>, q.q);
        const [row] = await tx`
          SELECT count(*)::int AS total, count(t.lat)::int AS located,
                 count(*) FILTER (WHERE t.geo_want IS NOT NULL AND t.geo_addr IS DISTINCT FROM t.geo_want)::int AS pending,
                 count(*) FILTER (WHERE t.lat IS NULL AND t.geo_status = 'none' AND t.geo_addr = t.geo_want)::int AS not_found,
                 count(*) FILTER (WHERE t.geo_want IS NULL)::int AS no_address,
                 min(t.lat) AS s, max(t.lat) AS n, min(t.lng) AS w, max(t.lng) AS e
          ${from}`;
        return { ...row, bounds: row.n == null ? null : { n: row.n, s: row.s, e: row.e, w: row.w } };
      });
    });

    // The viewport: points, or clusters when there are more than MAX_POINTS
    r.get('/map/points', async (req) => {
      const q = boxQuery.parse(req.query);
      const s = req.session;
      const [w, e] = q.w <= q.e ? [q.w, q.e] : [q.e, q.w];
      return withTenant(s.tenantId, async (tx) => {
        const { from } = await source(tx, s, q.layer, req.query as Record<string, unknown>, q.q);
        const box = tx`AND t.lat BETWEEN ${Math.min(q.s, q.n)} AND ${Math.max(q.s, q.n)} AND t.lng BETWEEN ${w} AND ${e}`;
        const [{ n }] = await tx`SELECT count(*)::int AS n FROM (SELECT 1 ${from} ${box} LIMIT ${MAX_POINTS + 1}) x`;
        if (n > MAX_POINTS) {
          // gx × gy cells over the viewport; each cluster sits at the average position of its points
          const cy = Math.max(Math.abs(q.n - q.s) / q.gy, 1e-6), cx = Math.max((e - w) / q.gx, 1e-6);
          const clusters = await tx`
            SELECT count(*)::int AS count, avg(t.lat) AS lat, avg(t.lng) AS lng
            ${from} ${box}
            GROUP BY floor(t.lat / ${cy}), floor(t.lng / ${cx})`;
          return { points: [], clusters };
        }
        const rules = await effectiveRules(tx, s, q.layer);
        const points = q.layer === 'stores'
          ? await tx`SELECT t.id, t.lat, t.lng, t.name, t.city, t.status, t.geo_status, c.name AS customer_name
                     ${rulesColumn(tx, s, rules, 'stores', 'stores', { c: 'c', b: 't' })} ${from} ${box} ORDER BY t.id`
          : await tx`SELECT t.id, t.lat, t.lng, t.name, t.address_city AS city, t.status, t.geo_status
                     ${rulesColumn(tx, s, rules, 'customers', 'customers', { c: 't' })} ${from} ${box} ORDER BY t.id`;
        return { points, clusters: [] };
      });
    });

    // The card of a pin: basic fields, last contact, open offers
    r.get('/map/item/:layer/:id', async (req, reply) => {
      const { layer: L, id } = itemParams.parse(req.params);
      const s = req.session;
      const row = await withTenant(s.tenantId, async (tx) => {
        const [x] = L === 'stores'
          ? await tx`
            SELECT t.id, t.name, t.trade_name, t.address, t.postal_code, t.city, t.region, t.phone, t.manager_name, t.status,
                   t.lat, t.lng, t.geo_status, t.customer_id, c.name AS customer_name, c.phone AS customer_phone, c.email,
                   (SELECT full_name FROM users WHERE id = c.account_manager_id) AS account_manager,
                   (SELECT max(coalesce(a.completed_at, a.due_at)) FROM crm_activities a
                     WHERE a.tenant_id = ${s.tenantId} AND a.customer_id = c.id AND a.status = 'done') AS last_contact,
                   (SELECT count(*) FROM offers o WHERE o.branch_id = t.id AND o.status = ANY(${OPEN_OFFERS}))::int AS open_offers
            FROM branches t JOIN customers c ON c.id = t.customer_id WHERE t.id = ${id}`
          : await tx`
            SELECT t.id, t.name, t.trade_name, t.address_street AS address, t.address_postal AS postal_code, t.address_city AS city,
                   t.address_region AS region, coalesce(t.phone, t.mobile) AS phone, t.email, t.status, t.category, t.branches_count,
                   t.lat, t.lng, t.geo_status,
                   (SELECT full_name FROM users WHERE id = t.account_manager_id) AS account_manager,
                   (SELECT max(coalesce(a.completed_at, a.due_at)) FROM crm_activities a
                     WHERE a.tenant_id = ${s.tenantId} AND a.customer_id = t.id AND a.status = 'done') AS last_contact,
                   (SELECT count(*) FROM offers o WHERE o.customer_id = t.id AND o.status = ANY(${OPEN_OFFERS}))::int AS open_offers
            FROM customers t WHERE t.id = ${id}`;
        return x;
      });
      if (!row) return reply.code(404).send({ error: 'not_found' });
      return row;
    });

    // Move a pin by hand (kept until the address changes), or ask for the address to be located again
    r.put('/map/location/:layer/:id', async (req, reply) => {
      if (!can(req.session, 'customers.edit')) return reply.code(403).send({ error: 'forbidden' });
      const { layer: L, id } = itemParams.parse(req.params);
      const b = z.union([
        z.object({ lat: coord(-90, 90), lng: coord(-180, 180) }),
        z.object({ reset: z.literal(true) }),
      ]).parse(req.body);
      const s = req.session;
      const table = L === 'stores' ? 'branches' : 'customers';
      const done = await withTenant(s.tenantId, async (tx) => {
        const [x] = 'reset' in b
          ? await tx`UPDATE ${tx(table)} SET geo_addr = NULL, geo_status = NULL, lat = NULL, lng = NULL WHERE id = ${id} RETURNING id`
          : await tx`UPDATE ${tx(table)} SET lat = ${b.lat}, lng = ${b.lng}, geo_status = 'manual', geo_addr = geo_want WHERE id = ${id} RETURNING id`;
        if (x) await audit(tx, s, 'reset' in b ? 'map.location_reset' : 'map.location', `${L === 'stores' ? 'branch' : 'customer'}:${id}`, 'reset' in b ? undefined : { lat: b.lat, lng: b.lng });
        return x;
      });
      if (!done) return reply.code(404).send({ error: 'not_found' });
      return { ok: true };
    });
  });
}
