// End-to-end: ERP (Soft1) two-way sync, AI features with cost control, customers at risk, alerts.
// Runs against a temporary database and fakes (see harness.ts): safe to run any time, costs nothing.
//   npm run test:e2e          (needs the local PostgreSQL running: npm run dev:db)
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, OPS_EMAIL, OWNER_EMAIL, PASSWORD, sleep, startEnv, waitFor, type Env } from './harness.ts';

let E: Env;
const c = () => new Client(E.api);
let me: Client;

before(async () => {
  E = await startEnv();
  me = c();
  await me.ok('POST', '/auth/login', { email: OWNER_EMAIL, password: PASSWORD });
});
after(async () => { await E?.stop(); });

/** ERP jobs are queued and run by the worker: wait until nothing is queued or running. */
async function erpIdle(label: string) {
  return waitFor(`ERP idle (${label})`, async () => {
    const s = await me.ok('GET', '/settings/erp');
    return !s.queued.length && !s.meta.running ? s : null;
  }, 60_000, 500);
}
const mockState = async () => (await fetch(`${E.mock}/__state`)).json() as Promise<{ actions: Record<string, string>[] }>;
const activities = async () => (await me.ok('GET', `/crm/activities?scope=all&status=any&customer_id=${E.customerId}&limit=50`)).items as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
/** Activity rows written as if they came from the ERP (not sent back to it). */
async function insertActivities(rows: { subject: string; status: string; days: number; completed?: boolean }[]) {
  await E.sql.begin(async (tx) => {
    await tx`SELECT set_config('app.erp_sync', '1', true)`;
    for (const r of rows) {
      const at = new Date(Date.now() + r.days * 864e5);
      await tx`INSERT INTO crm_activities (tenant_id, type, subject, status, due_at, completed_at, customer_id, owner_id, created_by)
               VALUES (${E.tenantId}, 'call', ${r.subject}, ${r.status}, ${at}, ${r.completed ? at : null}, ${E.customerId}, ${E.ownerId}, ${E.ownerId})`;
    }
  });
}
const emailed = (to: string, subject: RegExp) => new RegExp(`\\[email not configured\\] to=${to.replace('.', '\\.')} subject="${subject.source}`).test(E.worker.out);

