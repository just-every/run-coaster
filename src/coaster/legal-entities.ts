import { event } from './events';
import { all, authority, commit, holds, need, notDeactivated, type Sql } from './session';
import { requireBusiness } from './settings';
import { email, requireThat, text, uid, type Actor, type Data } from './types';

type Entity = { id: string; name: string };

export async function legalEntities(db: D1Database, actor: Actor) {
  return (await db.prepare(`SELECT e.id,e.name FROM c_legal_entities e
    JOIN c_legal_entity_members em ON em.entity_id=e.id WHERE em.employee_email=? ORDER BY e.name`)
    .bind(actor.email).all<Entity>()).results;
}

export async function legalEntitySettings(db: D1Database, actor: Actor) {
  if (!actor.roles.owner || actor.delegate) return null;
  const [entities, assignments] = await db.batch([
    db.prepare('SELECT id,name FROM c_legal_entities ORDER BY name'),
    db.prepare('SELECT entity_id,employee_email FROM c_legal_entity_members ORDER BY employee_email'),
  ]);
  return { entities: entities.results, assignments: assignments.results };
}

function ownerAuthority(actor: Actor) {
  need(actor, 'owner');
  requireThat(actor.kind === 'person' && !actor.delegate && !actor.publicCredential, 'Only the signed-in owner manages legal entities', 403);
  return authority(actor, 'owner');
}

export async function addLegalEntity(db: D1Database, actor: Actor, b: Data) {
  const auth = ownerAuthority(actor), business = await requireBusiness(db);
  const name = text(b.name, 'Legal entity name', 200), id = uid();
  requireThat(b.currency === undefined || b.currency === business.currency, 'Legal entities use the business currency');
  const available: Sql = { sql: 'NOT EXISTS(SELECT 1 FROM c_legal_entities WHERE name=?) AND NOT EXISTS(SELECT 1 FROM c_business WHERE name=? COLLATE NOCASE)', params: [name, name] };
  requireThat(await db.prepare(`SELECT 1 WHERE ${available.sql}`).bind(...available.params).first(), 'A legal entity already uses that name', 409);
  await commit(db, all(auth, available, { sql: 'EXISTS(SELECT 1 FROM c_business WHERE id=1 AND currency=?)', params: [business.currency] }), [
    db.prepare('INSERT INTO c_legal_entities(id,name) VALUES(?,?)').bind(id, name),
    event(db, actor, 'legal-entity-added', {}, { entityId: id, name }),
  ]);
  return { id, name, currency: business.currency };
}

const assigned = (entityId: string, employee: string): Sql => ({
  sql: 'EXISTS(SELECT 1 FROM c_legal_entity_members WHERE entity_id=? AND employee_email=?)',
  params: [entityId, employee],
});

export async function assignLegalEntity(db: D1Database, actor: Actor, entityId: string, b: Data) {
  const auth = ownerAuthority(actor), employee = email(b.employee, 'Employee email');
  requireThat(typeof b.assigned === 'boolean', 'Choose whether the employee can file for this entity');
  const entity = await db.prepare('SELECT id FROM c_legal_entities WHERE id=?').bind(entityId).first();
  requireThat(entity, 'Legal entity not found', 404);
  const membership = assigned(entityId, employee);
  const alreadyAssigned = !!await db.prepare(`SELECT 1 WHERE ${membership.sql}`).bind(...membership.params).first();
  const activeEmployee: Sql = {
    sql: `EXISTS(SELECT 1 FROM c_members m WHERE m.email=? AND m.active=1 AND (${holds('employee', 'm')} OR m.email=?) AND ${notDeactivated('m.email')})`,
    params: [employee, actor.email],
  };
  if (b.assigned) requireThat(await db.prepare(`SELECT 1 WHERE ${activeEmployee.sql}`).bind(...activeEmployee.params).first(), 'Choose an active employee', 409);
  if (b.assigned !== alreadyAssigned) {
    await commit(db, all(auth, { ...membership, sql: alreadyAssigned ? membership.sql : `NOT ${membership.sql}` }, ...(b.assigned ? [activeEmployee] : [])), [
      db.prepare(b.assigned ? 'INSERT INTO c_legal_entity_members(entity_id,employee_email) VALUES(?,?)' : 'DELETE FROM c_legal_entity_members WHERE entity_id=? AND employee_email=?').bind(entityId, employee),
      event(db, actor, b.assigned ? 'legal-entity-assigned' : 'legal-entity-unassigned', {}, { entityId, employee }),
    ]);
  }
  return { entityId, employee, assigned: b.assigned };
}

/** Omitting the entity keeps existing claim callers on the primary business. */
export async function entityForClaim(db: D1Database, actor: Actor, input: unknown) {
  if (input === undefined || input === null) return { id: null, guards: [] };
  const id = text(input, 'Legal entity', 64), membership = assigned(id, actor.email);
  requireThat(await db.prepare(`SELECT 1 WHERE ${membership.sql}`).bind(...membership.params).first(), 'Choose a legal entity assigned to you', 403);
  return { id, guards: [membership] };
}
