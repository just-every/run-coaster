import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { harness } from './harness.mjs';
import { payrollBatch } from './payroll-kit.mjs';
import { payrollBrowserRuntime } from './payroll-browser-runtime.mjs';

const attach = await payrollBrowserRuntime();
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || process.env.COASTER_CHROMIUM, args: ['--no-sandbox'] });
try {
  for (const currency of ['USD', 'CAD']) {
    const h = await harness();
    try {
      const { batch, claims, finance } = await payrollBatch(h, { currency });
      const context = await browser.newContext({ timezoneId: 'America/Los_Angeles', viewport: { width: 390, height: 844 } });
      try {
        const traffic = await attach(context, { ...h, owner: finance });
        const page = await context.newPage();
        const path = `batches/${batch.id}`;
        await page.goto(h.origin + '/app#/' + path);
        await expect(page.getByRole('button', { name: 'Release payment' })).toBeVisible();
        const estimate = page.getByRole('region', { name: 'Standard ACH estimate' });
        if (currency !== 'USD') {
          await expect(estimate).toHaveCount(0);
          continue;
        }
        const send = estimate.getByLabel('Planned send date');
        const lead = estimate.getByLabel('Bank-day lead time');
        const result = estimate.getByRole('status');
        await send.fill('2026-10-09');
        await expect(lead).toHaveValue('1');
        await expect(result).toHaveText('Estimated settlement · Tue Oct 13, 2026');
        await lead.selectOption('2');
        await expect(result).toContainText('Wed Oct 14, 2026');
        await lead.selectOption('1');
        await send.fill('2026-10-12'); // Monday holiday, so processing starts Tuesday.
        await expect(result).toContainText('Wed Oct 14, 2026');
        await send.fill('2026-07-02'); // The Fed stays open on Friday when July 4 falls on Saturday.
        await expect(result).toContainText('Fri Jul 3, 2026');
        await send.fill('2022-12-30'); // New Year's Day falls on Sunday and is observed Monday.
        await expect(result).toContainText('Tue Jan 3, 2023');
        await send.fill('');
        await expect(result).toHaveText('Enter a valid planned send date to see the estimate.');

        assert.equal(traffic.forwarded.some(request => request.method !== 'GET'), false);
        const after = (await h.get(path, finance)).batch;
        assert.equal(after.status, 'approved');
        assert.equal(after.paid_on, null);
        assert.equal(after.paid_reference, null);
        assert.equal(after.version, batch.version);
        for (const id of claims) assert.equal((await h.get(`claims/${id}`, finance)).claim.status, 'batched');
      } finally { await context.close(); }
    } finally { await h.close(); }
  }
  console.log('PAY-004 browser proof passed: reviewed USD batch estimates standard ACH dates and stays unpaid.');
} finally { await browser.close(); }