// ====================================================================== ERP
describe('ERP: Soft1 two-way sync', () => {
  test('connection: right and wrong credentials', async () => {
    await me.ok('PUT', '/settings/erp/connection', { url: E.mock, username: 'demo', password: 'demo', app_id: '1001' });
    const good = await me.ok('POST', '/settings/erp/test', {});
    assert.ok(good.ok, `test failed: ${good.error}`);
    assert.match(good.company, /Δοκιμαστική/);
    const bad = await me.ok('POST', '/settings/erp/test', { password: 'wrong' });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /λάθος/i);
  });

  test('settings, field discovery and dry run', async () => {
    const fields = await me.ok('GET', '/settings/erp/fields');
    assert.ok(fields.fields.some((f: { name: string }) => f.name === 'ACTSTATES'));
    await me.ok('POST', '/settings/erp/values/preset');
    const s0 = await me.ok('GET', '/settings/erp');
    const settings = {
      ...s0.meta, enabled: true, direction: 'both', conflict: 'newest', interval_min: 60, window_days: 365,
      fields: { ...s0.defaults.fields }, series_map: { 7001: 'meeting', 7002: 'call' }, default_series: '7002', default_type: 'meeting',
      users_map: { P01: E.ownerId, P02: E.otherId }, priority_map: { 1: 1, 2: 2, 3: 3 },
      lists: { ...s0.meta.lists, characterization: { object: 'ACTCHAR', code: 'CODE', name: 'NAME', active: 'ISACTIVE' } },
    };
    for (const k of ['last_pull_at', 'last_push_at', 'last_reconcile_at', 'last_ok_at', 'last_error', 'connected', 'provider', 'running', 'seen']) delete settings[k];
    await me.ok('PUT', '/settings/erp/settings', settings);
    const sample = await me.ok('GET', '/settings/erp/sample');
    assert.equal(sample.mapped.customer_id, E.customerId, 'Soft1 customer 1001 is matched by external id');
    const pv = await me.ok('POST', '/settings/erp/preview');
    assert.equal(pv.preview.length, 3);
    assert.equal(pv.preview.filter((p: { action: string }) => p.action !== 'skip').length, 2, 'the record of an unknown customer is skipped');
  });

  test('full import maps series, characterisation, status, people and priority', async () => {
    await me.ok('POST', '/settings/erp/sync', { what: 'full' });
    const st = await erpIdle('full');
    const acts = (await activities()).filter((a) => a.external_id);
    assert.equal(acts.length, 2);
    const off = acts.find((a) => a.erp_code?.startsWith('OFF'))!;
    const syn = acts.find((a) => a.erp_code === 'ΣΥΝ0002925')!;
    assert.equal(off.characterization, '122'); assert.equal(off.status, 'done'); assert.equal(off.type, 'meeting');
    assert.equal(off.requested_by, E.ownerId); assert.equal(off.branch_id, E.branchId);
    assert.ok(new Date(off.ends_at) > new Date(off.due_at), 'start and end');
    assert.equal(syn.erp_status, '1'); assert.equal(syn.status, 'planned'); assert.equal(syn.owner_id, E.otherId); assert.equal(syn.priority, 1);
    assert.ok(st.log.some((l: { message: string }) => /δεν βρέθηκε/.test(l.message)), 'missing customer is logged');
    assert.equal(st.values.find((v: { kind: string; code: string }) => v.kind === 'characterization' && v.code === '123')?.active, false);
  });

  test('a local change is pushed; a new activity is created in Soft1; a deletion follows', async () => {
    const syn = (await activities()).find((a) => a.erp_code === 'ΣΥΝ0002925')!;
    const detail = await me.ok('GET', `/crm/activities/${syn.id}`);
    await me.ok('PUT', `/crm/activities/${syn.id}`, { ...detail, subject: 'Αλλαγή από SoftifyOS', erp_status: '3', recurrence: null });
    const pending = await me.ok('GET', `/crm/activities/${syn.id}`);
    assert.equal(pending.status, 'done', 'ERP status 3 → done');
    assert.equal(pending.erp_state, 'pending');
    await waitFor('pushed to Soft1', async () => {
      const remote = (await mockState()).actions.find((a) => a.SOACTION === syn.external_id);
      return remote?.COMMENTS === 'Αλλαγή από SoftifyOS' && remote.ACTSTATUS === '3';
    });
    await waitFor('marked synced', async () => (await me.ok('GET', `/crm/activities/${syn.id}`)).erp_state === 'synced');

    const created = await me.ok('POST', '/crm/activities', { type: 'call', subject: 'Νέα κλήση από SoftifyOS', customer_id: E.customerId, characterization: '121', requested_by: E.ownerId, due_at: new Date(Date.now() + 864e5).toISOString() });
    const made = await waitFor('created in Soft1', async () => { const a = await me.ok('GET', `/crm/activities/${created.id}`); return a.external_id ? a : null; });
    assert.match(made.erp_code ?? '', /^ΣΥΝ/);
    const remote = (await mockState()).actions.find((a) => a.SOACTION === made.external_id)!;
    assert.ok(String(remote.SERIES).startsWith('7002') && String(remote.ACTSTATES).startsWith('121') && String(remote.ORDEREDBY).startsWith('P01'));

    await me.ok('DELETE', `/crm/activities/${created.id}?series=one`);
    await waitFor('deleted in Soft1', async () => !(await mockState()).actions.some((a) => a.SOACTION === made.external_id));
  });

  test('a change in Soft1 is pulled', async () => {
    const off = (await activities()).find((a) => a.erp_code?.startsWith('OFF'))!;
    await fetch(`${E.mock}/__touch/${off.external_id}`, { method: 'POST', body: JSON.stringify({ REMARKS: 'Αλλαγή από το Soft1', ACTSTATES: '121|Προς εκτέλεση' }) });
    await me.ok('POST', '/settings/erp/sync', { what: 'pull' });
    await erpIdle('pull');
    const a = await me.ok('GET', `/crm/activities/${off.id}`);
    assert.equal(a.body, 'Αλλαγή από το Soft1');
    assert.equal(a.status, 'planned', 'characterisation 121 → planned');
  });

  test('ERP failing for over an hour e-mails the admins once, and again when fixed', async () => {
    const { checkErp } = await import('../../src/alerts.ts');
    E.stopMock();
    await me.ok('POST', '/settings/erp/sync', { what: 'pull' });
    const s = await erpIdle('failing pull');
    assert.ok(s.meta.last_error, 'the failed run is recorded');
    await E.sql`UPDATE tenants SET erp_meta = erp_meta || '{"last_ok_at": "2020-01-01T00:00:00Z"}'::jsonb WHERE id = ${E.tenantId}`;
    assert.equal(await checkErp(), 1);
    assert.equal(await checkErp(), 0, 'no second e-mail while it stays broken');
    const [st] = await E.sql`SELECT bad FROM alert_state WHERE key = ${`erp:${E.tenantId}`}`;
    assert.equal(st.bad, true);
    await waitFor('alert e-mail to the owner', async () => emailed(OWNER_EMAIL, /Ο συγχρονισμός με το ERP έχει σταματήσει/));
    assert.ok(emailed(OPS_EMAIL, /Ο συγχρονισμός με το ERP έχει σταματήσει/), 'and to the operator');
    const [n] = await E.sql`SELECT count(*)::int AS n FROM notifications WHERE tenant_id = ${E.tenantId} AND user_id = ${E.ownerId} AND title LIKE '%ERP%'`;
    await waitFor('in-app notification', async () => (await E.sql`SELECT 1 FROM notifications WHERE user_id = ${E.ownerId} AND title LIKE '%ERP%'`).length > 0);
    assert.ok(n.n <= 1);

    await E.restartMock();
    await me.ok('POST', '/settings/erp/sync', { what: 'pull' });
    const ok = await erpIdle('pull after fix');
    assert.equal(ok.meta.last_error ?? null, null);
    assert.equal(await checkErp(), 1);
    await waitFor('recovery e-mail', async () => emailed(OWNER_EMAIL, /Ο συγχρονισμός με το ERP λειτουργεί ξανά/));
  });
});

