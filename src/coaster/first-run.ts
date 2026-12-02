import type { FirstRunContent } from '@runeditrun/rer/modules/first-run';
import manifest from '../first-run.json';
import type { Bindings } from '../auth.server';
import { ruleEvent } from './events';
import { seedIrsRates } from './mileage';
import { ownerPolicyVersion } from './policy-configuration';
import { commit } from './session';
import { DEFAULT_RECEIPT_THRESHOLD_MINOR, lodgingNeedsReceipt } from './settings';
import { email, Fault, now, optionalText, requireThat, text, uid } from './types';

export const companyExpenseContent = (manifest as { content?: FirstRunContent }).content;

const installer = 'installer';
const initialEvent = 'company-expenses-initialized';
const initialEventId = '194caa4f-f488-4d9c-b3d8-d51d29fbe4a7';
const emptyWorkspace = `NOT EXISTS (SELECT 1 FROM c_business)
  AND NOT EXISTS (SELECT 1 FROM c_categories)
  AND NOT EXISTS (SELECT 1 FROM c_members)
  AND NOT EXISTS (SELECT 1 FROM c_mileage_rates)
  AND NOT EXISTS (SELECT 1 FROM c_policies)`;

export async function companyExpensesReady(db: D1Database) {
  return !!await db.prepare('SELECT 1 FROM c_events WHERE id=? AND action=?').bind(initialEventId, initialEvent).first();
}

type CompanyPerson = { name?: unknown; email?: unknown; role?: unknown; approver?: unknown };

function expenseRoster(content: FirstRunContent, ownerEmail: string) {
  const people: CompanyPerson[] = Array.isArray(content.people) ? content.people : [];
  const owner = people.find(person => person.email === ownerEmail);
  const staff = people.flatMap(person => {
    if (!person.email || person.email === ownerEmail || typeof person.role !== 'string' || !['employee', 'manager', 'finance'].includes(person.role)) return [];
    return [{ email: email(person.email), name: text(person.name, 'Expense staff name', 120), role: person.role,
      approver: person.approver ? email(person.approver, 'Approving manager') : ownerEmail }];
  });
  const roster = owner || staff.length
    ? [{ email: ownerEmail, name: owner ? text(owner.name, 'Owner name', 120) : ownerEmail, role: 'manager',
          approver: owner?.approver ? email(owner.approver, 'Owner’s approving manager') : null }, ...staff]
    : [];
  requireThat(new Set(roster.map(person => person.email)).size === roster.length, 'Each expense staff email may appear once');
  const managers = new Set(roster.filter(person => person.role === 'manager').map(person => person.email));
  for (const person of roster) {
    requireThat(!person.approver || (person.approver !== person.email && managers.has(person.approver)), 'Each approving manager must be a different person listed as a manager or the owner');
  }
  return roster;
}

export async function applyCompanyExpenses(env: Bindings, content: FirstRunContent) {
  const db = env.DB;
  // An installation with any Coaster configuration belongs to its owner.
  if (!await db.prepare(`SELECT 1 WHERE ${emptyWorkspace}`).first()) return;
  const name = text(content.name, 'Business name', 200);
  const currency = text(content.currency, 'Currency', 3);
  requireThat(Intl.supportedValuesOf('currency').includes(currency)
    && new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits === 2,
  'Company currency must be an ISO currency with two decimal places, such as USD, CAD or EUR');
  const receiptThreshold = currency === 'USD' ? DEFAULT_RECEIPT_THRESHOLD_MINOR : 0;
  const timezone = text(content.timeZone, 'Time zone', 64);
  const categories = content.expenseCategories;
  requireThat(Array.isArray(categories) && categories.length > 0 && categories.length <= 30, 'Supply 1 to 30 expense categories');
  const rows = categories.map(category => {
    requireThat(category && typeof category === 'object' && !Array.isArray(category), 'Each expense category needs a name');
    const name = text(category.name, 'Category name', 100);
    return { id: uid(), name, account: optionalText(category.accountCode, 'Account code', 40),
      tax: optionalText(category.taxCode, 'Tax code', 40), receipt: Number(lodgingNeedsReceipt(name)) };
  });
  requireThat(new Set(rows.map(row => row.name)).size === rows.length, 'Expense category names must be unique');
  const roster = expenseRoster(content, email(env.OWNER_EMAIL, 'Owner email'));
  const at = now();
  try {
    await commit(db, { sql: emptyWorkspace, params: [], after: { sql: 'EXISTS (SELECT 1 FROM c_business WHERE id=1)', params: [] } }, [
      db.prepare('INSERT INTO c_business(id,name,currency,timezone,receipt_threshold_minor,updated_at) VALUES(1,?,?,?,?,?)')
        .bind(name, currency, timezone, receiptThreshold, at),
      db.prepare(`INSERT INTO c_categories(id,name,account_code,tax_code,receipt_always)
        SELECT value->>'id', value->>'name', value->>'account', value->>'tax', value->>'receipt' FROM json_each(?)`).bind(JSON.stringify(rows)),
      db.prepare(`INSERT INTO c_members(email,name,is_employee,is_manager,is_finance,approver_email,updated_at)
        SELECT value->>'email', value->>'name', 1, value->>'role'='manager', value->>'role'='finance', value->>'approver', ? FROM json_each(?)`)
        .bind(at, JSON.stringify(roster)),
      ...(currency === 'USD' ? seedIrsRates(db) : []),
      ...ownerPolicyVersion(db, installer, timezone, at),
      ruleEvent(db, installer, initialEvent, {}, { currency, timezone, categories: rows.length, people: roster.length }, initialEventId),
    ]);
  } catch (error) {
    // A concurrent installer or owner may have configured it since the read.
    if (!(error instanceof Fault && error.status === 409 && !await db.prepare(`SELECT 1 WHERE ${emptyWorkspace}`).first())) throw error;
  }
}
