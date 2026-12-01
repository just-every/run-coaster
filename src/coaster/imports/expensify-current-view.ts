import { canonicalJson, sha256, type Diagnostic, type ImportMapping, type ImportPlan, type SourceBundle, type SourceRecord } from '../../modules/import-kit/src/d1/index';
import { requireThat } from '../types';
import { parseCsv } from './csv';
import { refuseConcurFinancialData } from './concur-custody';
import { day, DATE_FORMATS, minor, NAMESPACE } from './expensify';

const REQUIRED = ['Transaction ID', 'Date', 'From', 'Merchant', 'Amount'];
const OPTIONAL = ['Long Report ID', 'Status', 'Category', 'Category GL code', 'Tag', 'Description', 'Receipt'];
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAPPING_VERSION = 'expensify-current-view-v1';

type CurrentViewMapping = {
  date?: string;
  currency?: string;
  employees?: Record<string, string>;
};

/** English-language amounts, optionally marked with an ISO currency code or symbol. */
function amountInBusinessCurrency(input: string, currency: string, confirmed: boolean) {
  const value = input.trim().replace(/\u2212/g, '-');
  const parentheses = value.startsWith('(') && value.endsWith(')');
  const parts = /^(-)?\s*([A-Z]{3}|[A-Z]{0,3}[$€£¥])?\s*(-)?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?\s*([A-Z]{3}|[A-Z]{0,3}[$€£¥])?$/i
    .exec(parentheses ? value.slice(1, -1) : value);
  if (!parts) return null;
  const [, sign, prefix, innerSign, whole, fraction = '', suffix] = parts;
  if ((prefix && suffix) || Number(Boolean(sign)) + Number(Boolean(innerSign)) + Number(parentheses) > 1) return null;
  const marker = (prefix ?? suffix ?? '').toUpperCase();
  if (/^[A-Z]{3}$/.test(marker)) {
    if (marker !== currency) return null;
  } else {
    if (!confirmed) return null;
    const symbol = (currencyDisplay: 'symbol' | 'narrowSymbol') => new Intl.NumberFormat('en-US', {
      style: 'currency', currency, currencyDisplay,
    }).formatToParts(0).find(part => part.type === 'currency')?.value.toUpperCase();
    if (marker && marker !== symbol('symbol') && marker !== symbol('narrowSymbol')) return null;
  }
  const magnitude = minor(whole.replaceAll(',', '') + fraction);
  return magnitude && (sign || innerSign || parentheses) ? -magnitude : magnitude;
}