// ====================================================================== AI
describe('AI: next best action, summary, metering and limits', () => {
  const calls = () => E.ai.calls.length;
  test('AI is switched on for the organisation', async () => {
    await me.ok('PUT', '/settings/ai', {
      enabled: true, consent: true, monthly_budget_usd: 50,
      features: { copilot: true, voice: true, summary: true, actions_summary: true, next_action: true, reports: true, offer_draft: true, import: true },
    });
    const st = await me.ok('GET', '/ai/status');
    assert.equal(st.configured, true);
    assert.equal(st.features.next_action, true);
  });

  test('activities summary goes through the (fake) API and is metered', async () => {
    const before = calls();
    const r = await me.ok('POST', `/ai/customers/${E.customerId}/actions-summary`, { locale: 'el' });
    assert.equal(calls(), before + 1, 'exactly one call, to the fake server');
    assert.match(r.text, /Δοκιμαστική σύνοψη/);
    const u = await me.ok('GET', '/settings/ai/usage');
    const row = u.recent.find((x: { feature: string }) => x.feature === 'actions_summary');
    assert.equal(row.status, 'ok');
    assert.ok(Number(row.cost_usd ?? row.usd) > 0, 'cost recorded from the token counts');
  });

  test('next action: generated once, saved, cleaned, and reused until the data changes', async () => {
    assert.equal((await me.ok('GET', `/ai/customers/${E.customerId}/next-action`)).insight, null);
    const before = calls();
    const r = await me.ok('POST', `/ai/customers/${E.customerId}/next-action`, { locale: 'el' });
    assert.equal(calls(), before + 1);
    assert.ok(E.ai.calls.at(-1)!.structured, 'structured output was requested');
    assert.equal(r.insight.actions.length, 2);
    assert.equal(r.insight.actions[0].type, 'call');
    assert.equal(r.insight.actions[1].type, 'task', 'unknown activity type replaced by a real one');
    assert.equal(r.insight.actions[1].due_in_days, 60, 'clamped');
    assert.equal(r.insight.actions[1].priority, 2, 'invalid priority → normal');

    const cached = await me.ok('GET', `/ai/customers/${E.customerId}/next-action`);
    assert.equal(cached.stale, false);
    assert.equal(cached.insight.situation, E.ai.nextAction.situation);
    assert.equal(calls(), before + 1, 'reading the saved suggestion costs nothing');

    await me.ok('POST', '/crm/activities', { type: 'call', subject: 'Κλήση μετά την πρόταση', customer_id: E.customerId, due_at: new Date(Date.now() + 2 * 864e5).toISOString() });
    assert.equal((await me.ok('GET', `/ai/customers/${E.customerId}/next-action`)).stale, true, 'new activity → out of date');
  });

  test('an API error is recorded, not charged', async () => {
    E.ai.failNext = 400;
    const r = await me.call('POST', `/ai/customers/${E.customerId}/next-action`, { locale: 'el' });
    assert.equal(r.status, 502);
    const u = await me.ok('GET', '/settings/ai/usage');
    assert.ok(u.recent.some((x: { feature: string; status: string }) => x.feature === 'next_action' && x.status === 'error'));
  });

  test('a per-user limit blocks before calling the API', async () => {
    const before = calls();
    await me.ok('PUT', '/settings/ai/limits', { warn_pct: 80, rate_per_min: 20, roles: {}, users: { [E.ownerId]: { monthly: 0.0001, daily: null } }, features: {} });
    const r = await me.call('POST', `/ai/customers/${E.customerId}/next-action`, { locale: 'el' });
    assert.equal((r.body as { error: string }).error, 'user_budget_exceeded');
    assert.equal(r.status, 409);
    assert.equal(calls(), before, 'no call reached the API');
    await me.ok('PUT', '/settings/ai/limits', { warn_pct: 80, rate_per_min: 20, roles: {}, users: {}, features: {} });
  });
});

