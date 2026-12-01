import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { normalizeInbound } from '../src/modules/mail/src/inbound/index.mjs';
import { verifyWebhook } from '../src/modules/mail/src/events/verify.mjs';
import { agency, harness } from './harness.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** A separate loopback receiver exercising the real signed Inbound Parse wire
 * format and acknowledgment contract. It has its own records and configuration. */
async function inbox(publicKey) {
  const path = '/intake/sendgrid', address = 'ap@purse.example', records = new Map(), requests = [], errors = [];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, path);
      const rawBody = new Uint8Array(Buffer.concat(await Array.fromAsync(request)));
      const headers = new Headers(Object.entries(request.headers));
      assert.equal(await verifyWebhook({ provider: 'sendgrid', rawBody, headers, key: publicKey, now: Date.now() }), true);
      const message = await normalizeInbound({ provider: 'sendgrid', rawBody, contentType: headers.get('content-type') }, {
        maxRawBytes: 3_000_000, maxBodyBytes: 4000, maxAttachments: 1, maxAttachmentBytes: 1_500_000, maxTotalAttachmentBytes: 1_500_000,
      });
      assert.deepEqual(message.to, [address]);
      const deliveryId = headers.get('idempotency-key'), rawHash = sha256(rawBody);
      assert.match(message.messageId, new RegExp(deliveryId));
      const attachment = message.attachments[0];
      requests.push({ deliveryId, rawHash, attachment });
      const last = records.get(deliveryId);
      if (last) assert.equal(rawHash, last.rawHash);
      else records.set(deliveryId, { id: 'ap-' + (records.size + 1), rawHash, attachment });
      // Lose the first response after the inbox commits, so Coaster has to replay an ambiguous delivery.
      if (requests.length === 1) { response.destroy(); return; }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        status: last ? 'duplicate' : 'accepted', id: records.get(deliveryId).id, deliveryId, sha256: sha256(attachment.content),
      }));
    } catch (error) {
      errors.push(error.message);
      response.writeHead(500);
      response.end(String(error));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, url: origin + path, address, records, requests, errors, close: () => new Promise(resolve => server.close(resolve)) };
}

