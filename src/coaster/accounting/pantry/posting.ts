import type { Bindings } from '../../../auth.server';
import { claimState } from '../../claims';
import { ruleEvent } from '../../events';
import { unseal } from '../../public-api/crypto';
import { claimReceiptBytes } from '../../receipts/claim-storage';
import { base64 } from '../../receipts/reading/media';
import { all, commit, sha256Hex, type Sql } from '../../session';
import { decimal, Fault, requireThat, type Data } from '../../types';
import { correctionsFor, effectiveCode } from '../expense-corrections';
import { connection, connectionState, tokenContext, type Connection } from './index';
import { pantryOrigin, pantryRequest, recordId, writeRecord } from './network';

const approved = ['approved', 'batched', 'reimbursed'];
type Candidate = {
  charge: string; card: string; item: string; claim: string; revision: number; claimVersion: number;
  snapshot: string; currentReceipt: string | null; currency: string;
};
type Posting = {
  charge_id: string; claim_id: string; revision: number; receipt_id: string | null; origin: string;
  credential_hash: string | null; journal_body: string | null; journal_id: string | null;
  document_id: string | null; posted_at: string | null; last_error: string | null; version: number;
  legacy_key: number; unapproved_at: string | null; reversal_id: string | null;
};
type Line = { accountId: string; debit: string } | { accountId: string; credit: string };
type Journal = { date: string; memo: string; post: true; lines: Line[] };
type Identity = { charge: string; claim: string; revision: number };
const jobWhere = 'charge_id=? AND claim_id=? AND revision=?';
const jobValues = ({ charge, claim, revision }: Identity) => [charge, claim, revision];
const posting = (db: D1Database, id: Identity) => db.prepare(`SELECT * FROM c_pantry_postings WHERE ${jobWhere}`).bind(...jobValues(id)).first<Posting>();
const postingState = (id: Identity, version: number): Sql => ({
  sql: `COALESCE((SELECT version FROM c_pantry_postings WHERE ${jobWhere}),0)=?`, params: [...jobValues(id), version],
});
const postingKey = (id: Identity, legacy: number) => 'coaster-card:' + (legacy ? id.charge : jobValues(id).join(':'));

async function journalBody(db: D1Database, candidate: Candidate, item: Data) {
  const accounts = (await db.prepare('SELECT kind,source,account_id FROM c_pantry_mappings').all<{ kind: string; source: string; account_id: string }>()).results;
  const mapped = (kind: string, source: string, message: string) => {
    const id = accounts.find(a => a.kind === kind && a.source === source)?.account_id;
    requireThat(id, message, 409);
    return id;
  };
  const liability = mapped('card', candidate.card, 'Map this card to its Pantry liability account.');
  const corrections = await correctionsFor(db, candidate.claim);
  const allocations = item.allocations.map((part: Data, i: number) => ({
    code: effectiveCode(corrections, candidate.revision, candidate.item, i, part.account_code), minor: part.amount_minor,
  })) as { code: string; minor: number }[];
  if (item.sales_tax_minor) allocations.push({ code: item.sales_tax_account, minor: item.sales_tax_minor });
  requireThat(Number.isSafeInteger(item.amount_minor) && item.amount_minor > 0
    && allocations.every(a => Number.isSafeInteger(a.minor) && a.minor >= 0)
    && allocations.reduce((sum, a) => sum + a.minor, 0) === item.amount_minor,
  'The approved card allocations do not balance with the purchase.', 409);
  const debits = new Map<string, number>();
  for (const { code, minor } of allocations.filter(a => a.minor > 0)) {
    const account = mapped('expense', code, code ? `Map Coaster account code ${code} to Pantry.` : 'Choose a Coaster account code for each card allocation.');
    requireThat(account !== liability, 'The card liability account must differ from its expense accounts.', 409);
    debits.set(account, (debits.get(account) ?? 0) + minor);
  }
  const lines: Line[] = [...debits].map(([accountId, minor]) => ({ accountId, debit: decimal(minor) }));
  lines.push({ accountId: liability, credit: decimal(item.amount_minor) });
  const journal: Journal = { date: item.spent_on, memo: 'Coaster card purchase ' + postingKey(candidate, 0), post: true, lines };
  return JSON.stringify(journal);
}