// ====================================================================== customers at risk + backup alert
describe('Customers at risk', () => {
  test('silence and overdue work put a customer on the list, with reasons', async () => {
    await insertActivities([
      { subject: 'Παλιά επίσκεψη', status: 'done', days: -100, completed: true },
      { subject: 'Ξεχασμένη κλήση', status: 'planned', days: -20 },
    ]);
    // Only this customer's history counts; delete newer ones made by earlier tests
    await E.sql.begin(async (tx) => {
      await tx`SELECT set_config('app.erp_sync', '1', true)`;
      await tx`DELETE FROM crm_activities WHERE customer_id = ${E.customerId} AND subject NOT IN ('Παλιά επίσκεψη', 'Ξεχασμένη κλήση')`;
    });
    await me.ok('POST', '/customers/at-risk/refresh');
    const list = await waitFor('customer listed', async () => {
      const r = await me.ok('GET', '/customers/at-risk');
      return r.items.some((x: { id: string }) => x.id === E.customerId) ? r : null;
    }, 30_000);
    const row = list.items.find((x: { id: string }) => x.id === E.customerId);
    assert.deepEqual(row.reasons.map((x: { code: string }) => x.code), ['no_contact', 'overdue']);
    assert.equal(row.score, 35 + 8);
    assert.equal(row.level, 'medium');
    assert.equal(list.counts.medium, 1);
    const one = await me.ok('GET', `/customers/${E.customerId}/risk`);
    assert.equal(one.risk.score, 43);
    const mine = await me.ok('GET', '/customers/at-risk?mine=1');
    assert.equal(mine.items.length, 1, 'account manager filter');
  });

  test('a sales user cannot trigger a full recompute', async () => {
    const sales = c();
    await sales.ok('POST', '/auth/login', { email: 'sales@e2e.test', password: PASSWORD });
    assert.equal((await sales.call('POST', '/customers/at-risk/refresh')).status, 403);
    assert.equal((await sales.ok('GET', '/customers/at-risk')).items.length, 1, 'but can see the list');
  });
});

describe('Backup alert', () => {
  test('a backup older than 26 hours e-mails the operator once, and again when fixed', async () => {
    const { checkBackup } = await import('../../src/alerts.ts');
    assert.equal(await checkBackup(), null, 'fresh backup: nothing to say');
    writeFileSync(join(E.backupDir, 'last.json'), JSON.stringify({ finished_at: new Date(Date.now() - 3 * 864e5).toISOString(), ok: true }));
    assert.equal(await checkBackup(), 'started');
    assert.equal(await checkBackup(), null);
    await waitFor('backup alert e-mail', async () => emailed(OPS_EMAIL, /\[SoftifyOS [^\]]+\] Το backup δεν έγινε/));
    writeFileSync(join(E.backupDir, 'last.json'), JSON.stringify({ finished_at: new Date().toISOString(), ok: true }));
    assert.equal(await checkBackup(), 'recovered');
    await sleep(100);
  });
});

