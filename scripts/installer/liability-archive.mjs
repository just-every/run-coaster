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
  // Grant history is the source of live authority after restore. Replay in
  // sequence, including grants that have since been revoked.
  const live = new Map(), issued = new Set();
  const events = (await read('c_events')).filter(e => ['card-classification-granted','card-classification-revoked','card-charge-classified'].includes(e.action));
  for (const e of events.sort((a,b) => a.seq - b.seq)) {
    const d = JSON.parse(e.detail);
    if (e.action === 'card-classification-granted') {
      check(typeof d.grant === 'string' && d.grant && !issued.has(d.grant) && d.delegate && d.delegate !== e.actor_email);
      check(feeds.some(f => f.id === d.program && f.liability === 'individual'));
      issued.add(d.grant);
      live.set(d.grant, {holder:e.actor_email, delegate:d.delegate, program:d.program});
    } else if (e.action === 'card-classification-revoked') {
      const g = live.get(d.grant);
      check(g && g.holder === e.actor_email && g.program === d.program && g.delegate === d.delegate);
      live.delete(d.grant);
    } else if (d.actingFor || d.grant) {
      const g = live.get(d.grant), charge = charges.find(c => c.id === d.charge);
      check(g && g.holder === d.actingFor && g.delegate === e.actor_email && g.program === d.program);
      check(charge && charge.program_id === g.program && charge.employee_email === g.holder && charge.item_id === d.item);
    }
  }
  const validateItem = item => {
    check([0,1].includes(personal(item)));
    if (!item.card_charge_id) { check(liability(item)==='company' && personal(item)===0); return; }
    const charge=[...charges,...undone].find(c=>c.id===item.card_charge_id);
    check(charge && liability(item)===(charge.liability??'company') && (personal(item)===0 || liability(item)==='individual'));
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
}