async function originalDocument(env: Bindings, candidate: Candidate, receiptId: string) {
  const receipt = await env.DB.prepare('SELECT * FROM c_receipts WHERE id=? AND claim_id=?').bind(receiptId, candidate.claim).first<Data>();
  requireThat(receipt, 'The approved receipt could not be found.', 409);
  requireThat(receipt.size <= 1_500_000, 'Pantry accepts original attachments up to 1.5 MB. Review this purchase and receipt in Coaster.', 409);
  const bytes = await claimReceiptBytes(env.DB, receipt, env.COASTER_RECEIPTS);
  requireThat(bytes.length === receipt.size && bytes.length > 0
    && await sha256Hex(bytes) === receipt.sha256, 'The original receipt failed its size or integrity check.', 409);
  return { name: receipt.name, mediaType: receipt.media_type, base64: base64(bytes) };
}

async function postPurchase(env: Bindings, linked: Connection, token: string, credentialHash: string, candidate: Candidate, at: string) {
  const db = env.DB, { claim, charge, revision } = candidate;
  const authorized = connectionState(linked.version), claimApproved = claimState(claim, candidate.claimVersion, approved);
  let job = await posting(db, candidate);
  if (job?.posted_at || job?.unapproved_at) return;
  const save = async (writes: D1PreparedStatement[], requireApproval = true) => {
    const version = job?.version ?? 0;
    await commit(db, all(requireApproval ? authorized : { sql: '1', params: [] }, postingState(candidate, version),
      ...(requireApproval ? [claimApproved] : [])), writes);
    const saved = await posting(db, candidate);
    requireThat(saved?.version === version + 1, 'Another run advanced this Pantry posting.', 409);
    job = saved;
  };
  const ready = async () => {
    const gate = all(authorized, claimApproved, postingState(candidate, job!.version));
    requireThat(await db.prepare(`SELECT 1 WHERE ${gate.sql}`).bind(...gate.params).first(), 'The claim or Pantry connection changed.', 409);
  };
  try {
    requireThat(candidate.currency === linked.currency, 'Confirm the matching company currency in the Pantry connection.', 409);
    const item = JSON.parse(candidate.snapshot).items.find((i: Data) => i.id === candidate.item);
    requireThat(item?.card_charge_id === charge && (item.card_liability ?? 'company') === 'company', 'The approved revision does not contain this company-card purchase.', 409);
    if (job?.journal_body) {
      requireThat(job.origin === linked.origin && job.credential_hash === credentialHash, 'Reconnect the original Pantry company and credential to recover this purchase.', 409);
    }
    const receiptId = job?.receipt_id ?? item.receipt_id ?? candidate.currentReceipt;
    requireThat(receiptId, 'Add the original card receipt to the approved purchase.', 409);
    const original = await originalDocument(env, candidate, receiptId);
    const body = job?.journal_body ?? await journalBody(db, candidate, item);
    if (!job?.journal_body) {
      await save([db.prepare(`INSERT INTO c_pantry_postings(charge_id,claim_id,revision,receipt_id,origin,credential_hash,journal_body,attempted_at,version)
        VALUES(?,?,?,?,?,?,?,?,1) ON CONFLICT(charge_id,claim_id,revision) DO UPDATE SET
        receipt_id=excluded.receipt_id,credential_hash=excluded.credential_hash,journal_body=excluded.journal_body,
        last_error=NULL,attempted_at=excluded.attempted_at,version=version+1`)
        .bind(charge, claim, revision, receiptId, linked.origin, credentialHash, body, at)]);
    }
    const key = postingKey(candidate, job!.legacy_key);
    let journal = job!.journal_id;
    if (!journal) {
      await ready();
      journal = await writeRecord(linked.origin, token, 'journals', key + ':journal', body);
      await save([
        db.prepare(`UPDATE c_pantry_postings SET journal_id=?,attempted_at=?,version=version+1 WHERE ${jobWhere}`).bind(journal, at, ...jobValues(candidate)),
        ruleEvent(db, 'Pantry posting', 'pantry-card-journal-posted', { claim }, { channel: 'schedule', charge, journal }),
      ], false);
    }
    await ready();
    const document = await writeRecord(linked.origin, token, 'documents', key + ':receipt',
      JSON.stringify({ ...original, linkedKind: 'journal', linkedId: journal, note: 'Coaster card receipt ' + charge }));
    await save([
      db.prepare(`UPDATE c_pantry_postings SET document_id=?,posted_at=?,attempted_at=?,last_error=NULL,version=version+1 WHERE ${jobWhere}`).bind(document, at, at, ...jobValues(candidate)),
      ruleEvent(db, 'Pantry posting', 'pantry-card-receipt-attached', { claim }, { channel: 'schedule', charge, journal, document }),
    ], false);
  } catch (error) {
    if (!(error instanceof Fault)) throw error;
    // Another run may have advanced this purchase while the request was in flight.
    const current = await posting(db, candidate);
    if (current?.version !== job?.version || current?.posted_at) return;
    try {
      await save([
        db.prepare(`INSERT INTO c_pantry_postings(charge_id,claim_id,revision,origin,last_error,attempted_at,version)
          VALUES(?,?,?,?,?,?,1) ON CONFLICT(charge_id,claim_id,revision) DO UPDATE SET
          last_error=excluded.last_error,attempted_at=excluded.attempted_at,version=version+1`)
          .bind(charge, claim, revision, linked.origin, error.message, at),
        ...(error.message === job?.last_error ? [] : [
          ruleEvent(db, 'Pantry posting', 'pantry-card-posting-waiting', { claim }, { channel: 'schedule', charge, reason: error.message }),
        ]),
      ]);
    } catch (conflict) {
      if (!(conflict instanceof Fault) || conflict.status !== 409) throw conflict;
    }
  }
}