// ====================================================================== Colour rules of the index pages
describe('Colour rules (Settings → Indexes)', () => {
  const rule = (o: Record<string, unknown>) => ({ index_key: 'customers', scope: 'organization', name: 'R', color: 'orange', style: 'stripe', ...o });
  const rowRules = async (cl: Client, path: string, id: string) => {
    const r = await cl.ok('GET', path);
    return (r.items.find((x: { id: string }) => x.id === id)?.color_rules ?? null) as string[] | null;
  };
  let sales: Client;
  let risky: string;

  before(async () => {
    sales = c();
    await sales.ok('POST', '/auth/login', { email: 'sales@e2e.test', password: PASSWORD });
  });

  test('validation and permissions', async () => {
    assert.equal((await me.call('POST', '/settings/index-colors', rule({ filters: {} }))).status, 400, 'needs a condition');
    assert.equal((await me.call('POST', '/settings/index-colors', rule({ filters: { c_archived: '1' } }))).status, 400, 'archive switch is not a condition');
    assert.equal((await me.call('POST', '/settings/index-colors', rule({ filters: { nope: 'x' } }))).status, 400);
    assert.equal((await me.call('POST', '/settings/index-colors', rule({ color: 'pink', filters: { c_risk: 'medium' } }))).status, 400);
    assert.equal((await sales.call('POST', '/settings/index-colors', rule({ filters: { c_risk: 'medium' } }))).status, 403, 'organisation rules: admins only');
  });

  test('matching rules come with every listed row (personal first, then organisation)', async () => {
    risky = (await me.ok('POST', '/settings/index-colors', rule({ name: 'Κίνδυνος', filters: { c_risk: 'medium' } }))).id;
    const quiet = (await me.ok('POST', '/settings/index-colors', rule({ name: 'Ήσυχος', color: 'red', style: 'tint', filters: { c_risk: 'high' } }))).id;
    const mine = (await sales.ok('POST', '/settings/index-colors', rule({ scope: 'personal', name: 'Χωρίς επαφή', style: 'badge', label: 'Κάλεσε', filters: { c_no_contact: '30' } }))).id;
    assert.deepEqual(await rowRules(me, '/customers?limit=100', E.customerId), [risky]);
    assert.deepEqual(await rowRules(sales, '/customers?limit=100', E.customerId), [mine, risky]);
    const eff = await sales.ok('GET', '/index-colors');
    assert.deepEqual(eff.rules.customers.map((x: { id: string }) => x.id), [mine, risky, quiet]);
    const prev = await me.ok('POST', '/settings/index-colors/preview', { index_key: 'customers', filters: { c_risk: 'medium' } });
    assert.equal(prev.count, 1);
    // Personal rules are private
    assert.equal((await me.ok('GET', '/settings/index-colors')).mine.length, 0);
    assert.equal((await me.call('DELETE', `/settings/index-colors/${mine}`)).status, 403);
  });

  test('roles, hiding for oneself, disabling and order', async () => {
    await me.ok('PUT', `/settings/index-colors/${risky}`, { name: 'Κίνδυνος', color: 'orange', style: 'stripe', roles: ['owner'], filters: { c_risk: 'medium' }, enabled: true });
    assert.ok(!(await rowRules(sales, '/customers?limit=100', E.customerId))!.includes(risky), 'not for the sales role');
    await me.ok('PUT', `/settings/index-colors/${risky}`, { name: 'Κίνδυνος', color: 'orange', style: 'stripe', roles: [], filters: { c_risk: 'medium' }, enabled: true });
    await sales.ok('PUT', '/me/index-colors-hidden', { id: risky, hidden: true });
    assert.ok(!(await rowRules(sales, '/customers?limit=100', E.customerId))!.includes(risky), 'hidden for me');
    assert.deepEqual(await rowRules(me, '/customers?limit=100', E.customerId), [risky], 'others still see it');
    await sales.ok('PUT', '/me/index-colors-hidden', { id: risky, hidden: false });
    assert.ok((await rowRules(sales, '/customers?limit=100', E.customerId))!.includes(risky));
    const s = await me.ok('GET', '/settings/index-colors');
    const ids = s.organization.filter((x: { index_key: string }) => x.index_key === 'customers').map((x: { id: string }) => x.id).reverse();
    await me.ok('PUT', '/settings/index-colors-order', { index_key: 'customers', scope: 'organization', ids });
    assert.deepEqual((await me.ok('GET', '/index-colors')).rules.customers.map((x: { id: string }) => x.id), ids);
  });

  test('stores list and the tree (store rules also colour the stores)', async () => {
    const branch = (await me.ok('GET', '/branches?limit=100')).items[0];
    const st = (await me.ok('POST', '/settings/index-colors', rule({ index_key: 'stores', name: 'Ενεργό', filters: { b_status: branch.status, c_risk: 'medium' } }))).id;
    assert.deepEqual(await rowRules(me, '/branches?limit=100', branch.id), [st]);
    const tr = (await me.ok('POST', '/settings/index-colors', rule({ index_key: 'tree', name: 'Με κατάστημα', filters: { b_status: branch.status } }))).id;
    const tree = await me.ok('GET', '/customers?limit=100&include=branches');
    const row = tree.items.find((x: { id: string }) => x.id === E.customerId);
    assert.deepEqual(row.color_rules, [tr]);
    assert.deepEqual(row.branches.find((b: { id: string }) => b.id === branch.id).color_rules, [tr]);
    // "Any of" lists: in rules and as a repeated filter parameter
    const st2 = await me.ok('GET', `/customers/${E.customerId}`);
    const status = (st2.customer ?? st2).status as string;
    const other = status === 'active' ? 'inactive' : 'active';
    const anyOf = (await me.ok('POST', '/settings/index-colors', rule({ name: 'Λίστα', filters: { c_status: [other, status] } }))).id;
    assert.ok((await rowRules(me, '/customers?limit=100', E.customerId))!.includes(anyOf));
    const none = (await me.ok('POST', '/settings/index-colors', rule({ name: 'Καμία', filters: { c_status: [other, 'prospect'].filter((x) => x !== status) } }))).id;
    assert.ok(!(await rowRules(me, '/customers?limit=100', E.customerId))!.includes(none));
    assert.deepEqual((await me.ok('GET', `/customers?limit=100&f_c_status=${other}&f_c_status=${status}`)).items.map((x: { id: string }) => x.id), [E.customerId]);
    assert.equal((await me.call('POST', '/settings/index-colors', rule({ filters: { c_status: [] } }))).status, 400, 'empty list');
    // The new filters work as plain filters too
    const f = await me.ok('GET', '/customers?limit=100&f_c_risk=any&f_c_no_contact=30');
    assert.deepEqual(f.items.map((x: { id: string }) => x.id), [E.customerId]);
  });
});

