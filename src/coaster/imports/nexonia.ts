/** Labels for a detailed Expenses report in Nexonia's Reporting module. */
export const NEXONIA_SOURCE = {
  label: 'Nexonia',
  id: 'ID',
  report: 'Expense Report - ID',
  date: 'Transaction Date',
  employee: 'User - Email Address',
  merchant: 'Card Transaction Vendor',
  amount: 'Original Amount',
  currency: 'Item Currency',
  memo: 'Memo',
  category: 'Expense Category - Name',
  gl: 'Account - Code',
} as const;

export const NEXONIA_HISTORY_COLUMNS = {
  reportName: 'Expense Report - Title',
  sourceStatus: 'Status',
  paidBy: 'Paid By',
} as const;

export function nexoniaDay(value: string, format: string): string | null {
  if (format === 'YYYY-MM-DD') return /^\d{4}-\d{2}-\d{2}$/.test(value) ? day(value, format) : null;
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  return match ? day(match[1].padStart(2, '0') + '/' + match[2].padStart(2, '0') + '/' + match[3], format) : null;
}

/** Normalize an unambiguous grouping separator or excess zeroes after the cents. */
export function nexoniaAmount(value: string): string {
  const amount = /^(-?)(\d+|\d{1,3}(?:,\d{3})+)(?:(\.\d{1,2})0*)?$/.exec(value);
  if (amount) return amount[1] + amount[2].replaceAll(',', '') + (amount[3] ?? '');
  return value;
}
import { canonicalJson, sha256, type ImportPlan } from '../../modules/import-kit/src/d1/index';
import { requireThat } from '../types';
import { refuseConcurFinancialData } from './concur-custody';
import { day } from './expensify';


/** Sensitive columns and full PANs in other cells cannot be retained as originals. */
export function checkNexoniaFinancialData(headers: string[], rows: Record<string, string>[], name: string) {
  const cells = rows.map(row => headers.map(header => row[header]));
  refuseConcurFinancialData(cells, headers, false);
  const containsPan = (value: string) => {
    for (const [match] of value.matchAll(/(?<!\d)\d(?:[ \t./-]*\d){12,18}(?![ \t./-]*\d)/g)) {
      const digits = match.replace(/\D/g, '');
      let sum = 0;
      for (let i = 0; i < digits.length; i++) {
        const digit = Number(digits[i]);
        const doubled = (digits.length - i) % 2 === 0 ? digit * 2 : digit;
        sum += doubled > 9 ? doubled - 9 : doubled;
      }
      if (sum % 10 === 0) return true;
    }
    return false;
  };
  requireThat(!containsPan(name) && !headers.some(containsPan) && !cells.some(row => row.some(containsPan)),
    'The Nexonia export or filename contains a full card number. Remove it and preview again. Nothing was retained.');
}

/** Check overlaps before creating a job so a known conflict cannot halt a partially applied export. */
export async function nexoniaOverlaps(db: D1Database, plan: ImportPlan) {
  const { results } = await db.prepare(`
    SELECT s.identity, s.source_hash, s.mapping_version, s.effects_hash
    FROM json_each(?) i JOIN ik_sources s ON s.identity = i.value
  `).bind(JSON.stringify(plan.entries.map(entry => entry.identity))).all<{
    identity: string; source_hash: string; mapping_version: string; effects_hash: string;
  }>();
  const prior = new Map(results.map(row => [row.identity, row]));
  const errors: string[] = [];
  let alreadyImported = 0;
  for (const entry of plan.entries) {
    const row = prior.get(entry.identity);
    if (!row) continue;
    if (row.source_hash === entry.source.payloadHash && row.mapping_version === plan.mappingVersion
        && row.effects_hash === sha256(canonicalJson(entry.effects))) alreadyImported++;
    else errors.push(`Row ${entry.source.location.row}: Nexonia expense ${entry.source.sourceId} differs from imported history. Remove that row or undo its earlier import before retrying.`);
  }
  return { alreadyImported, errors };
}
