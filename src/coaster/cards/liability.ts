import { all, authority, commit, need, type Sql } from '../session';
import { claimState, claimTotal, loadClaim } from '../claims';
import { event } from '../events';
import { requireThat, type Actor, type Data } from '../types';

/** The cardholder classifies their own unsubmitted charge; source liability and money facts never change. */
export async function classifyCharge(db: D1Database, actor: Actor, id: string, b: Data) {
  requireThat(actor.kind === 'person' && !actor.delegate && !actor.publicCredential, 'Use your own native sign-in to classify a card charge', 403);
  need(actor, 'employee');
  const claim = await loadClaim(db, id);
  requireThat(claim.employee_email === actor.email, 'Only the cardholder classifies their charge', 403);
  requireThat(['draft', 'returned'].includes(claim.status) && b.version === claim.version, 'This claim changed or is frozen; reload', 409);
  requireThat(typeof b.personal === 'boolean', 'Say whether this charge is personal');
  requireThat(typeof b.item === 'string', 'Choose a card charge');
  const item = await db.prepare(`SELECT i.id,i.card_charge_id,i.card_personal,ch.liability,ch.amount_minor,ch.currency
    FROM c_items i JOIN c_card_charges ch ON ch.id=i.card_charge_id
    WHERE i.id=? AND i.claim_id=? AND ch.employee_email=?`).bind(b.item, id, actor.email)
    .first<{id:string;card_charge_id:string;card_personal:number;liability:'company'|'individual';amount_minor:number;currency:string}>();
  requireThat(item, 'A card charge on your claim is required', 409);
  const state = [claimState(id, claim.version, ['draft','returned'])], writes: D1PreparedStatement[] = [];
  if (item.liability === 'company' && b.personal !== !!item.card_personal) {
    if (b.personal) {
      writes.push(db.prepare('INSERT INTO c_card_personal_charges(charge_id) VALUES(?)').bind(item.card_charge_id));
    } else {
      const unreserved = { sql: 'NOT EXISTS(SELECT 1 FROM c_card_repayments WHERE charge_id=?)', params: [item.card_charge_id] };
      requireThat(await db.prepare(`SELECT 1 WHERE ${unreserved.sql}`).bind(...unreserved.params).first(),
        'This charge already has a repayment scheduled or recorded', 409);
      state.push(unreserved);
      writes.push(db.prepare('DELETE FROM c_card_personal_charges WHERE charge_id=?').bind(item.card_charge_id));
    }
  }
  await commit(db, all(authority(actor, 'employee'), ...state), [
    ...writes,
    db.prepare('UPDATE c_items SET card_personal=? WHERE id=?').bind(b.personal ? 1 : 0, item.id),
    claimTotal(db, id),
    event(db, actor, 'card-charge-classified', {claim:id}, {charge:item.card_charge_id,item:item.id,liability:item.liability,beforePersonal:!!item.card_personal,personal:b.personal,amountMinor:item.amount_minor,currency:item.currency}),
  ]);
  return loadClaim(db, id);
}

export async function personalCardBalances(db: D1Database, actor: Actor) {
  if (actor.kind !== 'person' || !actor.roles.employee || actor.delegate || actor.publicCredential) return [];
  return (await db.prepare(`SELECT ch.currency, SUM(ch.amount_minor - COALESCE(r.settled,0)) AS owedMinor,
      SUM(COALESCE(r.reserved,0)) AS reservedMinor, SUM(COALESCE(r.settled,0)) AS settledMinor
    FROM c_card_charges ch JOIN c_card_personal_charges p ON p.charge_id=ch.id
    LEFT JOIN (
      SELECT charge_id,SUM(CASE WHEN paid_on IS NULL THEN amount_minor ELSE 0 END) AS reserved,
        SUM(CASE WHEN paid_on IS NOT NULL THEN amount_minor ELSE 0 END) AS settled
      FROM c_card_repayments GROUP BY charge_id
    ) r ON r.charge_id=ch.id
    WHERE ch.employee_email=? GROUP BY ch.currency ORDER BY ch.currency`).bind(actor.email)
    .all<{currency:string;owedMinor:number;reservedMinor:number;settledMinor:number}>()).results;
}

type Payout = { id: string; employee_email: string; amountMinor: number };

