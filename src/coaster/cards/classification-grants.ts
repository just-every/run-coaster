import { event } from '../events';
import { all, authority, commit, holds, need, notDeactivated } from '../session';
import { email, requireThat, text, uid, type Actor, type Data } from '../types';

const native = (actor: Actor) => actor.kind === 'person' && !actor.delegate && !actor.publicCredential && !actor.doorCredential;

export function classificationActor(actor: Actor) {
  requireThat(native(actor), 'Use your own native sign-in for card classification', 403);
  need(actor, 'employee');
}

// An assignment can precede the first delivery. A reassignment changes future
// deliveries, while the original holder keeps their individual-liability charges.
const holderPrograms = `SELECT f.id, f.issuer FROM c_program_feeds f WHERE f.liability='individual'
  AND (EXISTS(SELECT 1 FROM c_cards c WHERE c.employee_email=? AND lower(c.issuer)=lower(f.issuer))
    OR EXISTS(SELECT 1 FROM c_card_charges ch WHERE ch.employee_email=? AND ch.program_id=f.id))`;

const activeEmployee = (alias: string) => `${alias}.active=1 AND (${holds('employee', alias)}
  OR EXISTS(SELECT 1 FROM oa_operators o WHERE lower(o.email)=${alias}.email AND o.role='owner' AND o.status='active'))
  AND ${notDeactivated(alias + '.email')}`;

const activeGrants = `SELECT g.* FROM c_live_classification_grants g
  JOIN c_members h ON h.email=g.holder JOIN c_members d ON d.email=g.delegate
  WHERE ${activeEmployee('h')} AND ${activeEmployee('d')}`;

export const permittedGrant = `SELECT id FROM (${activeGrants}) WHERE holder=? AND delegate=? AND program=?`;

export async function grantClassification(db: D1Database, actor: Actor, b: Data) {
  classificationActor(actor);
  const program = text(b.program, 'Card program', 64), delegate = email(b.delegate, 'Colleague');
  requireThat(actor.email !== delegate, 'Choose a colleague');
  const scope = { sql: `EXISTS(SELECT 1 FROM (${holderPrograms}) WHERE id=?)`, params: [actor.email, actor.email, program] };
  const colleague = { sql: `EXISTS(SELECT 1 FROM c_members d WHERE d.email=? AND ${activeEmployee('d')})`, params: [delegate] };
  requireThat(await db.prepare(`SELECT 1 WHERE ${scope.sql}`).bind(...scope.params).first(), 'Choose one of your individual-liability card programs', 403);
  requireThat(await db.prepare(`SELECT 1 WHERE ${colleague.sql}`).bind(delegate).first(), 'Choose an active colleague who can manage expenses');
  const available = { sql: 'NOT EXISTS(SELECT 1 FROM c_live_classification_grants WHERE holder=? AND delegate=? AND program=?)', params: [actor.email, delegate, program] };
  const id = uid();
  await commit(db, all(authority(actor, 'employee'), scope, colleague, available), [
    event(db, actor, 'card-classification-granted', {}, { grant: id, program, delegate }),
  ]);
  return { id };
}

export async function revokeClassification(db: D1Database, actor: Actor, id: string) {
  classificationActor(actor);
  const current = 'SELECT * FROM c_live_classification_grants WHERE id=? AND holder=?';
  const args = [id, actor.email];
  const grant = await db.prepare(current).bind(...args).first<Data>();
  requireThat(grant, 'Card classification grant not found', 404);
  await commit(db, all(authority(actor, 'employee'), { sql: `EXISTS(${current})`, params: args }), [
    event(db, actor, 'card-classification-revoked', {}, { grant: id, program: grant.program, delegate: grant.delegate }),
  ]);
  return { ok: true };
}

export async function classificationWorkspace(db: D1Database, actor: Actor) {
  if (!native(actor) || !actor.roles.employee) return { programs: [], grants: [], charges: [] };
  const [programs, grants, charges] = await db.batch([
    db.prepare(holderPrograms + ' ORDER BY f.issuer,f.connected_at').bind(actor.email, actor.email),
    db.prepare(`SELECT g.id,g.delegate,g.program,f.issuer FROM c_live_classification_grants g JOIN c_program_feeds f ON f.id=g.program
      WHERE g.holder=? ORDER BY f.issuer,g.delegate`).bind(actor.email),
    db.prepare(`SELECT c.id AS claim_id,c.version,c.currency,i.id,i.spent_on,i.merchant,i.amount_minor,i.card_personal,g.holder,f.issuer
      FROM (${activeGrants}) g JOIN c_program_feeds f ON f.id=g.program
      JOIN c_card_charges ch ON ch.program_id=g.program AND ch.employee_email=g.holder AND ch.liability='individual'
      JOIN c_items i ON i.card_charge_id=ch.id JOIN c_claims c ON c.id=i.claim_id AND c.employee_email=g.holder
      WHERE g.delegate=? AND c.status='draft' ORDER BY i.spent_on,c.number,i.position`).bind(actor.email),
  ]);
  return { programs: programs.results, grants: grants.results, charges: charges.results };
}