// ====================================================================== Search: exact first, greeklish as fallback
describe('Customer search', () => {
  test('"hood" finds HOOD only; greeklish works when nothing matches exactly', async () => {
    const names = ['HOOD ΕΠΕ', 'ΧΟΝΤΡΙΚΟ ΕΜΠΟΡΙΟ ΑΕ', 'ΠΕΡΙΟΔΙΚΑ ΑΘΗΝΩΝ', 'ΚΑΦΕ ΧΟΝΤΟΣ'];
    for (const n of names) await E.sql`INSERT INTO customers (tenant_id, code, kind, name, status) VALUES (${E.tenantId}, ${'S-' + names.indexOf(n)}, 'company', ${n}, 'active')`;
    const find = async (q: string) => ((await me.ok('GET', `/customers?limit=100&q=${encodeURIComponent(q)}`)).items as { name: string }[]).map((x) => x.name).filter((n) => names.includes(n)).sort();
    assert.deepEqual(await find('hood'), ['HOOD ΕΠΕ']);
    assert.deepEqual(await find('HOOD'), ['HOOD ΕΠΕ']);
    assert.deepEqual(await find('xontos'), ['ΚΑΦΕ ΧΟΝΤΟΣ'], 'greeklish');
    assert.deepEqual(await find('periodika'), ['ΠΕΡΙΟΔΙΚΑ ΑΘΗΝΩΝ'], 'greeklish');
    assert.deepEqual(await find('Χοντ'), ['ΚΑΦΕ ΧΟΝΤΟΣ', 'ΧΟΝΤΡΙΚΟ ΕΜΠΟΡΙΟ ΑΕ'].sort(), 'Greek, anywhere');
  });
});

