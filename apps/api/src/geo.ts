// Coordinates for the map (Customers → Map): Google Geocoding, a shared cache and a daily limit.
import { createHash } from 'node:crypto';
import { sql } from './db.js';
import { env } from './env.js';
import { captureError } from './monitor.js';

export type GeoStatus = 'ok' | 'approx' | 'none';
export type GeoResult = { status: GeoStatus; lat: number | null; lng: number | null };
type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Same key as the SQL in resolveFromCache(): md5(lower(address) || '|' || country). */
export const addrHash = (address: string, country: string) => createHash('md5').update(`${address.toLowerCase()}|${country}`).digest('hex');

/** Thrown when geocoding has to stop for this round (quota, key, network). */
export class GeoStop extends Error {}

/** Google Geocoding → coordinates; "approx" when Google only knows the area (street not found). */
export async function geocode(address: string, country: string, key: string, fetcher: Fetcher = fetch): Promise<GeoResult> {
  const url = `https://maps.googleapis.com/maps/api/geocode/json?${new URLSearchParams({
    address, key, language: 'el', region: country.toLowerCase(), components: `country:${country}`,
  })}`;
  let res;
  try { res = await fetcher(url); } catch (e) { throw new GeoStop(`network: ${(e as Error).message}`); }
  if (!res.ok) throw new GeoStop(`http ${res.status}`);
  const j = (await res.json()) as {
    status: string; error_message?: string;
    results?: { partial_match?: boolean; geometry: { location: { lat: number; lng: number }; location_type: string } }[];
  };
  if (j.status === 'ZERO_RESULTS') return { status: 'none', lat: null, lng: null };
  if (j.status !== 'OK' || !j.results?.length) throw new GeoStop(`${j.status}${j.error_message ? `: ${j.error_message}` : ''}`);
  const r = j.results[0];
  const exact = ['ROOFTOP', 'RANGE_INTERPOLATED'].includes(r.geometry.location_type) && !r.partial_match;
  return { status: exact ? 'ok' : 'approx', lat: r.geometry.location.lat, lng: r.geometry.location.lng };
}

const TABLES = [
  { table: 'branches', country: sql`'GR'` },
  { table: 'customers', country: sql`coalesce(address_country, 'GR')` },
] as const;

/** Rows waiting for coordinates whose address is already in the cache: no Google call needed. */
async function resolveFromCache() {
  let n = 0;
  for (const { table, country } of TABLES) {
    const r = await sql`
      UPDATE ${sql(table)} t SET lat = g.lat, lng = g.lng, geo_status = g.status, geo_addr = t.geo_want
      FROM geocode_cache g
      WHERE t.id IN (SELECT id FROM ${sql(table)} WHERE geo_want IS NOT NULL AND geo_addr IS DISTINCT FROM geo_want LIMIT 5000)
        AND g.addr_hash = md5(lower(t.geo_want) || '|' || ${country})`;
    n += r.count;
  }
  return n;
}

let lastStopReport = 0;
/** Worker: geocode addresses that changed (new rows, edited addresses), within GEOCODE_DAILY_LIMIT. */
export async function geocodeDue(fetcher: Fetcher = fetch, key = env.maps.serverKey, limit = env.maps.dailyLimit) {
  if (!key) return { cached: 0, called: 0 };
  const cached = await resolveFromCache();
  const [{ used }] = await sql`SELECT count(*)::int AS used FROM geocode_cache WHERE created_at >= date_trunc('day', now())`;
  let budget = Math.min(limit - used, 40);   // at most 40 calls per round (every 30 s)
  let called = 0;
  try {
    for (const { table, country } of TABLES) {
      if (budget <= 0) break;
      const rows = await sql<{ id: string; geo_want: string; country: string }[]>`
        SELECT id, geo_want, ${country} AS country FROM ${sql(table)}
        WHERE geo_want IS NOT NULL AND geo_addr IS DISTINCT FROM geo_want LIMIT ${budget}`;
      for (const r of rows) {
        const h = addrHash(r.geo_want, r.country);
        let [g] = await sql<GeoResult[]>`SELECT status, lat, lng FROM geocode_cache WHERE addr_hash = ${h}`;
        if (!g) {
          g = await geocode(r.geo_want, r.country, key, fetcher);
          budget--; called++;
          await sql`INSERT INTO geocode_cache (addr_hash, lat, lng, status) VALUES (${h}, ${g.lat}, ${g.lng}, ${g.status}) ON CONFLICT DO NOTHING`;
        }
        // Only if the address did not change meanwhile
        await sql`UPDATE ${sql(table)} SET lat = ${g.lat}, lng = ${g.lng}, geo_status = ${g.status}, geo_addr = geo_want
                  WHERE id = ${r.id} AND geo_want = ${r.geo_want}`;
        if (budget <= 0) break;
      }
    }
  } catch (e) {
    if (!(e instanceof GeoStop)) throw e;
    // Quota / invalid key / network: try again next round; report at most once an hour
    if (Date.now() - lastStopReport > 3_600_000) { lastStopReport = Date.now(); await captureError('worker', e, { job: 'geocode' }); }
  }
  return { cached, called };
}
