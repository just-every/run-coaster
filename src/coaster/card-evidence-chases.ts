import { categories } from './items';
import { policyConfiguration } from './policy-configuration';
import type { Business } from './settings';
import type { Data } from './types';

/** Posted card evidence is owed at every amount. The statement's posting date is the age anchor, even when the
 * scheduler first sees an older import. Mutable expense evidence is read afresh; source card facts stay immutable. */
export async function cardEvidenceChases(db: D1Database, settings: Business) {
  const policy = await policyConfiguration(db, settings, await categories(db));
  const rows = (await db.prepare(`SELECT ch.id,ch.posted_on,ch.descriptor,ch.amount_minor,ch.currency,i.receipt_id,i.description,i.fields,
    c.id AS claim,c.number,c.title,c.status,c.employee_email,m.name AS employee_name,
    COALESCE((SELECT json_group_array(a.category_id) FROM c_allocations a WHERE a.item_id=i.id),'[]') AS allocations
    FROM c_card_charges ch JOIN c_items i ON i.card_charge_id=ch.id
    JOIN c_claims c ON c.id=i.claim_id JOIN c_members m ON m.email=c.employee_email
    WHERE m.active=1 AND m.is_employee=1 ORDER BY ch.posted_on,ch.id`).all<Data>()).results;
  return rows.flatMap(r => {
    const values = JSON.parse(r.fields) as Record<string, string>;
    const allocated = new Set(JSON.parse(r.allocations) as string[]);
    const required = [...policy.categories.filter(c => allocated.has(c.id)).flatMap(c => c.required_fields),
      ...policy.rules.flatMap(rule => rule.kind === 'required-field' && allocated.has(rule.category) ? [rule.field] : [])];
    const fields = [...new Set(required)].filter(name => !Object.hasOwn(values, name) || !values[name].trim());
    const missing = { receipt: !r.receipt_id, memo: !r.description.trim(), fields };
    return missing.receipt || missing.memo || fields.length ? [{ key: `card-evidence:${r.id}`, person: r.employee_email as string,
      claim: r.claim as string, number: r.number as number, title: r.title as string,
      action: 'Complete card expense evidence', postedOn: r.posted_on as string, missing,
      charge: r.id as string, merchant: r.descriptor as string, amountMinor: r.amount_minor as number,
      currency: r.currency as string, employeeName: r.employee_name as string, status: r.status as string }] : [];
  });
}