async function recoverJournal(linked: Connection, token: string, body: Journal) {
  const query = new URLSearchParams({ memo: body.memo, limit: '2' });
  const result = await pantryRequest(linked.origin, token, 'journals?' + query) as { entries?: Data[]; nextCursor?: string } | null;
  requireThat(Array.isArray(result?.entries) && result.entries.length === 1 && !result.nextCursor,
    'Pantry has no unique journal for the withdrawn approval. Reconcile this purchase in Pantry before it can post again.', 409);
  const [entry] = result.entries;
  const expected = body.lines.map(line => JSON.stringify([line.accountId, 'debit' in line ? line.debit : null, 'credit' in line ? line.credit : null])).sort();
  const actual = Array.isArray(entry.lines) && entry.lines.map((line: Data) =>
    JSON.stringify([line.account_id, line.debit_cents ? decimal(line.debit_cents) : null, line.credit_cents ? decimal(line.credit_cents) : null])).sort();
  requireThat(entry.status === 'posted' && entry.memo === body.memo && entry.entry_date === body.date
    && JSON.stringify(actual) === JSON.stringify(expected), 'The recovered Pantry journal differs from the reserved purchase. Review it in Pantry.', 409);
  return recordId(entry, 'journals');
}

async function reversePurchase(db: D1Database, linked: Connection, token: string, credentialHash: string, job: Posting, at: string) {
  const id = { charge: job.charge_id, claim: job.claim_id, revision: job.revision };
  const authorized = connectionState(linked.version), current = postingState(id, job.version);
  try {
    requireThat(job.origin === linked.origin && job.credential_hash === credentialHash,
      'Reconnect the original Pantry company and credential to reverse this purchase.', 409);
    const original: Journal = JSON.parse(job.journal_body!);
    const gate = all(authorized, current);
    if (!await db.prepare(`SELECT 1 WHERE ${gate.sql}`).bind(...gate.params).first()) return;
    const journal = job.journal_id ?? await recoverJournal(linked, token, original);
    if (!await db.prepare(`SELECT 1 WHERE ${gate.sql}`).bind(...gate.params).first()) return;
    const reversal: Journal = {
      date: job.unapproved_at!.slice(0, 10), memo: 'Coaster reversal of Pantry journal ' + journal, post: true,
      lines: original.lines.map(line => 'debit' in line
        ? { accountId: line.accountId, credit: line.debit }
        : { accountId: line.accountId, debit: line.credit }),
    };
    const result = await writeRecord(linked.origin, token, 'journals', postingKey(id, job.legacy_key) + ':reversal', JSON.stringify(reversal));
    await commit(db, all({ sql: '1', params: [] }, current), [
      db.prepare(`UPDATE c_pantry_postings SET journal_id=?,reversal_id=?,last_error=NULL,attempted_at=?,version=version+1 WHERE ${jobWhere}`)
        .bind(journal, result, at, ...jobValues(id)),
      ruleEvent(db, 'Pantry posting', 'pantry-card-journal-reversed', { claim: id.claim }, { channel: 'schedule', charge: id.charge, journal, reversal: result }),
    ]);
  } catch (error) {
    if (!(error instanceof Fault)) throw error;
    try {
      await commit(db, all(authorized, current), [
        db.prepare(`UPDATE c_pantry_postings SET last_error=?,attempted_at=?,version=version+1 WHERE ${jobWhere}`)
          .bind(error.message, at, ...jobValues(id)),
        ...(error.message === job.last_error ? [] : [
          ruleEvent(db, 'Pantry posting', 'pantry-card-reversal-waiting', { claim: id.claim }, { channel: 'schedule', charge: id.charge, reason: error.message }),
        ]),
      ]);
    } catch (conflict) {
      if (!(conflict instanceof Fault) || conflict.status !== 409) throw conflict;
    }
  }
}

