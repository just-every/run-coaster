import { csv } from '../batches';
import { decimal } from '../types';

type DepartmentAccrual = {
  department: string; claims: number; expenses: number; amountMinor: number;
  missingEvidence: number; unsubmittedMinor: number; cardMinor: number; pendingClaimMinor: number;
};
type JournalLine = { department: string; account: string; debitMinor: number; creditMinor: number };
export type CloseJournal = { date: string; lines: JournalLine[] };

// The ledger excludes posted purchases even when the cardholder's expense is
// still unsubmitted. Desktop also retains immutable successful posting sources.
export const closePostingStamp = `SELECT json_group_array(id)
  FROM (SELECT id FROM c_qbd_requests WHERE status='succeeded' AND kind IN ('CreditCardChargeAdd','BillAdd') ORDER BY id)`;

/** Only company-card spend can accrue before submission. Submitted employee
 * expenses include business purchases on individual-liability cards. */
export async function closeAccruals(db: D1Database, email: string, from: string, to: string) {
  const { results } = await db.prepare(`WITH eligible AS (
    SELECT i.amount_minor,i.kind,i.receipt_id,c.id AS claim,c.employee_email,c.status,
      i.card_charge_id IS NOT NULL AND i.card_liability='company' AS companyCard
    FROM c_items i JOIN c_claims c ON c.id=i.claim_id
    WHERE i.spent_on BETWEEN ? AND ? AND i.card_personal=0 AND (
      c.status='submitted' OR (c.status IN ('draft','returned') AND i.card_charge_id IS NOT NULL AND i.card_liability='company')
    )
    AND NOT EXISTS(SELECT 1 FROM c_card_ledger l WHERE l.kind='purchase' AND l.ref=i.card_charge_id)
    AND NOT EXISTS(SELECT 1 FROM c_qbd_requests q WHERE q.source='card:'||i.card_charge_id
      AND q.kind='CreditCardChargeAdd' AND q.status='succeeded')
    AND NOT EXISTS(SELECT 1 FROM c_qbd_requests q WHERE q.kind='BillAdd' AND q.status='succeeded' AND (
      EXISTS(SELECT 1 FROM json_each(q.payload,'$.expenses') e
        WHERE json_extract(e.value,'$.claim')=c.id AND json_extract(e.value,'$.item')=i.id)
      OR (json_type(q.payload,'$.expenses') IS NULL AND json_extract(q.payload,'$.employee')=c.employee_email
        AND EXISTS(SELECT 1 FROM c_batch_claims bc WHERE bc.claim_id=c.id AND bc.batch_id=json_extract(q.payload,'$.batch')))
    ))
  ) SELECT COALESCE(d.name,'Unassigned') AS department,COUNT(DISTINCT e.claim) AS claims,COUNT(*) AS expenses,
    SUM(e.amount_minor) AS amountMinor,
    SUM(CASE WHEN e.kind='receipt' AND e.receipt_id IS NULL AND (e.status<>'draft' OR e.employee_email=?) THEN 1 ELSE 0 END) AS missingEvidence,
    SUM(CASE WHEN e.status IN ('draft','returned') THEN e.amount_minor ELSE 0 END) AS unsubmittedMinor,
    SUM(CASE WHEN e.companyCard THEN e.amount_minor ELSE 0 END) AS cardMinor,
    SUM(CASE WHEN NOT e.companyCard THEN e.amount_minor ELSE 0 END) AS pendingClaimMinor
    FROM eligible e LEFT JOIN c_members m ON m.email=e.employee_email
    LEFT JOIN c_departments d ON d.id=m.department_id
    GROUP BY d.id ORDER BY department,d.id`).bind(from, to, email).all<DepartmentAccrual>();
  return results;
}

export function closeJournal(to: string, departments: DepartmentAccrual[]): CloseJournal {
  const end = new Date(to + 'T00:00:00Z');
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const lines: JournalLine[] = [];
  for (const { department, amountMinor, cardMinor, pendingClaimMinor } of departments) {
    lines.push({ department, account: 'Expenses', debitMinor: amountMinor, creditMinor: 0 });
    if (cardMinor) lines.push({ department, account: 'Accrued card expenses', debitMinor: 0, creditMinor: cardMinor });
    if (pendingClaimMinor) lines.push({ department, account: 'Accrued reimbursements', debitMinor: 0, creditMinor: pendingClaimMinor });
  }
  return { date: end.toISOString().slice(0, 10), lines };
}

export function closeJournalFile(journal: CloseJournal, currency: string) {
  return new Response(csv([
    ['Date', 'Department', 'Account', 'Currency', 'Debit', 'Credit'],
    ...journal.lines.map(line => [journal.date, line.department, line.account, currency, decimal(line.debitMinor), decimal(line.creditMinor)]),
  ]), { headers: {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="coaster-accrual-${journal.date}.csv"`,
  } });
}
