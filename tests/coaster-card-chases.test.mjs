import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, receipt } from './harness.mjs';
import { apiPath, cardChaseFixture } from './card-chase-kit.mjs';

test('FOLLOWUP-003 the finance queue forecasts the next eligible chase and drops completed card evidence', async () => {
  const h = await harness({ clock: Date.parse('2032-06-18T12:17:00Z') });
  try {
    const f = await cardChaseFixture(h, { memo: '', required: true, year: 2032 });
    await h.post('policy', { rules: [{ kind: 'required-field', category: f.category, field: 'Project' }] }, f.morgan);
    await h.post('settings/reminders', { days: '12,13,14', quietFrom: '20', quietUntil: '8', escalateAfter: '' }, f.morgan);
    const path = 'reports/card-expense-chases', queue = () => h.get(path, f.morgan);
    const item = (await f.detail()).items[0];
    const expected = {
      charge: item.card_charge_id, claim: null, merchant: 'Client supplies', amountMinor: 1200, currency: 'USD',
      person: 'sam@harbourfinch.example', employeeName: 'sam', postedOn: '2032-06-01',
      missing: { receipt: true, memo: true, fields: ['Client', 'Project'] },
      lastReminderAt: null, nextChase: { kind: 'reminder', at: '2032-06-21T13:17:00.000Z' },
    };
    assert.deepEqual(await queue(), { timezone: 'America/Chicago', rows: [expected] }, 'an overdue step waits for the first tick after the holiday, weekend and quiet hours');
    assert.deepEqual(await h.get(path), await queue());
    await h.get(path, '', 401);
    await h.get(path, f.sam, 403);
    await h.get(path, f.priya, 403);
    const auditor = await h.person('auditor@harbourfinch.example', { auditor: true });
    await h.get(path, auditor, 403);

    assert.equal((await f.tick('2032-06-17')).length, 1);
    const [reminded] = (await queue()).rows;
    assert.deepEqual(reminded, { ...expected, lastReminderAt: '2032-06-17T14:17:00.000Z' });
    assert.deepEqual(await f.tick('2032-06-18'), [], 'Juneteenth is observed on Friday');
    assert.deepEqual(await f.tick('2032-06-19'), [], 'the weekend is skipped');
    assert.deepEqual(await f.tick('2032-06-21', 12), [], '07:17 Central is quiet');
    assert.equal((await f.tick('2032-06-21', 13)).length, 1, 'the next chase goes out at the forecast tick');
    assert.deepEqual((await queue()).rows[0].nextChase, { kind: 'reminder', at: '2032-06-22T13:17:00.000Z' });

    await f.attach();
    assert.deepEqual((await queue()).rows[0].missing, { receipt: false, memo: true, fields: ['Client', 'Project'] });
    await f.edit({ description: 'Reviewed supplies', fields: { Client: 'Synthetic client', Project: 'Synthetic project' } });
    assert.deepEqual((await queue()).rows, [], 'completing the last missing evidence immediately clears the queue');
    assert.deepEqual(await f.tick('2032-06-22', 13), [], 'the next pending step is suppressed');
    assert.equal((await f.reminders()).length, 2);
  } finally { await h.close(); }
});

test('FOLLOWUP-003 the finance queue follows each cardholder’s escalation chain', async () => {
  const h = await harness({ clock: Date.parse('2032-06-02T13:18:00Z') });
  try {
    const f = await cardChaseFixture(h, { year: 2032 });
    const sam = 'sam@harbourfinch.example', alex = 'alex@harbourfinch.example';
    const morgan = 'morgan@harbourfinch.example', priya = 'priya@harbourfinch.example';
    const { id: department } = await h.post('settings/departments', { name: 'Operations', head: priya });
    await h.post('settings/members', { email: sam, name: 'sam', employee: true, approver: priya, department });
    await h.post('settings/escalation-chains', { steps: [{ kind: 'manager' }, { kind: 'finance', email: morgan }] }, f.morgan);
    await h.post('settings/escalation-chains', { department, steps: [{ kind: 'manager' }] }, f.morgan);
    await h.post('settings/escalation-chains', { department, steps: [{ kind: 'finance', email: morgan }] }, f.morgan);
    await h.post('settings/reminders', { days: '1', quietFrom: '20', quietUntil: '8', escalateAfter: '1' }, f.morgan);
    await h.post('statements/cards', { issuer: 'Synthetic Card', last4: '1202', employee: alex });
    const input = {
      format: 'csv', name: 'alex-statement.csv', issuer: 'Synthetic Card', category: f.category,
      content: 'Date,Merchant,Amount,Id\n2032-06-01,Alex supplies,10.00,alex-supplies',
      mapping: { dateFormat: 'YYYY-MM-DD', sign: 'purchases-positive', postedDate: 'Date', description: 'Merchant',
        amount: 'Amount', transactionId: 'Id', wholeFileLast4: '1202' },
    };
    const { fingerprint } = await h.post('statements/preview', input, f.morgan);
    await h.post('statements/commit', { ...input, fingerprint }, f.morgan);

    const forecast = async () => Object.fromEntries((await h.get('reports/card-expense-chases', f.morgan)).rows
      .map(row => [row.person, row.nextChase]));
    const escalationAt = day => ({ kind: 'escalation', at: `2032-06-${day}T13:17:00.000Z` });
    assert.equal((await f.tick('2032-06-02', 13)).length, 2);
    assert.deepEqual(await forecast(), { [sam]: escalationAt('03'), [alex]: escalationAt('03') });
    const before = h.messages.length;
    await f.tick('2032-06-03', 13);
    const deliveries = h.messages.slice(before).filter(message => message.subject === 'Escalated: Complete card expense evidence');
    assert.deepEqual(deliveries.map(message => message.to[0]).sort(), [morgan, priya]);
    assert.ok(deliveries.some(message => message.to[0] === morgan && message.text.includes(sam)));
    assert.deepEqual(await forecast(), { [sam]: null, [alex]: escalationAt('04') });
    await f.tick('2032-06-04', 13);
    assert.deepEqual(await forecast(), { [sam]: null, [alex]: null });
  } finally { await h.close(); }
});