test('SIBLING-001 sends original invoice bytes, retries the same acceptance and removes exactly that expense from reimbursement', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const receiving = await inbox(publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
  let h;
  try {
    h = await harness({
      purseOrigin: receiving.origin,
      bindings: {
        PURSE_INBOX_URL: receiving.url, PURSE_INBOX_ADDRESS: receiving.address, PURSE_SENDER_ADDRESS: 'forwarder@coaster.example',
        PURSE_INBOX_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
      },
    });
    const { c, sam, priya, morgan } = await agency(h);
    let claim = await h.post('claims', { title: 'Invoice entered as an expense' }, sam);
    const root = 'claims/' + claim.id;
    const original = await readFile('tests/fixtures/receipts/reader/synthetic-coaster-2035.pdf');
    const filename = 'Supplier faktúra.pdf';
    const attachment = await h.post(root + '/receipts', { version: claim.version, name: filename, base64: original.toString('base64') }, sam);
    const add = (version, merchant, amount, receipt) => h.post(root + '/items', {
      version, kind: 'receipt', date: '2026-10-19', merchant, amount, receipt, explanation: 'Synthetic acceptance expense', allocations: [{ category: c.office }],
    }, sam);
    claim = await add(attachment.claim.version, 'Supplier invoice', '65.37', attachment.receipt);
    claim = await add(claim.version, 'Stationery', '21.39');
    let detail = await h.get(root, sam);
    const item = detail.items[0], send = root + '/items/' + item.id + '/purse';
    assert.equal(claim.total_minor, 8676);
    await h.post(send, { version: claim.version }, h.owner, 403);
    await h.post(send, { version: claim.version - 1 }, sam, 409);
    await h.post(root + '/items/' + detail.items[1].id + '/purse', { version: claim.version }, sam, 409);
    assert.equal(receiving.requests.length, 0);

    const failed = await h.post(send, { version: claim.version }, sam);
    assert.deepEqual(receiving.errors, []);
    assert.equal(receiving.requests.length, 1);
    assert.equal(failed.status, 'retry');
    assert.equal(failed.claim.total_minor, 8676);
    detail = await h.get(root, sam);
    assert.equal(detail.purseHandoffs[0].status, 'retry');
    assert.ok(detail.events.some(event => event.action === 'purse-delivery-failed'));
    assert.match((await h.post(root + '/submit', { version: detail.claim.version }, sam, 409)).error, /unfinished Purse/);
    await h.post(root + '/items/remove', { version: detail.claim.version, item: item.id }, sam, 409);

    const sent = await h.post(send, { version: detail.claim.version }, sam);
    assert.deepEqual(receiving.errors, []);
    assert.equal(sent.status, 'sent');
    assert.equal(sent.link, receiving.origin + '/app?tab=Orders');
    assert.equal(failed.claim.total_minor - sent.claim.total_minor, 6537);
    assert.equal(receiving.requests.length, 2);
    assert.equal(receiving.records.size, 1);
    const [record] = receiving.records.values();
    assert.equal(record.attachment.filename, filename);
    assert.equal(record.attachment.contentType, 'application/pdf');
    assert.deepEqual(Buffer.from(record.attachment.content), original);
    assert.equal(sha256(record.attachment.content), item.receipt_sha256);

    assert.equal((await h.post(send, { version: detail.claim.version }, sam)).status, 'sent');
    assert.equal(receiving.requests.length, 2);
    detail = await h.get(root, sam);
    assert.deepEqual(detail.items.map(expense => expense.merchant), ['Stationery']);
    assert.equal(detail.purseHandoffs[0].purse_id, record.id);
    assert.equal(detail.receipts[0].sha256, item.receipt_sha256);
    assert.ok(detail.events.some(event => event.action === 'purse-invoice-sent'));

    claim = await h.post(root + '/submit', { version: detail.claim.version }, sam);
    claim = await h.post(root + '/decision', { version: claim.version, revision: claim.revision, decision: 'approved', acknowledge: true }, priya);
    const batch = await h.post('batches', { claims: [claim.id] }, morgan);
    assert.equal(batch.total_minor, 2139);
    detail = await h.get(root, sam);
    assert.deepEqual(detail.revisions[0].snapshot.items.map(expense => expense.merchant), ['Stationery']);

    // A claim can also point to a private inbox original held outside D1.
    const capture = await readFile('tests/fixtures/receipts/bistro.png');
    const form = new FormData();
    form.append('file', new Blob([capture]), 'scanned-invoice.png');
    form.append('source', 'upload');
    const uploadRequest = new Request(h.origin + '/api/coaster/receipt-inbox', {
      method: 'POST', headers: { origin: h.origin, cookie: sam }, body: form,
    });
    const upload = await h.mf.dispatchFetch(uploadRequest.url, {
      method: 'POST', headers: Object.fromEntries(uploadRequest.headers), body: await uploadRequest.arrayBuffer(),
    });
    assert.equal(upload.status, 200);
    const { receipt: inboxOriginal } = await upload.json();
    const draft = await h.post('claims', { title: 'Captured invoice' }, sam);
    const capturedRoot = 'claims/' + draft.id;
    const added = await h.post(capturedRoot + '/items', {
      version: draft.version, kind: 'receipt', date: '2026-10-19', merchant: 'Captured invoice', amount: '81.27', allocations: [{ category: c.office }],
    }, sam);
    const captureItem = (await h.get(capturedRoot, sam)).items[0];
    const attached = await h.post(`receipt-inbox/${inboxOriginal.id}/attach`, {
      expectedSequence: 0, claimId: draft.id, itemId: captureItem.id, version: added.version,
    }, sam);
    const captured = await h.post(capturedRoot + '/items/' + captureItem.id + '/purse', { version: attached.claim.version }, sam);
    assert.equal(captured.status, 'sent');
    assert.equal(captured.claim.total_minor, 0);
    assert.equal(receiving.records.size, 2);
    assert.equal(sha256([...receiving.records.values()][1].attachment.content), sha256(capture));
    const originalDownload = await h.mf.dispatchFetch(h.origin + '/api/coaster/receipt-inbox/' + inboxOriginal.id, { headers: { cookie: sam } });
    assert.equal(originalDownload.status, 200);
    assert.deepEqual(Buffer.from(await originalDownload.arrayBuffer()), capture);
  } finally {
    await h?.close();
    await receiving.close();
  }
});
