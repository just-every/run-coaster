import { PortabilityError } from '@runeditrun/rer/modules/portability';

const check = ok => { if (!ok) throw new PortabilityError('coaster_pantry_posting', 409); };
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const exactKeys = (value, keys) => value && typeof value === 'object' && Object.keys(value).sort().join(',') === keys;
const positive = value => typeof value === 'string' && /^\d{1,10}\.\d\d$/.test(value) && Number(value) > 0;
const cents = value => Number(value.replace('.', ''));

function checkJournal(row, charge, item) {
  let journal;
  try { journal = JSON.parse(row.journal_body); }
  catch { check(false); }
  const memo = row.legacy_key ? 'Coaster card purchase ' + row.charge_id
    : 'Coaster card purchase coaster-card:' + [row.charge_id, row.claim_id, row.revision].join(':');
  check(exactKeys(journal, 'date,lines,memo,post') && journal.post === true && journal.memo === memo &&
    journal.date === (item?.spent_on ?? charge.transaction_on ?? charge.posted_on) && Array.isArray(journal.lines));
  const debits = [], credits = [], accounts = new Set();
  for (const line of journal.lines) {
    check(line && typeof line.accountId === 'string' && line.accountId.length > 0 && line.accountId.length <= 200 && !accounts.has(line.accountId));
    accounts.add(line.accountId);
    if (exactKeys(line, 'accountId,debit') && positive(line.debit)) debits.push(cents(line.debit));
    else if (exactKeys(line, 'accountId,credit') && positive(line.credit)) credits.push(cents(line.credit));
    else check(false);
  }
  check(debits.length > 0 && credits.length === 1 && credits[0] === (item?.amount_minor ?? charge.amount_minor) &&
    debits.reduce((sum, value) => sum + value, 0) === credits[0]);
}

/** Replay bodies are outbound financial instructions. Check them against the archived native purchase before publishing. */
export async function validatePantryArchive(read, manifest, { claims, receipts, revisions, cards, charges, events }) {
  if (!manifest.tables.some(table => table.name === 'c_pantry_postings')) return;
  const [connections, mappings, jobs] = await Promise.all(['c_pantry_connection', 'c_pantry_mappings', 'c_pantry_postings'].map(read));
  check(!manifest.tables.some(table => table.name === 'c_pantry_credentials'));
  check(connections.length <= 1 && (connections.length || (!mappings.length && !jobs.length)));
  const [connection] = connections;
  if (!connection) return;
  let url;
  try { url = new URL(connection.origin); }
  catch { check(false); }
  check(connection.id === 1 && url.origin === connection.origin && ['https:', 'http:'].includes(url.protocol) &&
    /^[A-Z]{3}$/.test(connection.currency) && (connection.credential_hash == null || hash(connection.credential_hash)));
  const cardIds = new Set(cards.map(card => card.id));
  for (const mapping of mappings) {
    check(mapping.kind === 'card' ? cardIds.has(mapping.source) : mapping.kind === 'expense' && mapping.source.length > 0);
    check(mapping.account_id.length > 0 && mapping.account_id.length <= 200);
  }
  const chargeById = new Map(charges.map(charge => [charge.id, charge]));
  const receiptById = new Map(receipts.map(receipt => [receipt.id, receipt]));
  const claimIds = new Set(claims.map(claim => claim.id));
  const revisionById = new Map(revisions.map(revision => [JSON.stringify([revision.claim_id, revision.revision]), revision]));
  const expired = new Set(events.filter(event => event.action === 'claim-expired').map(event => event.claim_id));
  for (const job of jobs) {
    const charge = chargeById.get(job.charge_id);
    const revision = revisionById.get(JSON.stringify([job.claim_id, job.revision]));
    const retained = claimIds.has(job.claim_id);
    // Retention may have removed the claim and original. The permanent charge and expiry line remain.
    check(charge && job.origin === connection.origin && (retained ? revision : expired.has(job.claim_id)));
    if (!job.journal_body) continue;
    const item = revision && JSON.parse(revision.snapshot).items.find(item => item.card_charge_id === charge.id);
    const receipt = receiptById.get(job.receipt_id);
    check(hash(job.credential_hash) && (!retained || (item && (item.card_liability ?? 'company') === 'company' &&
      receipt?.claim_id === job.claim_id && (!item.receipt_id || item.receipt_id === receipt.id))));
    checkJournal(job, charge, item);
  }
}