test('Posted card evidence sends three distinct seven-day mail steps from posting, even below the receipt threshold, and closes on native attachment', async () => {
  const h = await harness();
  try {
    const f = await cardChaseFixture(h), initial = await f.detail(), item = initial.items[0];
    assert.equal(item.amount_minor, 1200);
    assert.equal(item.receipt_id, null);
    assert.deepEqual(initial.exceptions.filter(e => e.code === 'missing-receipt'), [], 'ordinary threshold receipt reminder does not apply');
    // Discovery starts a day after posting. A discovery-based clock would miss this first step.
    assert.deepEqual(await f.tick('2026-06-02', 11), [], '06:17 Central is quiet');
    await Promise.all([f.tick('2026-06-02'), f.tick('2026-06-02')]);
    assert.equal((await f.reminders()).length, 1, 'overlapping first ticks reserve one step from posting');
    assert.deepEqual(await f.tick('2026-06-02'), [], 'replayed tick sends no duplicate');
    assert.deepEqual(await f.tick('2026-06-03'), [], 'no step at two business days');
    assert.equal((await f.tick('2026-06-04')).length, 1);
    assert.deepEqual(await f.tick('2026-06-06'), [], 'weekend stays quiet');
    assert.equal((await f.tick('2026-06-08')).length, 1, 'seven calendar days after posting');
    assert.deepEqual((await f.reminders()).map(e => [e.actor_email, e.detail.step, e.detail.businessDays, e.detail.postedOn, e.detail.mail]),
      [['reminder', 1, 1, '2026-06-01', 'accepted'], ['reminder', 2, 3, '2026-06-01', 'accepted'], ['reminder', 3, 5, '2026-06-01', 'accepted']]);
    const deliveries = h.outbound.filter(r => r.url === 'https://api.resend.com/emails' && JSON.parse(r.body).subject === 'Reminder: Complete card expense evidence');
    assert.equal(deliveries.length, 3);
    assert.equal(new Set(deliveries.map(r => r.headers['idempotency-key'])).size, 3);
    for (const d of deliveries) {
      assert.deepEqual(JSON.parse(d.body).to, ['sam@harbourfinch.example']);
      assert.ok(JSON.parse(d.body).text.endsWith(`/app#/claims/${f.id}`));
    }
    const submitted = await h.post(`claims/${f.id}/submit`, { version: (await f.detail()).claim.version }, f.sam);
    const approved = await h.post(`claims/${f.id}/decision`, { version: submitted.version, revision: submitted.revision, decision: 'approved', acknowledge: true }, f.priya);
    const frozen = await f.detail();
    const file = { version: approved.version, item: item.id, ...(await receipt('officeworks')) };
    await h.post(`claims/${f.id}/receipts`, file, f.alex, 403);
    await h.post(`claims/${f.id}/receipts`, { ...file, version: submitted.version }, f.sam, 409);
    const attempts = await Promise.all([h.send(`/api/coaster/claims/${f.id}/receipts`, file, f.sam), h.send(`/api/coaster/claims/${f.id}/receipts`, file, f.sam)]);
    assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409], 'one concurrent upload fills the missing receipt');
    const completed = await f.detail();
    assert.equal(completed.receipts.length, 1);
    const finance = await h.get(`claims/${f.id}`, f.morgan);
    assert.equal(finance.items[0].receipt_id, completed.items[0].receipt_id);
    const download = await h.mf.dispatchFetch(`${h.origin}/api/coaster/receipts/${completed.items[0].receipt_id}`, { headers: { cookie: f.morgan } });
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(file.base64, 'base64'));
    assert.equal(completed.claim.status, 'approved');
    assert.equal(completed.claim.total_minor, 0);
    assert.deepEqual(completed.revisions, frozen.revisions, 'late evidence never rewrites the approved revision');
    assert.deepEqual(completed.decisions, frozen.decisions);
    assert.equal(completed.revisions[0].snapshot.items[0].receipt_id, null);
    assert.equal(completed.items[0].amount_minor, 1200);
    assert.ok(completed.events.some(e => e.action === 'receipt-added' && e.detail.afterSubmission === 1));
    await h.post(`claims/${f.id}/receipts`, { ...file, version: completed.claim.version }, f.sam, 409);
    await h.post(apiPath('settings', 'reminders'), { days: '1,3,5,6', quietFrom: '20', quietUntil: '8', escalateAfter: '' }, f.morgan);
    assert.ok((await f.detail()).items[0].receipt_id);
    for (const day of ['2026-06-09', '2026-06-15']) assert.deepEqual(await f.tick(day), []);
    assert.equal((await f.reminders()).length, 3);
    assert.equal((await f.detail()).items[0].card_charge_id, item.card_charge_id, 'source charge stays linked');
  } finally { await h.close(); }
});

