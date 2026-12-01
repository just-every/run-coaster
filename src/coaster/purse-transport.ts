import { createPrivateKey, createSign } from 'node:crypto';
import type { Bindings } from '../auth.server';
import { requireThat } from './types';

const mailbox = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
type Connection = { url: URL; recipient: string; sender: string; key: string };

export function purseConnection(env: Bindings): Connection {
  const { PURSE_INBOX_URL: target, PURSE_INBOX_ADDRESS: recipient, PURSE_SENDER_ADDRESS: sender, PURSE_INBOX_SIGNING_KEY: key } = env;
  const url = typeof target === 'string' ? URL.parse(target) : null;
  const loopback = env.AUTH_LOCAL === 'true' && url?.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  requireThat(url && (url.protocol === 'https:' || loopback) && !url.username && !url.password && !url.hash && !url.search &&
    url.origin !== env.AUTH_ORIGIN && url.pathname !== '/' && recipient && mailbox.test(recipient) &&
    sender && mailbox.test(sender) && key, 'Ask the owner to configure the company Purse invoice inbox', 409);
  return { url, recipient, sender, key };
}

const encoder = new TextEncoder();
/** Use the signed SendGrid Inbound Parse shape. Preserve the original bytes and
 * the entire body, including message identity and boundary, across retries. */
export async function deliverInvoice(connection: Connection, deliveryId: string, receipt: { name: string; media_type: string; sha256: string }, bytes: Uint8Array) {
  const { url, recipient, sender, key } = connection;
  const boundary = 'coaster-' + deliveryId;
  const fields = {
    from: sender, to: recipient, subject: 'Supplier invoice from Coaster',
    headers: `Message-ID: <${deliveryId}@${sender.split('@')[1]}>`,
    text: 'Original supplier invoice forwarded from Coaster.',
    envelope: JSON.stringify({ from: sender, to: [recipient] }),
    attachments: '1',
  };
  const start = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('');
  const filename = encodeURIComponent(receipt.name).replace(/'/g, '%27');
  const file = `--${boundary}\r\nContent-Disposition: form-data; name="attachment1"; filename*=UTF-8''${filename}\r\nContent-Type: ${receipt.media_type}\r\n\r\n`;
  const packet = new Uint8Array(await new Blob([start, file, new Uint8Array(bytes), `\r\n--${boundary}--\r\n`]).arrayBuffer());
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signingKey = createPrivateKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'pkcs8' });
  const signature = createSign('SHA256').update(encoder.encode(timestamp)).update(packet).sign(signingKey, 'base64');
  const response = await fetch(url, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(12_000), body: packet,
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'idempotency-key': deliveryId,
      'x-twilio-email-event-webhook-timestamp': timestamp,
      'x-twilio-email-event-webhook-signature': signature,
    },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let raw = '', size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 4096) { await reader.cancel(); return null; }
      raw += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
  const ack = JSON.parse(raw + decoder.decode());
  if (!ack || !['accepted', 'duplicate'].includes(ack.status) || ack.deliveryId !== deliveryId ||
    ack.sha256 !== receipt.sha256 || typeof ack.id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(ack.id)) return null;
  return { id: ack.id as string, link: new URL('/app?tab=Orders', url).href };
}
