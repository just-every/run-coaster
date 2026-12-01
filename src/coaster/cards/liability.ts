import { all, authority, commit } from '../session';
import { claimState, claimTotal, loadClaim } from '../claims';
import { event } from '../events';
import { requireThat, type Actor, type Data } from '../types';
import { classificationActor, permittedGrant } from './classification-grants';

export async function classifyCharge(db: D1Database, actor: Actor, id: string, b: Data) {
  classificationActor(actor);
  const claim = await loadClaim(db, id);
  const own = claim.employee_email === actor.email;
  const item = await db.prepare(`SELECT i.id,i.card_charge_id,i.card_personal,ch.program_id FROM c_items i
    JOIN c_card_charges ch ON ch.id=i.card_charge_id WHERE i.id=? AND i.claim_id=?
    AND ch.liability='individual' AND ch.employee_email=?`).bind(b.item ?? null, id, claim.employee_email)
    .first<{ id: string; card_charge_id: string; card_personal: number; program_id: string }>();
  const args = [claim.employee_email, actor.email, item?.program_id ?? null];
  const grant = !own && item ? await db.prepare(permittedGrant).bind(...args).first<{ id: string }>() : null;
  requireThat(own || grant, 'No classification access for this charge', 403);
  requireThat(item, 'An individual-liability charge on your claim is required', 409);
  const editable = own ? ['draft', 'returned'] : ['draft'];
  requireThat(editable.includes(claim.status) && b.version === claim.version, 'This claim changed or is frozen; reload', 409);
  requireThat(typeof b.personal === 'boolean', 'Say whether this charge is personal');

  const session = authority(actor, 'employee');
  const auth = grant ? all(session, { sql: `EXISTS(${permittedGrant} AND id=?)`, params: [...args, grant.id] }) : session;
  await commit(db, all(auth, claimState(id, claim.version, editable)), [
    db.prepare('UPDATE c_items SET card_personal=? WHERE id=?').bind(b.personal ? 1 : 0, item.id),
    claimTotal(db, id),
    event(db, actor, 'card-charge-classified', { claim: id }, {
      charge: item.card_charge_id, item: item.id, program: item.program_id, liability: 'individual',
      beforePersonal: !!item.card_personal, personal: b.personal,
      ...(grant ? { grant: grant.id, actingFor: claim.employee_email } : {}),
    }),
  ]);
  // The cardholder receives the usual claim. A classification grant shares only the charge.
  return own ? loadClaim(db, id) : { id, version: claim.version + 1 };
}