/** Reserve the oldest matching debt first, up to the amount payable after other offsets. */
export async function planCardRepayments(db: D1Database, claims: Payout[], currency: string, replacing: string | null = null) {
  const sql = `SELECT ch.id, ch.employee_email, ch.amount_minor - COALESCE(SUM(r.amount_minor),0) AS available
    FROM c_card_charges ch JOIN c_card_personal_charges p ON p.charge_id=ch.id
    LEFT JOIN c_card_repayments r ON r.charge_id=ch.id AND r.batch_id IS NOT ?
    WHERE ch.employee_email IN (SELECT value FROM json_each(?)) AND ch.currency=?
    GROUP BY ch.id HAVING available>0 ORDER BY ch.posted_on,ch.id`;
  const params = [replacing, JSON.stringify([...new Set(claims.map(c => c.employee_email))]), currency];
  const debts = (await db.prepare(sql).bind(...params).all<{id:string;employee_email:string;available:number}>()).results;
  const state: Sql = {
    sql: `(SELECT json_group_array(json_array(id,employee_email,available)) FROM (${sql}))=?`,
    params: [...params, JSON.stringify(debts.map(d => [d.id, d.employee_email, d.available]))],
  };
  const totals = new Map<string, number>();
  const deductions: {charge:string;claim:string;amount:number}[] = [];
  for (const claim of claims) {
    let room = claim.amountMinor;
    for (const debt of debts) {
      if (!room) break;
      if (debt.employee_email !== claim.employee_email || !debt.available) continue;
      const amount = Math.min(debt.available, room);
      deductions.push({ charge: debt.id, claim: claim.id, amount });
      debt.available -= amount;
      room -= amount;
    }
    totals.set(claim.id, claim.amountMinor - room);
  }
  return { state, totals, deductions };
}

export function reserveCardRepayments(db: D1Database, batch: string, plan: Awaited<ReturnType<typeof planCardRepayments>>) {
  return db.prepare(`INSERT INTO c_card_repayments(charge_id,batch_id,claim_id,amount_minor)
    SELECT json_extract(value,'$.charge'),?,json_extract(value,'$.claim'),json_extract(value,'$.amount') FROM json_each(?)`)
    .bind(batch, JSON.stringify(plan.deductions));
}

/** Removing a claim releases its reservation and gives any remaining claims the same reviewable deduction rules. */
export async function replanCardRepayments(db: D1Database, batch: {id:string;currency:string}, removing: string) {
  const { id, currency } = batch;
  const claims = (await db.prepare(`SELECT c.id,c.employee_email,bc.amount_minor+COALESCE((
      SELECT SUM(r.amount_minor) FROM c_card_repayments r WHERE r.batch_id=bc.batch_id AND r.claim_id=bc.claim_id),0) AS amountMinor
    FROM c_batch_claims bc JOIN c_claims c ON c.id=bc.claim_id WHERE bc.batch_id=? AND c.id<>? ORDER BY c.number`)
    .bind(id, removing).all<Payout>()).results;
  const plan = await planCardRepayments(db, claims, currency, id);
  const net = claims.map(c => ({ id: c.id, amount: c.amountMinor - (plan.totals.get(c.id) ?? 0) }));
  return { state: plan.state, writes: [
    db.prepare('DELETE FROM c_card_repayments WHERE batch_id=? AND paid_on IS NULL').bind(id),
    reserveCardRepayments(db, id, plan),
    db.prepare(`UPDATE c_batch_claims AS bc SET amount_minor=json_extract(n.value,'$.amount')
      FROM json_each(?) n WHERE bc.batch_id=? AND bc.claim_id=json_extract(n.value,'$.id')`).bind(JSON.stringify(net), id),
  ] };
}

/** Payment settles each charge's reserved amount once, in the same commit as the payment itself. */
export async function settleCardRepayments(db: D1Database, actor: Actor, batch: string, reference: string, paidOn: string) {
  const charges = (await db.prepare(`SELECT r.charge_id AS charge,ch.currency,SUM(r.amount_minor) AS amountMinor
    FROM c_card_repayments r JOIN c_card_charges ch ON ch.id=r.charge_id
    WHERE r.batch_id=? AND r.paid_on IS NULL GROUP BY r.charge_id ORDER BY r.charge_id`).bind(batch)
    .all<{charge:string;currency:string;amountMinor:number}>()).results;
  return [
    db.prepare('UPDATE c_card_repayments SET paid_on=? WHERE batch_id=? AND paid_on IS NULL').bind(paidOn, batch),
    ...charges.map(c => event(db, actor, 'card-repayment-settled', { batch }, { ...c, reference, paidOn })),
  ];
}