/** The hourly Worker uses final-approved revisions and records each remote write separately. */
export async function runPantryPosting(env: Bindings, at: Date) {
  const db = env.DB, linked = await connection(db);
  if (!linked?.token_sealed) return;
  let token: string;
  try {
    pantryOrigin(env, linked.origin);
    token = await unseal(env.SESSION_SECRET, tokenContext(linked.origin), linked.token_sealed);
  } catch { return; }
  const credentialHash = await sha256Hex(token);
  if (linked.credential_hash && linked.credential_hash !== credentialHash) return;
  const when = at.toISOString();
  const reversals = (await db.prepare(`SELECT * FROM c_pantry_postings
    WHERE unapproved_at IS NOT NULL AND journal_body IS NOT NULL AND reversal_id IS NULL
    ORDER BY attempted_at,charge_id LIMIT 10`).all<Posting>()).results;
  for (const reversal of reversals) await reversePurchase(db, linked, token, credentialHash, reversal, when);
  const candidates = (await db.prepare(`SELECT ch.id AS charge,ch.card_id AS card,i.id AS item,i.receipt_id AS currentReceipt,
    c.id AS claim,c.version AS claimVersion,c.revision,c.currency,r.snapshot
    FROM c_card_charges ch JOIN c_items i ON i.card_charge_id=ch.id AND i.id=ch.item_id
      JOIN c_claims c ON c.id=i.claim_id JOIN c_revisions r ON r.claim_id=c.id AND r.revision=c.revision
      LEFT JOIN c_pantry_postings p ON p.charge_id=ch.id AND p.claim_id=c.id AND p.revision=c.revision
    WHERE ch.liability='company' AND c.status IN ('approved','batched','reimbursed') AND p.posted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM c_pantry_postings prior WHERE prior.charge_id=ch.id AND prior.journal_body IS NOT NULL
        AND prior.reversal_id IS NULL AND (prior.claim_id<>c.id OR prior.revision<>c.revision))
    ORDER BY p.attempted_at,c.number,i.position LIMIT 10`).all<Candidate>()).results;
  for (const candidate of candidates) await postPurchase(env, linked, token, credentialHash, candidate, when);
}
