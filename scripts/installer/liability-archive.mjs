import { PortabilityError } from '@runeditrun/rer/modules/portability';

/** Validate liability against source provenance and approved money before any destination writes. */
export async function validateLiabilityArchive(read) {
  const [feeds,charges,undone,items,revisions,claims,batchClaims,keys,deliveries] = await Promise.all(['c_program_feeds','c_card_charges','c_card_charge_undo_history','c_items','c_revisions','c_claims','c_batch_claims','c_reimbursement_keys','c_program_deliveries'].map(read));
  const check = ok => { if (!ok) throw new PortabilityError('coaster_card_liability',409); };
  const liability = row => row.card_liability ?? 'company';
  const personal = row => row.card_personal ?? 0;
  const eligible = row => !row.card_charge_id || liability(row)==='individual' && personal(row)===0;
  for (const feed of feeds) check(['company','individual'].includes(feed.liability??'company'));
  for (const charge of [...charges,...undone]) {
    check(['company','individual'].includes(charge.liability??'company'));
    if (charge.program_id) check(feeds.some(f=>f.id===charge.program_id && f.liability===charge.liability) && deliveries.some(d=>d.feed_id===charge.program_id && d.file_id===charge.file_id));
    if (charge.liability==='individual') check(Boolean(charge.program_id));
  }
  const validateItem = item => {
    check([0,1].includes(personal(item)));
    if (!item.card_charge_id) { check(liability(item)==='company' && personal(item)===0); return; }
    const charge=[...charges,...undone].find(c=>c.id===item.card_charge_id);
    check(charge && liability(item)===(charge.liability??'company'));
    check(item.amount_minor===charge.amount_minor && item.merchant===charge.descriptor && item.spent_on===(charge.transaction_on??charge.posted_on));
    if (item.card_transaction_key) check(item.card_transaction_key===charge.transaction_key);
  };
  items.forEach(validateItem);
  for (const revision of revisions) {
    const snapshot=JSON.parse(revision.snapshot);
    snapshot.items.forEach(validateItem);
    check(snapshot.total_minor===snapshot.items.reduce((n,i)=>n+(eligible(i)?i.amount_minor:0),0) && revision.total_minor===snapshot.total_minor);
    const claim=claims.find(c=>c.id===revision.claim_id);
    if (claim?.revision===revision.revision && ['submitted','approved','batched','reimbursed'].includes(claim.status)) {
      for (const item of items.filter(i=>i.claim_id===claim.id && i.card_charge_id)) {
        const frozen=snapshot.items.find(i=>i.id===item.id);
        check(frozen && liability(frozen)===liability(item) && personal(frozen)===personal(item));
      }
    }
  }
  for (const key of keys) {
    const bc=batchClaims.find(b=>b.batch_id===key.batch_id && b.claim_id===key.claim_id);
    const revision=bc&&revisions.find(r=>r.claim_id===bc.claim_id && r.revision===bc.revision);
    const item=revision&&JSON.parse(revision.snapshot).items.find(i=>i.id===key.item_id);
    check(item && eligible(item));
    if (item.card_charge_id) check(key.key===`card:${item.card_transaction_key}`);
    else check(!key.key.startsWith('card:'));
  }
  const [personalCharges, repayments, batches, events, advances] = await Promise.all(
    ['c_card_personal_charges','c_card_repayments','c_batches','c_events','c_advances'].map(read));
  const activeCharges = new Map(charges.map(c => [c.id, c]));
  const currentItems = new Map(items.filter(i => i.card_charge_id).map(i => [i.card_charge_id, i]));
  const marked = new Map(), settlements = new Map(), expired = new Set();
  for (const e of events.toSorted((a,b) => a.seq-b.seq)) {
    if (e.action === 'claim-expired') expired.add(e.claim_id);
    if (e.action === 'card-charge-classified') {
      const d = JSON.parse(e.detail);
      if (d.liability === 'company') marked.set(d.charge, d.personal);
    }
    if (e.action === 'card-repayment-settled') {
      const d = JSON.parse(e.detail), key = JSON.stringify([d.charge, e.batch_id]);
      check(!settlements.has(key));
      settlements.set(key, d);
    }
  }
  const personalIds = new Set(personalCharges.map(p => p.charge_id));
  for (const id of personalIds) check(activeCharges.get(id)?.liability === 'company' && marked.get(id) === true);
  for (const [id, mark] of marked) check(mark === personalIds.has(id));
  for (const [id, item] of currentItems) if (liability(item) === 'company') check(personal(item) === Number(personalIds.has(id)));
  const byCharge = new Map(), byClaim = new Map(), paid = new Map();
  for (const r of repayments) {
    const source = activeCharges.get(r.charge_id);
    const batch = batches.find(b => b.id === r.batch_id), claim = claims.find(c => c.id === r.claim_id);
    const bc = batchClaims.find(bc => bc.batch_id === r.batch_id && bc.claim_id === r.claim_id);
    check(source && personalIds.has(r.charge_id) && Number.isSafeInteger(r.amount_minor) && r.amount_minor > 0);
    if (batch || claim || bc) {
      check(batch && claim && bc && claim.batch_id === batch.id && claim.employee_email === source.employee_email && batch.currency === source.currency);
      check(batch.status === 'reimbursed' ? r.paid_on === batch.paid_on && !!r.paid_on : r.paid_on == null);
      byClaim.set(claim.id, (byClaim.get(claim.id) ?? 0) + r.amount_minor);
    } else check(!!r.paid_on && expired.has(r.claim_id));
    byCharge.set(r.charge_id, (byCharge.get(r.charge_id) ?? 0) + r.amount_minor);
    if (r.paid_on) {
      const key = JSON.stringify([r.charge_id, r.batch_id]), line = settlements.get(key);
      check(line && line.paidOn === r.paid_on && line.currency === source.currency);
      paid.set(key, (paid.get(key) ?? 0) + r.amount_minor);
    }
  }
  for (const [id, amount] of byCharge) check(amount <= activeCharges.get(id).amount_minor);
  for (const [key, line] of settlements) check(paid.get(key) === line.amountMinor);
  for (const [id, amount] of byClaim) {
    const bc = batchClaims.find(bc => bc.claim_id === id);
    const revision = revisions.find(r => r.claim_id === id && r.revision === bc.revision);
    const advance = advances.find(a => a.claim_id === id);
    check(revision && bc.amount_minor >= 0 && bc.amount_minor + amount ===
      revision.total_minor - (advance ? Math.min(revision.total_minor, advance.amount_minor - advance.returned_minor) : 0));
  }
}