test('A posted card chase remains open for missing memo or configured fields and closes only on native evidence completion', async () => {
  // Field labels are user data, including names also present on Object.prototype.
  for (const [kind, field] of [['memo', 'Client'], ['field', 'Client'], ['policy-field', 'Client'], ['field', 'constructor'], ['policy-field', 'toString']]) {
    const h = await harness();
    try {
      const f = await cardChaseFixture(h, { memo: kind === 'memo' ? '' : 'Client supplies', required: kind === 'field', field });
      if (kind === 'policy-field') await h.post('policy', { rules: [{ kind: 'required-field', category: f.category, field }] }, f.morgan);
      await f.attach();
      if (kind === 'memo') await h.post(apiPath('settings', 'reminders'), { days: '1,3,5', quietFrom: '20', quietUntil: '8', escalateAfter: '1' }, f.morgan);
      // First discovery at seven days must recover all three configured steps, rather than just the latest.
      assert.equal((await f.tick('2026-06-08')).length, 3, `${kind} ${field} still needs evidence despite its receipt`);
      assert.deepEqual((await f.reminders()).map(e => e.detail.step), [1, 2, 3]);
      assert.deepEqual(await f.tick('2026-06-08'), []);
      if (kind === 'memo') {
        const next = async () => (await h.get('reports/card-expense-chases', f.morgan)).rows[0].nextChase;
        assert.equal((await next()).kind, 'escalation', 'the manager chase follows the last reminder');
        await f.tick('2026-06-09'); await f.tick('2026-06-09');
        assert.equal((await next()).kind, 'escalation', 'finance is still scheduled after the manager');
        await f.tick('2026-06-10'); await f.tick('2026-06-10');
        assert.equal(await next(), null, 'all scheduled chase steps are complete');
        const escalations = (await f.detail()).events.filter(e => e.action === 'escalated' && e.detail.item.startsWith('card-evidence:'));
        assert.deepEqual(escalations.map(e => [e.detail.level, e.detail.to, e.detail.businessDays, e.detail.mail]),
          [[1, ['priya@harbourfinch.example'], 6, 'accepted'], [2, ['jordan@harbourfinch.example', 'morgan@harbourfinch.example'], 7, 'accepted']]);
        const mails = h.messages.filter(m => m.subject === 'Escalated: Complete card expense evidence');
        assert.deepEqual(mails.map(m => m.to), [['priya@harbourfinch.example'], ['jordan@harbourfinch.example', 'morgan@harbourfinch.example']]);
      }
      await f.edit(kind === 'memo' ? { description: 'Reviewed client supplies' } : { fields: { [field]: 'Synthetic client' } });
      const i = (await f.detail()).items[0];
      assert.ok(i.receipt_id);
      assert.equal(kind === 'memo' ? i.description : i.fields[field], kind === 'memo' ? 'Reviewed client supplies' : 'Synthetic client');
      // A fourth configured step makes closure observable even after all earlier steps have been sent.
      await h.post(apiPath('settings', 'reminders'), { days: '1,3,5,6', quietFrom: '20', quietUntil: '8', escalateAfter: '' }, f.morgan);
      assert.deepEqual(await f.tick('2026-06-09'), [], `${kind} resolution closes the chase`);
      assert.equal((await f.reminders()).length, 3);
      if (kind === 'memo') {
        await f.tick('2026-06-15');
        assert.equal(h.messages.filter(m => m.subject === 'Escalated: Complete card expense evidence').length, 2, 'completed evidence stops escalation too');
      }
    } finally { await h.close(); }
  }
});
