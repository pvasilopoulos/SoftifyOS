-- Map (Customers → Map): coordinates of customers and stores.
-- geo_want = the address as one line (generated). The worker geocodes rows whose geo_addr (the address that was
-- located last) differs from geo_want, through Google Geocoding with a shared cache and a daily limit.
-- A pin moved by hand is kept (geo_status 'manual') until the address changes.
CREATE OR REPLACE FUNCTION geo_address(street text, postal text, city text, region text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN nullif(trim(coalesce(street, '')), '') IS NULL AND nullif(trim(coalesce(city, '')), '') IS NULL THEN NULL
    ELSE concat_ws(', ', nullif(trim(street), ''), nullif(trim(concat_ws(' ', nullif(trim(postal), ''), nullif(trim(city), ''))), ''), nullif(trim(region), ''))
  END
$$;

ALTER TABLE customers
  ADD COLUMN lat        double precision,
  ADD COLUMN lng        double precision,
  ADD COLUMN geo_status text CHECK (geo_status IN ('ok', 'approx', 'none', 'manual')),
  ADD COLUMN geo_addr   text,
  ADD COLUMN geo_want   text GENERATED ALWAYS AS (geo_address(address_street, address_postal, address_city, address_region)) STORED;

ALTER TABLE branches
  ADD COLUMN lat        double precision,
  ADD COLUMN lng        double precision,
  ADD COLUMN geo_status text CHECK (geo_status IN ('ok', 'approx', 'none', 'manual')),
  ADD COLUMN geo_addr   text,
  ADD COLUMN geo_want   text GENERATED ALWAYS AS (geo_address(address, postal_code, city, region)) STORED;

-- Map viewport queries and the worker's queue
CREATE INDEX customers_geo_idx ON customers (tenant_id, lat, lng) WHERE lat IS NOT NULL;
CREATE INDEX branches_geo_idx  ON branches  (tenant_id, lat, lng) WHERE lat IS NOT NULL;
CREATE INDEX customers_geo_due_idx ON customers (id) WHERE geo_want IS NOT NULL AND geo_addr IS DISTINCT FROM geo_want;
CREATE INDEX branches_geo_due_idx  ON branches  (id) WHERE geo_want IS NOT NULL AND geo_addr IS DISTINCT FROM geo_want;

-- Address → coordinates, shared by all organisations (keyed by a hash: no address text is kept here).
-- Also counts the calls of the day (GEOCODE_DAILY_LIMIT).
CREATE TABLE geocode_cache (
  addr_hash  text PRIMARY KEY,
  lat        double precision,
  lng        double precision,
  status     text NOT NULL CHECK (status IN ('ok', 'approx', 'none')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX geocode_cache_day_idx ON geocode_cache (created_at);
