import { commit, authority } from './session';
import { event } from './events';
import { business } from './settings';
import { spendLines } from './spend-lines';
import { budgetReport } from './budgets';
import { isoDate, now, requireThat, text, uid, type Actor, type Data } from './types';
import { can } from './permissions';
import { inScope, scopeParams } from './departments';

/** Spend analytics, including native and catalog project coding, counted from the frozen submitted revision. */
export const GROUPINGS = { employee: 'Employee', category: 'Category', merchant: 'Merchant', 'cost-centre': 'Cost centre', department: 'Department', project: 'Project', month: 'Month', card: 'Card', entity: 'Legal entity' } as const;
type By = keyof typeof GROUPINGS;
const isBy = (v: unknown): v is By => typeof v === 'string' && Object.hasOwn(GROUPINGS, v);

/** Whoever reads every record (ADMIN-001 matrix) sees everyone's spend; a manager sees the people below them in the manager hierarchy
 * and every member of a department they head. */
function scope(actor: Actor) {
  if (can(actor, 'readAll')) return { sql: '', params: [] as unknown[] };
  requireThat(actor.roles.manager, 'Finance, auditor, owner, admin, bookkeeper or manager access required', 403);
  return { sql: ` AND ${inScope('c.employee_email')}`, params: scopeParams(actor.email) };
}

const keyOf = (by: By, l: Data): [string, string] => by === 'card' ? [l.card ?? '', l.cardLabel ?? 'Out of pocket'] : by === 'employee' ? [l.employee, l.employeeName] : by === 'category' ? [l.category, l.categoryName] : by === 'merchant' ? [l.merchant.trim().toLowerCase(), l.merchant.trim()] : by === 'cost-centre' ? [l.costCentre, l.costCentre || 'No cost centre'] : by === 'project' ? [l.projectId || l.project || '', l.project || 'No project'] : by === 'department' ? [l.department ?? '', l.departmentName || 'No department'] : [l.date.slice(0, 7), l.date.slice(0, 7)];

/** Spend for expense dates in the period (both ends inclusive), grouped one way, approved and pending apart; with `key`,
 * the lines of that one group, each with its receipt to open. A saved view (`view`) reopens its own query. */
export async function spend(db: D1Database, actor: Actor, query: Record<string, string>) {
  scope(actor);
  const settings = await business(db);
  requireThat(settings, 'The owner has not set up the business yet', 409);
  let q: Record<string, string> = query;
  if (query.view) {
    const saved = await db.prepare('SELECT query FROM c_spend_views WHERE id=? AND owner_email=?').bind(query.view, actor.email).first<{ query: string }>();
    requireThat(saved, 'Saved view not found', 404);
    q = { ...JSON.parse(saved.query), ...(query.key ? { key: query.key } : {}) };
  }
  requireThat(isBy(q.by), 'Choose how to group spend', 400);
  const from = isoDate(q.from, 'From'), to = isoDate(q.to, 'Until');
  requireThat(to >= from, 'The period must end on or after it starts');
  const all = (await spendLines(db, from, to, scope(actor))).filter(l => !q.department || l.department === q.department), by = q.by;
  const groupKey = (line: Data): [string, string] => by === 'entity'
    ? [line.entityId ?? 'primary', line.entityName ?? settings.name]
    : keyOf(by, line);
  if (q.key !== undefined) {
    const picked = all.filter(l => groupKey(l)[0] === q.key);
    return { by, from, to, key: q.key, currency: settings.currency, lines: picked.map(l => ({ ...l, receiptLink: l.receipt ? `/api/coaster/receipts/${l.receipt}` : null })), totalMinor: picked.reduce((n, l) => n + l.amountMinor, 0) };
  }
  const groups = new Map<string, Data>();
  for (const l of all) {
    const [key, label] = groupKey(l), g = groups.get(key) ?? { key, label, totalMinor: 0, approvedMinor: 0, pendingMinor: 0, expenses: new Set<string>() };
    g.totalMinor += l.amountMinor; g[l.status === 'pending' ? 'pendingMinor' : 'approvedMinor'] += l.amountMinor; g.expenses.add(l.item);
    groups.set(key, g);
  }
  const rows = [...groups.values()].map(g => ({ ...g, expenses: g.expenses.size }) as Data).sort((a, b) => by === 'month' ? a.key.localeCompare(b.key) : b.totalMinor - a.totalMinor || a.label.localeCompare(b.label));
  // Budget against actual for the budget period holding the last day shown (REPORT-004), for those who read budgets.
  const budgetsShown = can(actor, 'readAll') ? await budgetReport(db, actor, to) : [];
  return { by, from, to, currency: settings.currency, groups: rows, totalMinor: all.reduce((n, l) => n + l.amountMinor, 0), budgets: budgetsShown, views: await spendViews(db, actor) };
}

export async function spendViews(db: D1Database, actor: Actor) {
  return (await db.prepare('SELECT id,name,query,created_at FROM c_spend_views WHERE owner_email=? ORDER BY name').bind(actor.email).all<Data>()).results.map(v => ({ ...v, query: JSON.parse(v.query) }));
}

/** Anyone who can see spend saves a grouping and period under a name for themselves, and reopens it later. */
export async function saveSpendView(db: D1Database, actor: Actor, b: Data) {
  scope(actor);
  requireThat(actor.kind === 'person', 'Only a person saves a view', 403);
  const name = text(b.name, 'View name', 80);
  requireThat(isBy(b.by), 'Choose how to group spend');
  const query = { by: b.by, from: isoDate(b.from, 'From'), to: isoDate(b.to, 'Until') };
  requireThat(query.to >= query.from, 'The period must end on or after it starts');
  const id = uid(), who = actor.delegate?.email ?? actor.email;
  await commit(db, authority(actor), [
    db.prepare('INSERT INTO c_spend_views(id,owner_email,name,query,created_by,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(owner_email,name) DO UPDATE SET query=excluded.query').bind(id, actor.email, name, JSON.stringify(query), who, now()),
    event(db, actor, 'spend-view-saved', {}, { name, ...query }),
  ]);
  return spendViews(db, actor);
}
