import assert from 'node:assert/strict';
import test from 'node:test';
import { agency, harness } from './harness.mjs';

test('NOTIFY-001 people save their own expense email preferences through Settings', async () => {
  const h = await harness();
  try {
    const t = await agency(h);
    const preferences = async cookie => (await h.get('state', cookie)).expenseEmails;
    const original = await preferences(t.sam);
    assert.equal(original.timezone, 'Australia/Sydney');
    assert.equal(original.reminders, 'immediate');
    const chosen = { ...original, submissions: 'immediate', decisions: 'digest', reminders: 'off', timezone: 'America/Denver', quietFrom: 19, quietUntil: 8, digestHour: 10 };
    const path = 'settings/expense-emails';
    await h.post(path, { ...chosen, timezone: 'Unknown/Place' }, t.sam, 400);
    await h.post(path, { ...chosen, quietUntil: 24 }, t.sam, 400);
    await h.post(path, { ...chosen, decisions: 'weekly' }, t.sam, 400);
    await h.post(path, { ...chosen, person: 'alex@harbourfinch.example' }, t.sam);
    assert.deepEqual(await preferences(t.sam), { ...chosen, version: 1 });
    assert.deepEqual(await preferences(t.alex), original);
    await h.post(path, original, t.sam, 409);
    await h.post('delegates', { delegate: 'alex@harbourfinch.example', level: 'full' }, t.sam);
    await h.post(path + '?actingFor=sam@harbourfinch.example', { ...chosen, version: 1 }, t.alex, 403);
    assert.equal((await h.get('state?actingFor=sam@harbourfinch.example', t.alex)).expenseEmails, null);
  } finally { await h.close(); }
});