// ====================================================================== Map (Customers → Map)
describe('Map', () => {
  type Fake = { calls: string[]; fetcher: (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> };
  /** Google Geocoding stand-in: "Ανύπαρκτη" → ZERO_RESULTS, a street → ROOFTOP, a city only → APPROXIMATE. */
  const fakeGoogle = (): Fake => {
    const f: Fake = { calls: [], fetcher: async (url) => {
      const address = new URL(url).searchParams.get('address')!;
      f.calls.push(address);
      const body = address.includes('Ανύπαρκτη') ? { status: 'ZERO_RESULTS', results: [] }
        : { status: 'OK', results: [{ geometry: { location: { lat: 37.97 + f.calls.length / 1000, lng: 23.72 }, location_type: /\d/.test(address.split(',')[0]) ? 'ROOFTOP' : 'APPROXIMATE' } }] };
      return { ok: true, status: 200, json: async () => body };
    } };
    return f;
  };
  const addStore = async (name: string, address: string | null, city: string | null) => (await E.sql`
    INSERT INTO branches (tenant_id, customer_id, name, address, postal_code, city, region)
    VALUES (${E.tenantId}, ${E.customerId}, ${name}, ${address}, ${address ? '11111' : null}, ${city}, ${city ? 'Αττικής' : null}) RETURNING id`)[0].id as string;

  test('locating addresses (cache, approximate, not found, daily limit), points, clusters, card, moving a pin', async () => {
    const { geocodeDue } = await import('../../src/geo.ts');
    const cfg = await me.ok('GET', '/map/config');
    assert.equal(cfg.browserKey, null);
    assert.equal(cfg.geocoding, false);
    assert.equal(cfg.canEdit, true);

    const a = await addStore('MapTest Α', 'Ερμού 10', 'Αθήνα');
    const a2 = await addStore('MapTest Α2', 'Ερμού 10', 'Αθήνα');            // same address: one Google call
    const b = await addStore('MapTest Β', null, 'Πειραιάς');                   // city only → approximate
    const x = await addStore('MapTest Χ', 'Ανύπαρκτη 1', 'Πουθενά');           // not found
    const none = await addStore('MapTest Ν', null, null);                      // no address
    const stats = async () => me.ok('GET', '/map/stats?layer=stores&q=MapTest');
    let st = await stats();
    assert.equal(st.total, 5);
    assert.equal(st.pending, 4);
    assert.equal(st.no_address, 1);
    assert.equal(st.bounds, null);

    // Without a key nothing happens; with a daily limit of 1 only one address is looked up
    const g = fakeGoogle();
    assert.deepEqual(await geocodeDue(g.fetcher, ''), { cached: 0, called: 0 });
    const used0 = (await E.sql`SELECT count(*)::int AS n FROM geocode_cache WHERE created_at >= date_trunc('day', now())`)[0].n as number;
    await geocodeDue(g.fetcher, 'fake-key', used0 + 1);
    assert.equal(g.calls.length, 1);
    // Then everything (other rows of the test database may be geocoded too)
    for (let i = 0; i < 20 && (await stats()).pending > 0; i++) await geocodeDue(g.fetcher, 'fake-key', 10_000);
    assert.equal(g.calls.filter((c) => c.startsWith('Ερμού 10')).length, 1, 'same address looked up once');
    const row = async (id: string) => (await E.sql`SELECT lat, lng, geo_status, geo_addr, geo_want FROM branches WHERE id = ${id}`)[0];
    assert.equal((await row(a)).geo_status, 'ok');
    assert.equal((await row(a2)).lat, (await row(a)).lat);
    assert.equal((await row(b)).geo_status, 'approx');
    assert.equal((await row(x)).geo_status, 'none');
    assert.equal((await row(x)).lat, null);
    st = await stats();
    assert.deepEqual([st.located, st.pending, st.not_found, st.no_address], [3, 0, 1, 1]);
    assert.ok(st.bounds);

    // Points of the viewport (search + filters apply), the card
    const box = 'n=38.5&s=37.5&e=24&w=23';
    const pts = (await me.ok('GET', `/map/points?layer=stores&q=MapTest&${box}`)).points as { id: string; customer_name: string }[];
    assert.deepEqual(pts.map((p) => p.id).sort(), [a, a2, b].sort());
    assert.ok(pts.every((p) => p.customer_name));
    assert.equal((await me.ok('GET', `/map/points?layer=stores&q=MapTest&n=41&s=40&e=23&w=22`)).points.length, 0, 'outside the viewport');
    assert.equal((await me.ok('GET', `/map/points?layer=stores&q=MapTest&f_b_status=inactive&${box}`)).points.length, 0, 'filters apply');
    const card = await me.ok('GET', `/map/item/stores/${a}`);
    assert.equal(card.name, 'MapTest Α');
    assert.equal(card.customer_id, E.customerId);
    assert.equal(typeof card.open_offers, 'number');

    // Moving a pin by hand: kept until the address changes
    await me.ok('PUT', `/map/location/stores/${a}`, { lat: 37.9, lng: 23.7 });
    await geocodeDue(g.fetcher, 'fake-key', 10_000);
    assert.equal((await row(a)).geo_status, 'manual');
    assert.equal((await row(a)).lat, 37.9);
    assert.equal((await me.call('PUT', `/map/location/stores/${a}`, { lat: 123, lng: 0 })).status, 400);
    await E.sql`UPDATE branches SET address = 'Ερμού 12' WHERE id = ${a}`;
    assert.equal((await stats()).pending, 1, 'a new address is located again');
    await geocodeDue(g.fetcher, 'fake-key', 10_000);
    assert.equal((await row(a)).geo_status, 'ok');

    // Many points in view → clusters (counts add up)
    await E.sql`INSERT INTO branches (tenant_id, customer_id, name, city, lat, lng, geo_status)
                SELECT ${E.tenantId}, ${E.customerId}, 'MapTest Σ' || i, 'Σωρός', 39 + (i % 30) / 1000.0, 22 + (i / 30) / 1000.0, 'manual'
                FROM generate_series(1, 820) i`;
    const cl = await me.ok('GET', '/map/points?layer=stores&q=MapTest&n=39.1&s=38.9&e=22.1&w=21.9&gx=4&gy=4');
    assert.equal(cl.points.length, 0);
    assert.ok(cl.clusters.length >= 1 && cl.clusters.length <= 16);
    assert.equal(cl.clusters.reduce((n: number, c: { count: number }) => n + c.count, 0), 820);

    await E.sql`DELETE FROM branches WHERE customer_id = ${E.customerId} AND name LIKE 'MapTest%'`;
    void none;
  });
});

// ====================================================================== Settings → Workers
describe('Workers (Settings → Workers)', () => {
  test('processes, tasks (run now, pause), waiting jobs (retry, delete)', async () => {
    const get = () => me.ok('GET', '/system/workers');
    // The worker reports itself and runs its periodic tasks
    const w = await waitFor('worker process + first runs', async () => {
      const x = await get();
      return x.processes.some((p: { kind: string; alive: boolean }) => p.kind === 'worker' && p.alive)
        && x.tasks.find((t: { key: string }) => t.key === 'reminders').runs > 0 ? x : null;
    }, 60_000, 500);
    assert.ok(w.processes.some((p: { kind: string }) => p.kind === 'api'));
    assert.deepEqual(w.tasks.map((t: { key: string }) => t.key).slice(0, 3), ['queue', 'reminders', 'geocode']);
    assert.equal(w.geocode.configured, false);

    // Run now
    const runs0 = w.tasks.find((t: { key: string }) => t.key === 'maintenance').runs as number;
    await me.ok('POST', '/system/workers/tasks/maintenance', { run: true });
    await waitFor('maintenance ran', async () => ((await get()).tasks.find((t: { key: string }) => t.key === 'maintenance').runs > runs0 ? true : null), 30_000, 500);

    // Pause / resume
    await me.ok('POST', '/system/workers/tasks/digest', { enabled: false });
    assert.equal((await get()).tasks.find((t: { key: string }) => t.key === 'digest').enabled, false);
    await me.ok('POST', '/system/workers/tasks/digest', { enabled: true });
    assert.equal((await me.call('POST', '/system/workers/tasks/unknown', { run: true })).status, 400);

    // Waiting jobs: listed without payloads, retried now, deleted
    await E.sql`INSERT INTO jobs (kind, payload, run_at) SELECT 'e2e_probe', '{"secret":"x"}', now() + interval '1 day' FROM generate_series(1, 3)`;
    let q = (await get()).queue.find((k: { kind: string }) => k.kind === 'e2e_probe');
    assert.equal(q.scheduled, 3);
    const jobs = await me.ok('GET', '/system/workers/jobs?kind=e2e_probe');
    assert.equal(jobs.length, 3);
    assert.ok(!('payload' in jobs[0]));
    // (the worker does not know this kind: pause the queue so it does not pick them up meanwhile)
    await me.ok('POST', '/system/workers/tasks/queue', { enabled: false });
    await sleep(6000);
    assert.equal((await me.ok('POST', '/system/workers/jobs/retry', { id: jobs[0].id })).count, 1);
    q = (await get()).queue.find((k: { kind: string }) => k.kind === 'e2e_probe');
    assert.deepEqual([q.ready, q.scheduled], [1, 2]);
    assert.equal((await me.ok('POST', '/system/workers/jobs/delete', { kind: 'e2e_probe' })).count, 3);
    await me.ok('POST', '/system/workers/tasks/queue', { enabled: true });
    assert.equal((await me.call('POST', '/system/workers/jobs/delete', {})).status, 400);
  });
});

// ====================================================================== Calendar
describe('Calendar', () => {
  test('drag & drop: move and resize an activity; the events feed shows it', async () => {
    const at = new Date(Date.now() + 3 * 864e5); at.setUTCHours(8, 0, 0, 0);
    const a = await me.ok('POST', '/crm/activities', { type: 'meeting', subject: 'Calendar move test', customer_id: E.customerId, due_at: at.toISOString(), duration_min: 60 });
    const to = new Date(at.getTime() + 864e5 + 90 * 60000);
    await me.ok('PATCH', `/crm/activities/${a.id}/time`, { due_at: to.toISOString() });
    let ev = (await me.ok('GET', `/events?from=${new Date(to.getTime() - 3600e3).toISOString()}&to=${new Date(to.getTime() + 3600e3).toISOString()}`)).find((x: { id: string }) => x.id === a.id);
    assert.equal(new Date(ev.starts_at).getTime(), to.getTime());
    assert.equal(new Date(ev.ends_at).getTime() - to.getTime(), 60 * 60000, 'duration kept');
    assert.equal(ev.can_edit, true);
    assert.ok(ev.owner_name);
    await me.ok('PATCH', `/crm/activities/${a.id}/time`, { due_at: to.toISOString(), duration_min: 135 });
    ev = (await me.ok('GET', `/events?from=${new Date(to.getTime() - 3600e3).toISOString()}&to=${new Date(to.getTime() + 3600e3).toISOString()}`)).find((x: { id: string }) => x.id === a.id);
    assert.equal(new Date(ev.ends_at).getTime() - to.getTime(), 135 * 60000);
    assert.equal((await me.call('PATCH', `/crm/activities/${a.id}/time`, { due_at: 'x' })).status, 400);
    assert.equal((await me.call('PATCH', '/crm/activities/00000000-0000-0000-0000-000000000000/time', { due_at: to.toISOString() })).status, 404);
  });
});
