import type { Data } from './types';

const isDraft = (status: string) => status === 'draft' || status === 'returned';

/** A returned claim keeps its last revision number until the next submission. */
export function expenseSource(status: string, revision: number) {
  if (isDraft(status)) {
    return revision ? `Saved draft after revision ${revision}` : 'Saved draft';
  }
  return `Revision ${revision}`;
}

/** Count only the expenses in this view. History and other project files can reference the same originals. */
export function expenseCounts(items: Data[]) {
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const receipts = new Set(items.map(i => i.receipt?.id ?? i.receipt_id).filter(Boolean));
  const counts = [count(items.length, 'expense')];
  if (items.every(i => Array.isArray(i.allocations))) {
    counts.push(count(items.reduce((n, i) => n + i.allocations.length, 0), 'part'));
  }
  counts.push(count(receipts.size, 'receipt'));
  return counts.join(' · ');
}

function changedParts(parts: Data[], previous: Data[]) {
  return parts.length !== previous.length || parts.some((part, index) => {
    const before = previous[index];
    return before.category_id !== part.category_id || before.amount_minor !== part.amount_minor
      || (before.cost_centre ?? '') !== (part.cost_centre ?? '') || (before.description ?? '') !== (part.description ?? '');
  });
}

function comparison(expense: Data, old: Data | undefined, revision?: number) {
  if (!revision) return '';
  if (!old) return `Added since revision ${revision}.`;
  const changed = old.allocations && expense.allocations && changedParts(expense.allocations, old.allocations);
  if ((old.project ?? '') !== (expense.project ?? '')) {
    const project = old.project ? `project ${old.project}` : 'no project';
    const cleared = expense.project ? '' : 'No current project. ';
    return `${cleared}Revision ${revision} had ${project}${changed ? ' and a different breakdown' : ''}.`;
  }
  return changed ? `Breakdown changed since revision ${revision}.` : '';
}

function byId(revision?: Data) {
  return new Map<string, Data>(revision?.snapshot.items.map((item: Data) => [item.id, item]));
}

/** Match expenses by id, never by position or merchant. A draft is compared with the last
 * submission. A review shows that submission's frozen labels and compares it with the one before. */
export function claimExpenses(detail: Data) {
  const draft = isDraft(detail.claim.status);
  const submitted = byId(detail.revisions.at(-1));
  const previous = detail.revisions.at(draft ? -1 : -2);
  const before = draft ? submitted : byId(previous);
  const rows = (detail.items as Data[]).map(item => {
    const snapshot = submitted.get(item.id);
    const expense = draft ? item : snapshot ?? item;
    const note = comparison(expense, before.get(item.id), previous?.revision);
    return { item, snapshot, expense, note };
  });
  const expenses = rows.map(row => row.expense);
  return { draft, rows, expenses, counts: expenseCounts(expenses) };
}
