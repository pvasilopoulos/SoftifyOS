'use client';
// Customers → Map: customers or stores on Google Maps, with the list's search and filters.
// Points come per viewport (/map/points); over ~800 the server sends clusters instead.
import clsx from 'clsx';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { Building2, Crosshair, ExternalLink, Loader2, LocateFixed, MapPin, Move, Navigation, Phone, RotateCcw, Store, Users, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { Link } from '@/i18n/navigation';
import { COLOR_HEX, hexOf, useIndexColors } from './index-colors';
import { useToast } from './providers';

export type MapLayer = 'stores' | 'customers';
type Config = { browserKey: string | null; mapId: string; geocoding: boolean; canEdit: boolean };
type Stats = { total: number; located: number; pending: number; not_found: number; no_address: number; bounds: Box | null };
type Box = { n: number; s: number; e: number; w: number; gx?: number; gy?: number };
type Point = { id: string; lat: number; lng: number; name: string; city: string | null; status: string; geo_status: string | null; customer_name?: string; color_rules?: string[] };
type Cluster = { count: number; lat: number; lng: number };
type Item = {
  id: string; name: string; trade_name: string | null; address: string | null; postal_code: string | null; city: string | null; region: string | null;
  phone: string | null; email: string | null; status: string; lat: number | null; lng: number | null; geo_status: string | null;
  customer_id?: string; customer_name?: string; customer_phone?: string | null; manager_name?: string | null; category?: string | null;
  branches_count?: number; account_manager: string | null; last_contact: string | null; open_offers: number;
};

// ---- Google Maps JS API, loaded once ----
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type G = any;
let loader: Promise<G> | null = null;
function loadGoogle(key: string | null, language: string): Promise<G> {
  if (loader) return loader;
  loader = new Promise((resolve, reject) => {
    const w = window as unknown as { google?: G; __gmReady?: () => void };
    if (w.google?.maps?.importLibrary) { resolve(w.google); return; }
    w.__gmReady = () => resolve(w.google);
    const s = document.createElement('script');
    const p = new URLSearchParams({ v: 'weekly', loading: 'async', callback: '__gmReady', language, region: 'GR' });
    if (key) p.set('key', key);
    s.src = `https://maps.googleapis.com/maps/api/js?${p}`;
    s.async = true;
    s.onerror = () => { loader = null; reject(new Error('maps')); };
    document.head.appendChild(s);
  });
  return loader;
}

const round = (x: number) => Math.round(x * 1000) / 1000;
const DEFAULT_CENTER = { lat: 38.6, lng: 23.6 };   // Greece
const navUrl = (lat: number, lng: number) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371, r = Math.PI / 180;
  const x = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

/** The pin: colour of the first matching colour rule (else the brand colour); hollow when the address was only approximate. */
function pinEl(color: string, approx: boolean, selected: boolean) {
  const d = document.createElement('div');
  d.style.cssText = `width:${selected ? 26 : 18}px;height:${selected ? 26 : 18}px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);`
    + `background:${approx ? '#fff' : color};border:3px solid ${color};box-shadow:0 1px 4px rgba(0,0,0,.35);cursor:pointer;transition:all .12s`;
  return d;
}
function clusterEl(count: number) {
  const d = document.createElement('div');
  const size = count < 10 ? 30 : count < 100 ? 36 : count < 1000 ? 44 : 52;
  d.style.cssText = `width:${size}px;height:${size}px;border-radius:50%;display:grid;place-items:center;cursor:pointer;`
    + 'background:rgba(99,82,240,.88);color:#fff;font:600 12px system-ui;border:3px solid rgba(255,255,255,.85);box-shadow:0 2px 6px rgba(0,0,0,.3)';
  d.textContent = count >= 10000 ? `${Math.round(count / 1000)}k` : count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
  return d;
}
function meEl() {
  const d = document.createElement('div');
  d.style.cssText = 'width:16px;height:16px;border-radius:50%;background:#1a73e8;border:3px solid #fff;box-shadow:0 0 0 6px rgba(26,115,232,.25)';
  return d;
}

export function CustomerMap({ layer, onLayer, q, filterQuery }: { layer: MapLayer; onLayer: (l: MapLayer) => void; q: string; filterQuery: string }) {
  const t = useTranslations('map');
  const ts = useTranslations('status');
  const fmt = useFormatter();
  const locale = useLocale();
  const toast = useToast();
  const qc = useQueryClient();
  const el = useRef<HTMLDivElement>(null);
  const [g, setG] = useState<G>(null);
  const map = useRef<G>(null);
  const markers = useRef(new Map<string, G>());
  const me = useRef<G>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [center, setCenter] = useState(DEFAULT_CENTER);
  const [mePos, setMePos] = useState<{ lat: number; lng: number } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [failed, setFailed] = useState(false);

  const extra = `${q.length >= 2 ? `&q=${encodeURIComponent(q)}` : ''}${filterQuery ? `&${filterQuery}` : ''}`;
  const config = useQuery({ queryKey: ['map-config'], staleTime: 600_000, queryFn: () => api<Config>('/map/config') });
  const stats = useQuery({ queryKey: ['map-stats', layer, extra], queryFn: () => api<Stats>(`/map/stats?layer=${layer}${extra}`) });
  const points = useQuery<{ points: Point[]; clusters: Cluster[] }>({
    enabled: !!box, placeholderData: (p) => p,
    queryKey: ['map-points', layer, extra, box],
    queryFn: ({ signal }) => api<{ points: Point[]; clusters: Cluster[] }>(`/map/points?layer=${layer}&n=${box!.n}&s=${box!.s}&e=${box!.e}&w=${box!.w}&gx=${box!.gx ?? 12}&gy=${box!.gy ?? 8}${extra}`, { signal }),
  });
  const item = useQuery({
    enabled: !!selected, queryKey: ['map-item', layer, selected],
    queryFn: () => api<Item>(`/map/item/${layer}/${selected}`),
  });
  const rules = useIndexColors().data?.rules[layer] ?? [];
  const colorOf = useCallback((ids?: string[]) => {
    const r = ids?.length ? rules.find((x) => ids.includes(x.id)) : undefined;
    return r ? hexOf(r.color) : '#6352f0';
  }, [rules]);

  // Without a browser key the map only loads in development ("for development purposes only")
  const noKey = config.data && !config.data.browserKey;
  const canLoad = config.data && (config.data.browserKey || process.env.NODE_ENV !== 'production');

  // ---- Create the map ----
  useEffect(() => {
    if (!canLoad || !el.current || map.current) return;
    let off = false;
    loadGoogle(config.data!.browserKey, locale).then(async (google) => {
      if (off || !el.current) return;
      const { Map } = await google.maps.importLibrary('maps');
      await google.maps.importLibrary('marker');
      map.current = new Map(el.current, {
        center: DEFAULT_CENTER, zoom: 6, mapId: config.data!.mapId,
        gestureHandling: 'greedy', clickableIcons: false, streetViewControl: false, mapTypeControl: false, fullscreenControl: true,
      });
      map.current.addListener('idle', () => {
        const b = map.current.getBounds();
        if (!b) return;
        const ne = b.getNorthEast(), sw = b.getSouthWest();
        const r = el.current?.getBoundingClientRect();
        setBox({ n: round(ne.lat()), s: round(sw.lat()), e: round(ne.lng()), w: round(sw.lng()),
          gx: Math.max(2, Math.round((r?.width ?? 768) / 64)), gy: Math.max(2, Math.round((r?.height ?? 512) / 64)) });
        const c = map.current.getCenter();
        setCenter({ lat: c.lat(), lng: c.lng() });
      });
      map.current.addListener('click', () => setSelected(null));
      setG(google);
    }).catch(() => setFailed(true));
    return () => { off = true; };
  }, [canLoad, config.data, locale]);

  // ---- Fit to the results when the layer / search / filters change ----
  const fitted = useRef('');
  useEffect(() => {
    const b = stats.data?.bounds;
    if (!g || !map.current || !b) return;
    const key = `${layer}|${extra}`;
    if (fitted.current === key) return;
    fitted.current = key;
    if (Math.abs(b.n - b.s) < 0.002 && Math.abs(b.e - b.w) < 0.002) { map.current.setCenter({ lat: b.n, lng: b.e }); map.current.setZoom(16); }
    else map.current.fitBounds({ north: b.n, south: b.s, east: b.e, west: b.w }, 40);
  }, [g, stats.data, layer, extra]);

  // ---- Markers: points or clusters of the viewport ----
  useEffect(() => {
    if (!g || !map.current || !points.data) return;
    const { AdvancedMarkerElement } = g.maps.marker;
    const want = new Set<string>();
    for (const c of points.data.clusters) {
      const id = `c:${c.lat.toFixed(5)},${c.lng.toFixed(5)},${c.count}`;
      want.add(id);
      if (markers.current.has(id)) continue;
      const m = new AdvancedMarkerElement({ map: map.current, position: { lat: c.lat, lng: c.lng }, content: clusterEl(c.count), zIndex: 1 });
      m.addListener('click', () => { map.current.setCenter({ lat: c.lat, lng: c.lng }); map.current.setZoom(Math.min(map.current.getZoom() + 3, 18)); });
      markers.current.set(id, m);
    }
    for (const p of points.data.points) {
      const id = `p:${p.id}`;
      want.add(id);
      const sel = p.id === selected;
      const content = pinEl(p.status === 'inactive' ? COLOR_HEX.gray : colorOf(p.color_rules), p.geo_status === 'approx', sel);
      const old = markers.current.get(id);
      if (old) { old.content = content; old.zIndex = sel ? 1000 : 2; continue; }
      const m = new AdvancedMarkerElement({ map: map.current, position: { lat: p.lat, lng: p.lng }, content, title: p.name, zIndex: sel ? 1000 : 2, gmpClickable: true });
      m.addListener('click', () => { setMoving(false); setSelected(p.id); });
      markers.current.set(id, m);
    }
    for (const [id, m] of markers.current) if (!want.has(id)) { m.map = null; markers.current.delete(id); }
  }, [g, points.data, selected, colorOf]);

  // A new layer: forget the old pins and the selection
  useEffect(() => {
    for (const m of markers.current.values()) m.map = null;
    markers.current.clear();
    setSelected(null); setMoving(false);
  }, [layer]);

  // ---- Move a pin by hand (drag, then save) ----
  const save = useMutation({
    mutationFn: (b: { lat: number; lng: number } | { reset: true }) => api(`/map/location/${layer}/${selected}`, { method: 'PUT', json: b }),
    onSuccess: (_, b) => {
      toast({ title: 'reset' in b ? t('resetDone') : t('moved') });
      setMoving(false);
      qc.invalidateQueries({ queryKey: ['map-points'] }); qc.invalidateQueries({ queryKey: ['map-item'] }); qc.invalidateQueries({ queryKey: ['map-stats'] });
    },
    onError: () => toast({ title: t('saveError') }),
  });
  const dragTo = useRef<{ lat: number; lng: number } | null>(null);
  useEffect(() => {
    const m = selected ? markers.current.get(`p:${selected}`) : null;
    if (!m) return;
    m.gmpDraggable = moving;
    if (!moving) return;
    dragTo.current = null;
    const l = m.addListener('dragend', () => { const p = m.position; dragTo.current = { lat: typeof p.lat === 'function' ? p.lat() : p.lat, lng: typeof p.lng === 'function' ? p.lng() : p.lng }; });
    return () => { l.remove(); m.gmpDraggable = false; };
  }, [moving, selected, points.data]);

  // ---- Near me ----
  const locate = () => {
    if (!navigator.geolocation) { toast({ title: t('noLocation') }); return; }
    navigator.geolocation.getCurrentPosition((pos) => {
      const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      setMePos(p);
      if (!g || !map.current) return;
      if (!me.current) me.current = new g.maps.marker.AdvancedMarkerElement({ map: map.current, position: p, content: meEl(), zIndex: 2000 });
      else me.current.position = p;
      map.current.setCenter(p); map.current.setZoom(14);
    }, () => toast({ title: t('noLocation') }), { enableHighAccuracy: true, timeout: 10_000 });
  };
  const fitAll = () => { fitted.current = ''; qc.invalidateQueries({ queryKey: ['map-stats', layer, extra] }); const b = stats.data?.bounds; if (b && map.current) map.current.fitBounds({ north: b.n, south: b.s, east: b.e, west: b.w }, 40); };

  // Nearest pins of the viewport (to me, else to the map centre)
  const origin = mePos ?? center;
  const nearby = useMemo(() => (points.data?.points ?? [])
    .map((p) => ({ ...p, d: km(origin, p) })).sort((a, b) => a.d - b.d).slice(0, 20), [points.data, origin]);
  const focus = (p: Point) => { setSelected(p.id); setMoving(false); map.current?.panTo({ lat: p.lat, lng: p.lng }); if (map.current?.getZoom() < 15) map.current.setZoom(15); };

  const s = stats.data;
  const it = item.data;
  const address = it ? [it.address, [it.postal_code, it.city].filter(Boolean).join(' '), it.region].filter(Boolean).join(', ') : '';
  const href = it ? (layer === 'stores' ? `/customers/${it.customer_id}?tab=branches&branch=${it.id}` : `/customers/${it.id}`) : '#';

  return (
    <div>
      {/* Layer + counts */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="flex rounded-xl border border-border bg-surface p-0.5">
          {([['stores', Store, t('stores')], ['customers', Users, t('customers')]] as const).map(([v, Icon, label]) => (
            <button key={v} onClick={() => onLayer(v)} aria-pressed={layer === v}
              className={clsx('flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition', layer === v ? 'bg-primary text-white' : 'text-muted hover:text-text')}>
              <Icon size={15} /> {label}
            </button>
          ))}
        </div>
        <div className="min-w-0 basis-full text-xs text-muted sm:basis-auto sm:flex-1">
          {s ? (<>
            {t('located', { located: fmt.number(s.located), total: fmt.number(s.total) })}
            {s.pending > 0 && <> · <span className="text-warning">{t('pending', { count: s.pending })}</span></>}
            {s.not_found > 0 && <> · {t('notFound', { count: s.not_found })}</>}
            {s.no_address > 0 && <> · {t('noAddress', { count: s.no_address })}</>}
          </>) : <Loader2 size={14} className="animate-spin" />}
        </div>
      </div>
      {config.data?.canEdit && !config.data.geocoding && (s?.pending ?? 0) > 0 && (
        <p className="mb-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs">{t('geocodingOff')}</p>
      )}

      {noKey && !canLoad ? (
        <div className="card p-6 text-center">
          <MapPin className="mx-auto mb-2 text-muted" />
          <p className="font-semibold">{t('noKeyTitle')}</p>
          <p className="mt-1 text-sm text-muted">{t('noKeyText')}</p>
        </div>
      ) : (
        <div className="relative overflow-hidden rounded-2xl border border-border bg-surface-2">
          <div ref={el} className="h-[58dvh] min-h-[360px] w-full lg:h-[calc(100dvh-330px)]" />
          {(!g || points.isFetching) && !failed && (
            <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 rounded-full bg-surface/95 px-3 py-1.5 text-xs shadow"><Loader2 size={14} className="inline animate-spin" /> {t('loading')}</div>
          )}
          {failed && <div className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-muted">{t('loadError')}</div>}

          {/* Map buttons */}
          {g && (
            <div className="absolute right-3 top-14 flex flex-col gap-2">
              <button onClick={locate} title={t('nearMe')} aria-label={t('nearMe')} className="grid h-10 w-10 place-items-center rounded-full bg-surface text-text shadow-md hover:text-primary"><LocateFixed size={19} /></button>
              <button onClick={fitAll} title={t('fitAll')} aria-label={t('fitAll')} className="grid h-10 w-10 place-items-center rounded-full bg-surface text-text shadow-md hover:text-primary"><Crosshair size={19} /></button>
            </div>
          )}

          {/* Card of the selected pin */}
          {selected && (
            <div className="absolute inset-x-2 bottom-2 max-h-[70%] overflow-y-auto rounded-2xl bg-surface p-4 shadow-2xl sm:inset-x-auto sm:left-3 sm:top-3 sm:bottom-auto sm:w-[340px]">
              <button onClick={() => setSelected(null)} aria-label={t('close')} className="absolute right-2 top-2 grid h-8 w-8 place-items-center rounded-full text-muted hover:bg-surface-2"><X size={17} /></button>
              {!it || item.isFetching && it.id !== selected ? <div className="py-6 text-center"><Loader2 className="inline animate-spin text-muted" /></div> : (<>
                <div className="pr-8">
                  <div className="font-semibold leading-tight">{it.name}</div>
                  {it.customer_name && <div className="mt-0.5 flex items-center gap-1 text-sm text-muted"><Building2 size={13} /> {it.customer_name}</div>}
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                  <span className={clsx('rounded-full px-2 py-0.5 font-medium', it.status === 'active' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-surface-2 text-muted')}>{ts(it.status as never)}</span>
                  {it.category && <span className="rounded-full bg-surface-2 px-2 py-0.5">{it.category}</span>}
                  {it.geo_status === 'approx' && <span className="rounded-full bg-warning/15 px-2 py-0.5">{t('approx')}</span>}
                  {it.geo_status === 'manual' && <span className="rounded-full bg-primary-soft px-2 py-0.5 text-primary">{t('manual')}</span>}
                </div>
                <dl className="mt-3 space-y-1.5 text-sm">
                  {address && <Row label={t('address')}>{address}</Row>}
                  {(it.phone || it.customer_phone) && <Row label={t('phone')}><a href={`tel:${it.phone ?? it.customer_phone}`} className="text-primary">{it.phone ?? it.customer_phone}</a></Row>}
                  {it.manager_name && <Row label={t('storeManager')}>{it.manager_name}</Row>}
                  {it.account_manager && <Row label={t('accountManager')}>{it.account_manager}</Row>}
                  <Row label={t('lastContact')}>{it.last_contact ? fmt.relativeTime(new Date(it.last_contact), new Date()) : t('never')}</Row>
                  <Row label={t('openOffers')}>{it.open_offers}</Row>
                </dl>
                {moving ? (
                  <div className="mt-3 rounded-xl border border-primary/40 bg-primary-soft p-3 text-sm">
                    <p>{t('dragHint')}</p>
                    <div className="mt-2 flex gap-2">
                      <button onClick={() => dragTo.current ? save.mutate(dragTo.current) : setMoving(false)} disabled={save.isPending}
                        className="rounded-lg bg-primary px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-60">{t('savePin')}</button>
                      <button onClick={() => { setMoving(false); qc.invalidateQueries({ queryKey: ['map-points'] }); }} className="rounded-lg px-3 py-1.5 text-sm">{t('cancel')}</button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    {it.lat != null && <a href={navUrl(it.lat, it.lng!)} target="_blank" rel="noopener noreferrer"
                      className="flex items-center justify-center gap-1.5 rounded-xl bg-primary px-3 py-2 text-sm font-semibold text-white"><Navigation size={15} /> {t('navigate')}</a>}
                    <Link href={href} className="flex items-center justify-center gap-1.5 rounded-xl border border-border px-3 py-2 text-sm font-medium hover:border-primary"><ExternalLink size={15} /> {t('open')}</Link>
                    {(it.phone || it.customer_phone) && <a href={`tel:${it.phone ?? it.customer_phone}`} className="flex items-center justify-center gap-1.5 rounded-xl border border-border px-3 py-2 text-sm font-medium hover:border-primary"><Phone size={15} /> {t('call')}</a>}
                    {config.data?.canEdit && <button onClick={() => setMoving(true)} className="flex items-center justify-center gap-1.5 rounded-xl border border-border px-3 py-2 text-sm font-medium hover:border-primary"><Move size={15} /> {t('movePin')}</button>}
                    {config.data?.canEdit && it.geo_status === 'manual' && config.data.geocoding && (
                      <button onClick={() => save.mutate({ reset: true })} className="col-span-2 flex items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-xs text-muted hover:text-text"><RotateCcw size={13} /> {t('resetPin')}</button>
                    )}
                  </div>
                )}
              </>)}
            </div>
          )}
        </div>
      )}

      {/* Nearest in view */}
      {nearby.length > 0 && (
        <div className="mt-3">
          <h3 className="mb-1.5 text-sm font-semibold text-muted">{mePos ? t('nearestToMe') : t('nearestToCentre')}</h3>
          <div className="grid gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
            {nearby.map((p) => (
              <button key={p.id} onClick={() => focus(p)}
                className={clsx('card flex items-center gap-2.5 p-2.5 text-left transition hover:border-primary/40', selected === p.id && 'border-primary')}>
                <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: p.status === 'inactive' ? COLOR_HEX.gray : colorOf(p.color_rules) }} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{p.name}</span>
                  <span className="block truncate text-xs text-muted">{[p.customer_name, p.city].filter(Boolean).join(' · ')}</span>
                </span>
                <span className="shrink-0 text-xs text-muted">{p.d < 1 ? `${Math.round(p.d * 1000)} m` : `${p.d.toFixed(1)} km`}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {points.data && points.data.clusters.length > 0 && <p className="mt-3 text-center text-xs text-muted">{t('zoomIn')}</p>}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="flex gap-2"><dt className="w-28 shrink-0 text-muted">{label}</dt><dd className="min-w-0 flex-1 break-words">{children}</dd></div>;
}
