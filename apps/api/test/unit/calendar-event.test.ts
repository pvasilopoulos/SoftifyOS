import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventBody } from '../../src/calendar.ts';

const base = { id: 'a1', subject: 'Visit', body: null, location: null, due_at: new Date('2026-12-15T12:00:00Z'), duration_min: 30, all_day: false, status: 'planned', customer_name: null, type_name: null, tz: 'Europe/Athens' };

test('calendar event: the reminder goes to Outlook and Google', () => {
  const ms = eventBody('microsoft', { ...base, remind_before_min: 30 }) as Record<string, unknown>;
  assert.equal(ms.isReminderOn, true);
  assert.equal(ms.reminderMinutesBeforeStart, 30);
  const g = eventBody('google', { ...base, remind_before_min: 1440 }) as { reminders: unknown };
  assert.deepEqual(g.reminders, { useDefault: false, overrides: [{ method: 'popup', minutes: 1440 }] });
  // "At the time" = 0 minutes
  assert.equal((eventBody('microsoft', { ...base, remind_before_min: 0 }) as Record<string, unknown>).reminderMinutesBeforeStart, 0);
});

test('calendar event: no reminder / completed → reminder off', () => {
  const ms = eventBody('microsoft', { ...base, remind_before_min: null }) as Record<string, unknown>;
  assert.equal(ms.isReminderOn, false);
  assert.ok(!('reminderMinutesBeforeStart' in ms));
  assert.deepEqual((eventBody('google', { ...base, remind_before_min: null }) as { reminders: unknown }).reminders, { useDefault: false, overrides: [] });
  assert.equal((eventBody('microsoft', { ...base, remind_before_min: 15, status: 'done' }) as Record<string, unknown>).isReminderOn, false);
});
