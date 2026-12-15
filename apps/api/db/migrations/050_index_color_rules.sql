-- Colour rules of the index pages (Customers, Customers & stores, Stores).
-- A rule = filter conditions (same catalogue as the index filters) → a colour band shown as a stripe,
-- a badge and/or a soft tint. Organisation rules (optionally limited to roles) and personal rules;
-- a user can hide organisation rules for themself (memberships.prefs.color_rules_hidden).
CREATE TABLE index_color_rules (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  index_key  text NOT NULL CHECK (index_key IN ('customers', 'tree', 'stores')),
  scope      text NOT NULL CHECK (scope IN ('organization', 'personal')),
  owner_id   uuid REFERENCES users(id) ON DELETE CASCADE,          -- personal rules
  roles      text[] NOT NULL DEFAULT '{}',                          -- organisation rules: empty = everyone
  name       text NOT NULL,
  label      text,                                                  -- badge text (falls back to the name)
  color      text NOT NULL,
  style      text NOT NULL CHECK (style IN ('stripe', 'badge', 'tint')),
  filters    jsonb NOT NULL DEFAULT '{}',
  enabled    boolean NOT NULL DEFAULT true,
  position   int NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'personal') = (owner_id IS NOT NULL))
);
CREATE INDEX index_color_rules_idx ON index_color_rules (tenant_id, index_key, scope, position);

ALTER TABLE index_color_rules ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON index_color_rules USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON index_color_rules TO softify_app;

-- "No contact for N days" filter / rule: latest completed activity per customer
CREATE INDEX IF NOT EXISTS crm_act_customer_done_idx ON crm_activities (tenant_id, customer_id, (coalesce(completed_at, due_at)) DESC) WHERE status = 'done';
