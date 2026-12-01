import { receiptMail } from './receipt-email.mjs'

export function confirmation({
  subject = 'Fwd: Your trip is confirmed', reference = 'TP-1842', start = '2026-10-06',
  sender = 'bookings@perk.com', from, extra = '', attachment,
} = {}) {
  const html = `<p>From: Perk &lt;${sender}&gt;</p>
    <h1>Trip confirmed</h1><table>
    <tr><th>Trip ID</th><td>${reference}</td></tr>
    <tr><th>Destination</th><td>Denver, CO</td></tr>
    <tr><th>Trip start date</th><td>${start}</td></tr>
    <tr><th>Trip end date</th><td>2026-10-08</td></tr>
    ${extra}</table>`
  if (!attachment) return receiptMail({ subject, from, html })
  const raw = receiptMail({ subject, from, file: { name: 'hotel.png', bytes: attachment } }).toString()
  return Buffer.from(raw.replace(
    'Content-Type: text/plain\r\n\r\nYour receipt is attached.',
    `Content-Type: text/html; charset=UTF-8\r\n\r\n${html}`,
  ))
}

export function travelStatement(category, last4, lines) {
  return {
    format: 'csv', name: `travel-${last4}.csv`, issuer: 'Synthetic Travel Card', category,
    content: ['Posted,Transaction,Merchant,Amount,Id', ...lines].join('\n'),
    mapping: { dateFormat: 'YYYY-MM-DD', sign: 'purchases-positive', postedDate: 'Posted', transactionDate: 'Transaction',
      description: 'Merchant', amount: 'Amount', transactionId: 'Id', wholeFileLast4: last4 },
  }
}