/** Expensify's ungrouped Spend → Expenses → Export → Current view CSV. */
export function expensifyCurrentView(raw: unknown, filename: unknown, config: CurrentViewMapping, currency: string) {
  requireThat(typeof raw === 'string' && raw.length > 0 && raw.length <= 2_000_000, 'Choose an Expensify CSV of at most 2 MB');
  const name = typeof filename === 'string' && filename.trim() ? filename.trim().slice(0, 200) : 'expensify-expenses.csv';
  const dateFormat = config.date ?? 'YYYY-MM-DD';
  requireThat(DATE_FORMATS.includes(dateFormat), 'Choose how the CSV writes dates');
  requireThat(config.currency === undefined || config.currency === currency, `Confirm amounts are in the business currency (${currency})`);
  const crosswalk = config.employees ?? {};
  requireThat(typeof crosswalk === 'object' && !Array.isArray(crosswalk), 'Provide an employee email mapping for the From column');

  const bytes = new TextEncoder().encode(raw);
  requireThat(bytes.length <= 2_000_000, 'Choose an Expensify CSV of at most 2 MB');
  const { headers, rows } = parseCsv(raw);
  const missing = REQUIRED.filter(column => !headers.includes(column));
  requireThat(!missing.length, `The Expensify Current view CSV is missing columns: ${missing.join(', ')}. Add them under Display → Edit columns and export again.`);
  requireThat(rows.length > 0 && rows.length <= 2000, 'Export between 1 and 2,000 expenses per file');
  refuseConcurFinancialData(rows.map(row => headers.map(header => row[header])), headers, false);

  const artifactHash = sha256(bytes);
  const diagnostics: Diagnostic[] = [], records: SourceRecord[] = [];
  const seen = new Map<string, { hash: string; row: number }>();
  const values = new Map<string, {
    source: string; format: string; transactionId: string; label: string; employee: string; date: string | null;
    merchant: string; amountMinor: number | null; currency: string; report: string; sourceStatus: string;
    category: string; glCode: string; tag: string; comment: string; receiptReference: string;
  }>();
  const employeeNames = new Set<string>();
  const extra = headers.filter(column => !REQUIRED.includes(column) && !OPTIONAL.includes(column));
  if (extra.length) diagnostics.push({ severity: 'warning', code: 'IGNORED_COLUMNS', message: `Columns kept in the original file but not mapped: ${extra.join(', ')}` });
  for (const [index, row] of rows.entries()) {
    const location = { artifact: name, row: index + 2 }, id = row['Transaction ID'].trim();
    const diagnostic = (severity: 'error' | 'warning', code: string, message: string) =>
      diagnostics.push({ severity, code, message: `Row ${location.row}: ${message}`, kind: 'expense', sourceId: id, location });
    if (!/^\d{1,20}$/.test(id)) {
      diagnostic('error', 'BAD_TRANSACTION_ID', 'Transaction ID must contain its original digits. Export again if a spreadsheet shortened it.');
      continue;
    }
    const rowHash = sha256(canonicalJson(row)), previous = seen.get(id);
    if (previous) {
      if (previous.hash === rowHash) diagnostic('warning', 'DUPLICATE_TRANSACTION', `Identical Transaction ID already included on row ${previous.row}`);
      else diagnostic('error', 'CONFLICTING_TRANSACTION', `Transaction ID has different values from row ${previous.row}`);
      continue;
    }
    seen.set(id, { hash: rowHash, row: location.row });
    const at = (column: string) => (row[column] ?? '').trim();
    const from = at('From');
    if (from && !EMAIL.test(from)) employeeNames.add(from);
    const employee = EMAIL.test(from) ? from : Object.hasOwn(crosswalk, from) ? crosswalk[from] : '';
    if (!from || typeof employee !== 'string' || !EMAIL.test(employee.trim())) diagnostic('error', 'UNMAPPED_EMPLOYEE', from ? `Choose an employee email for From “${from}”` : 'From is blank');
    const dateText = at('Date');
    const paddedDate = dateFormat === 'YYYY-MM-DD' ? dateText : dateText.replace(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, (_, a, b, year) => `${a.padStart(2, '0')}/${b.padStart(2, '0')}/${year}`);
    const date = paddedDate.length === 10 ? day(paddedDate, dateFormat) : null;
    if (!date) diagnostic('error', 'BAD_DATE', `Date is missing or invalid for ${dateFormat}`);
    const amountMinor = amountInBusinessCurrency(at('Amount'), currency, config.currency === currency);
    if (amountMinor === null) diagnostic('error', 'BAD_AMOUNT', `Amount must be a decimal in ${currency}. Confirm the file currency if the amounts have no currency code.`);
    const merchant = at('Merchant');
    if (!merchant) diagnostic('error', 'MISSING_MERCHANT', 'Merchant is blank');
    // Keep the source name in the original only. Erasing the mapped employee
    // can then withdraw that artifact without leaving a second copy of the name.
    const { From: _from, ...payload } = row;
    records.push({ namespace: NAMESPACE, kind: 'expense', sourceId: id, payload, payloadHash: sha256(canonicalJson(payload)), artifactHash, location });
    values.set(id, {
      source: NAMESPACE, format: 'current-view', transactionId: id, label: `Expensify expense ${id}`,
      employee: typeof employee === 'string' ? employee.trim().toLowerCase() : '', date, merchant, amountMinor, currency,
      report: at('Long Report ID'), sourceStatus: at('Status'), category: at('Category'), glCode: at('Category GL code'),
      tag: at('Tag'), comment: at('Description'), receiptReference: at('Receipt'),
    });
  }
  const errors = diagnostics.filter(d => d.severity === 'error').map(d => d.message);
  const source: SourceBundle = {
    records, diagnostics,
    artifacts: [{ name, sha256: artifactHash, size: bytes.length, original: { status: 'available', base64: btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')) } }],
  };
  const mapping: ImportMapping = {
    version: MAPPING_VERSION,
    map: record => errors.length ? { effects: [], rejection: 'Resolve the file errors before importing' } :
      { effects: [{ targetKind: 'expense', targetId: `expensify:expense:${record.sourceId}`, value: values.get(record.sourceId)! }] },
  };
  const totalMinor = [...values.values()].reduce((total, value) => total + (value.amountMinor ?? 0), 0);
  return { source, mapping, summary: {
    reports: 0, expenses: values.size, receipts: 0, totalMinor, statuses: [], employeeNames: [...employeeNames],
    errors, warnings: diagnostics.filter(d => d.severity === 'warning').map(d => d.message),
  } };
}

/** Check overlaps involving either direction of Current view before creating a job. */
export async function reviewExpensifyOverlap(db: D1Database, plan: ImportPlan) {
  const { results } = await db.prepare(`
    SELECT identity, source_hash, effects_hash, mapping_version FROM ik_sources
    WHERE identity IN (SELECT value FROM json_each(?))
  `).bind(JSON.stringify(plan.entries.filter(entry => entry.source.kind === 'expense').map(entry => entry.identity)))
    .all<{ identity: string; source_hash: string; effects_hash: string; mapping_version: string }>();
  const prior = new Map(results.map(row => [row.identity, row]));
  const errors: string[] = [], warnings: string[] = [];
  for (const entry of plan.entries) {
    const row = prior.get(entry.identity);
    if (!row || (row.mapping_version !== MAPPING_VERSION && plan.mappingVersion !== MAPPING_VERSION)) continue;
    const prefix = `Row ${entry.source.location.row}: Transaction ID ${entry.source.sourceId}`;
    if (row.source_hash === entry.source.payloadHash && row.mapping_version === plan.mappingVersion &&
        row.effects_hash === sha256(canonicalJson(entry.effects))) {
      warnings.push(`${prefix} is already in history and will be kept once`);
    } else {
      errors.push(`${prefix} was already imported with different data or from a different export format`);
    }
  }
  return { errors, warnings };
}
