import { Buffer } from 'node:buffer';
import { canonicalJson, sha256, type Diagnostic, type ImportMapping, type SourceBundle, type SourceRecord } from '../../modules/import-kit/src/d1/index';
import { assertNoCredentials, CredentialError } from '../../modules/import-kit/src/provenance/credentials';
import { parseCsv } from './csv';
import { refuseConcurFinancialData } from './concur-custody';
import { receiptBytes } from '../claims';
import { requireThat, type Data } from '../types';

/** The Expensify move-in kit reads a report-template CSV built from Expensify's documented export fields (IMPORTING.md). */
export const NAMESPACE = 'expensify';
export const REQUIRED = ['reportID', 'reportName', 'accountEmail', 'status', 'transactionID', 'created', 'merchant', 'amount', 'currency'];
export const OPTIONAL = ['managerEmail', 'submitted', 'approved', 'reimbursed', 'category', 'categoryGlCode', 'tag', 'comment', 'reimbursable', 'billable', 'isDistance', 'units.count', 'units.rate', 'receiptID', 'receiptFilename', 'receiptObject.url'];
export const HISTORY_STATUSES = ['open', 'submitted', 'approved', 'reimbursed', 'closed'];
const REPORT_FIELDS = ['reportName', 'accountEmail', 'managerEmail', 'status', 'submitted', 'approved', 'reimbursed'];
export const DATE_FORMATS = ['YYYY-MM-DD', 'MM/DD/YYYY', 'DD/MM/YYYY'];

const EXPORT_FIELDS = ['policyID', 'displayStatus', 'reportTotal', 'originalAmount', 'originalCurrency', 'currencyConversionRate', 'inserted', 'recordType', 'unmappedReportFields', 'unmappedExpenseFields'];
const EXPORT_STATUSES: Record<string, string> = { Open: 'open', Processing: 'submitted', Approved: 'approved', Reimbursed: 'reimbursed', Closed: 'closed', Archived: 'closed', Draft: 'open', Outstanding: 'submitted', Paid: 'reimbursed', Done: 'closed' };
export type ExpensifyMapping = { date: string; statuses: Record<string, string>; format?: 'integration-server'; policyId?: string };
const signedMinor = (value: string) => value.trim().startsWith('-') ? -(minor(value.trim().slice(1)) ?? NaN) : minor(value) ?? NaN;

export function day(value: string, format: string): string | null {
  const v = value.trim().slice(0, 10);
  let y: string, m: string, d: string;
  if (format === 'YYYY-MM-DD') { const x = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v); if (!x) return null; [, y, m, d] = x; }
  else { const x = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v); if (!x) return null; y = x[3]; [m, d] = format === 'MM/DD/YYYY' ? [x[1], x[2]] : [x[2], x[1]]; }
  const iso = `${y}-${m}-${d}`;
  const parsed = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? iso : null;
}
export const minor = (value: string) => /^\d{1,10}(\.\d{1,2})?$/.test(value.trim()) ? Number(value.trim().split('.')[0]) * 100 + Number((value.trim().split('.')[1] ?? '').padEnd(2, '0')) : null;
const yes = (value: string | undefined) => ['true', 'yes', '1', 'y'].includes((value ?? '').trim().toLowerCase());

/** Plan input for import-kit: report and expense records, exact bytes, and diagnostics that block commit. */
export function expensifySource(raw: unknown, filename: unknown, config: unknown, currency: string, files?: unknown) {
  requireThat(typeof raw === 'string' && raw.length > 0 && raw.length <= 2_000_000, 'Choose the Expensify CSV (at most 2 MB)');
  const name = typeof filename === 'string' && filename.trim() ? filename.trim().slice(0, 200) : 'expensify.csv';
  const supplied = (config ?? {}) as ExpensifyMapping;
  requireThat(supplied.format === undefined || supplied.format === 'integration-server', 'Unknown Expensify CSV format');
  const integration = supplied.format === 'integration-server';
  const mapping = { ...supplied, statuses: integration ? { ...EXPORT_STATUSES, ...supplied.statuses } : supplied.statuses };
  requireThat(DATE_FORMATS.includes(mapping.date), 'Choose how the CSV writes dates');
  requireThat(mapping.statuses && typeof mapping.statuses === 'object', 'Map each Expensify report status');
  const { headers, rows } = parseCsv(raw);
  refuseConcurFinancialData(rows.map(row => headers.map(h => row[h])), headers, false);
  const missing = REQUIRED.filter(h => !headers.includes(h));
  requireThat(!missing.length, `The CSV is missing required columns: ${missing.join(', ')}`);
  requireThat(rows.length <= 2000, 'Import at most 2,000 expenses per file');
  const bytes = new TextEncoder().encode(raw), artifactHash = sha256(bytes);
  requireThat(bytes.length <= 2_000_000, 'Choose an Expensify CSV of at most 2 MB');
  requireThat(files === undefined || (Array.isArray(files) && files.length <= 50), 'Add at most 50 receipt files per import');
  const receipts = new Map<string, ReturnType<typeof receiptBytes>>();
  for (const f of (files ?? []) as Data[]) {
    const parsed = receiptBytes(f);
    requireThat(!receipts.has(parsed.name), 'Each receipt filename must be unique');
    requireThat(parsed.name !== name, 'The report CSV and receipt files need distinct filenames');
    receipts.set(parsed.name, parsed);
  }
  const used = new Set<string>();
  let carriedReferences = 0;
  const referenceCount = rows.filter(row => [row.receiptID, row.receiptFilename, row['receiptObject.url']].some(value => value?.trim())).length;
  const policyId = supplied.policyId ?? rows[0]?.policyID?.trim();
  const referencedFiles = new Map<string, Set<string>>();
  if (integration && receipts.size) {
    for (const row of rows) {
      const filename = (row.receiptFilename ?? '').trim();
      if (!receipts.has(filename)) continue;
      const identities = referencedFiles.get(filename) ?? new Set<string>();
      identities.add((row.receiptID || row['receiptObject.url'] || row.transactionID).trim());
      referencedFiles.set(filename, identities);
    }
  }
  const diagnostics: Diagnostic[] = [], expenses = new Map<string, Data>(), reports = new Map<string, Data>();
  const reportFields = integration ? [...REPORT_FIELDS, 'policyID', 'displayStatus', 'reportTotal', ...headers.filter(h => h === 'unmappedReportFields')] : REPORT_FIELDS;
  const omittedFields = (fields: string | undefined, kind: string, sourceId: string, location: { artifact: string; row: number }) => {
    for (const field of new Set(fields?.split('|').filter(Boolean))) {
      diagnostics.push({ severity: 'warning', code: 'UNMAPPED_SOURCE_FIELDS', kind, sourceId, field, location,
        message: `Row ${location.row}: the source ${kind} field "${field}" has no mapping in this export template; its value was left at Expensify` });
    }
  };
  const unknownColumns = headers.filter(h => !REQUIRED.includes(h) && !OPTIONAL.includes(h) && !(integration && EXPORT_FIELDS.includes(h)));
  if (unknownColumns.length) diagnostics.push({ severity: 'warning', code: 'IGNORED_COLUMNS', message: `Columns kept in the original file but not mapped: ${unknownColumns.join(', ')}` });
  const statuses = new Set<string>();
  let withholdOriginal = false;
  rows.forEach((row, index) => {
    let r = row;
    const location = { artifact: name, row: index + 2 };
    const fail = (code: string, message: string) => diagnostics.push({ severity: 'error', code, message: `Row ${index + 2}: ${message}`, kind: 'expense', sourceId: r.transactionID, location });
    const report = r.reportID.trim(), transaction = r.transactionID.trim();
    if (!report) return fail('MISSING_REPORT', 'reportID is empty');
    const status = r.status.trim();
    statuses.add(status);
    if (!HISTORY_STATUSES.includes(mapping.statuses[status])) fail('UNMAPPED_STATUS', `report status "${status}" is not mapped`);
    const head = Object.fromEntries(reportFields.map(f => [f, (r[f] ?? '').trim()]));
    if (integration && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(head.accountEmail)) fail('BAD_EMPLOYEE', 'accountEmail must be an email address');
    const known = reports.get(report);
    if (known && canonicalJson(known.head) !== canonicalJson(head)) fail('INCONSISTENT_REPORT', `report ${report} has different report fields than on row ${known.location.row}`);
    if (!known) reports.set(report, { head, location, total: 0, expenses: 0 });
    const entry = reports.get(report)!;
    if (integration) {
      if (!known) omittedFields(r.unmappedReportFields, 'report', report, location);
      if (!policyId || head.policyID !== policyId) fail('POLICY_MISMATCH', 'The report does not belong to the selected Expensify policy');
      if (Object.hasOwn(EXPORT_STATUSES, status) && mapping.statuses[status] !== EXPORT_STATUSES[status]) fail('STATUS_CONFLICT', 'The mapping changes a documented Expensify report status');
      if (r.recordType === 'report') {
        if (Object.entries(r).some(([key, value]) => ![...reportFields, 'reportID', 'currency', 'recordType'].includes(key) && value.trim()) ||
            signedMinor(head.reportTotal) !== 0 || r.currency.trim().toUpperCase() !== currency || known) {
          fail('INVALID_EMPTY_REPORT', 'A report-only row must represent one empty report in the business currency');
        }
        entry.empty = true;
        return;
      }
      if (entry.empty || (r.recordType && r.recordType !== 'expense')) fail('BAD_RECORD_TYPE', 'Unexpected expense or record type');
      for (const field of ['reimbursable', 'billable', 'isDistance']) {
        if (!['true', 'false'].includes(r[field]?.trim().toLowerCase())) fail('BAD_FLAG', `Expected true or false for ${field}`);
      }
    }
    if (!transaction) return fail('MISSING_TRANSACTION', 'transactionID is empty');
    const prior = expenses.get(transaction);
    if (prior) {
      if (integration && prior.inputHash === sha256(canonicalJson(r))) {
        diagnostics.push({ severity: 'warning', code: 'DUPLICATE_TRANSACTION', kind: 'expense', sourceId: transaction, location, message: `Row ${index + 2}: exact repeat of row ${prior.location.row}; one expense retained` });
        return;
      }
      return fail('DUPLICATE_TRANSACTION', `transactionID ${transaction} also appears on row ${prior.location.row}`);
    }
    if (integration) omittedFields(r.unmappedExpenseFields, 'expense', transaction, location);
    const date = day(r.created, mapping.date), amount = integration ? signedMinor(r.amount) : minor(r.amount);
    if (!date) fail('BAD_DATE', `created "${r.created}" is not a ${mapping.date} date`);
    if (integration && !Number.isFinite(amount)) fail('BAD_AMOUNT', 'amount must be a signed decimal in the report currency');
    if (!integration && (amount === null || amount === 0)) fail('BAD_AMOUNT', `amount "${r.amount}" must be a positive amount like 12.50 (credits and refunds are not imported)`);
    if (r.currency.trim().toUpperCase() !== currency) fail('OTHER_CURRENCY', `currency ${r.currency} is not this business's ${currency}`);
    const receiptName = (r.receiptFilename ?? '').trim();
    const ambiguousReceipt = (referencedFiles.get(receiptName)?.size ?? 0) > 1;
    const receipt = ambiguousReceipt ? undefined : receipts.get(receiptName);
    const inputHash = integration ? sha256(canonicalJson(r)) : undefined;
    const receiptId = (r.receiptID ?? '').trim(), receiptUrl = (r['receiptObject.url'] ?? '').trim();
    if (integration && receiptUrl) {
      try { assertNoCredentials(receiptUrl); } catch (error) {
        if (!(error instanceof CredentialError)) throw error;
        withholdOriginal = true;
        r = { ...r, 'receiptObject.url': '' };
        diagnostics.push({ severity: 'warning', code: 'PRIVATE_RECEIPT_URL', kind: 'receipt', sourceId: transaction, location,
          message: `Row ${index + 2}: credential-bearing receipt link and original CSV were withheld` });
      }
    }
    if (integration && (receiptId || receiptName || receiptUrl)) {
      if (receipt) carriedReferences++;
      if (!receipt) diagnostics.push({ severity: 'warning', code: 'MISSING_RECEIPT', kind: 'receipt', sourceId: transaction, location, message: ambiguousReceipt
        ? `Row ${index + 2}: distinct receipts share a filename; no file attached`
        : `Row ${index + 2}: receipt file unavailable; reference retained without fetching it` });
    } else if (!integration && files !== undefined && receiptName && !receipt) fail('MISSING_RECEIPT', `Receipt ${receiptName} was not added`);
    if (receipt) used.add(receiptName);
    const originalAmountMinor = r.originalAmount?.trim() ? signedMinor(r.originalAmount) : undefined;
    if (integration && originalAmountMinor !== undefined && (!Number.isFinite(originalAmountMinor) || !/^[A-Z]{3}$/.test(r.originalCurrency ?? ''))) {
      fail('BAD_ORIGINAL_AMOUNT', 'originalAmount and originalCurrency must be supplied as a decimal and a three-letter code');
    }
    if (integration && r.originalCurrency?.trim() && originalAmountMinor === undefined) fail('BAD_ORIGINAL_AMOUNT', 'originalCurrency needs originalAmount');
    entry.total += Number.isFinite(amount) ? amount! : 0; entry.expenses += 1;
    expenses.set(transaction, { payload: r, location, inputHash, value: {
      source: 'expensify', transactionId: transaction, report, employee: r.accountEmail.trim().toLowerCase(), date, merchant: r.merchant.trim(), amountMinor: Number.isFinite(amount) ? amount : null, currency,
      category: (r.category ?? '').trim(), glCode: (r.categoryGlCode ?? '').trim(), tag: (r.tag ?? '').trim(), comment: integration ? r.comment ?? '' : (r.comment ?? '').trim(),
      reimbursable: yes(r.reimbursable), billable: yes(r.billable), distance: yes(r.isDistance) ? { count: (r['units.count'] ?? '').trim(), rate: (r['units.rate'] ?? '').trim() } : null,
      receipt: { id: (r.receiptID ?? '').trim(), filename: (r.receiptFilename ?? '').trim(), url: (r['receiptObject.url'] ?? '').trim(), ...(receipt ? { name: receipt.name, sha256: sha256(receipt.bytes), size: receipt.bytes.length, mediaType: receipt.media } : {}) },
      mappedStatus: mapping.statuses[status] ?? null,
      ...(integration ? {
        ...(originalAmountMinor === undefined ? {} : { originalAmountMinor: Number.isFinite(originalAmountMinor) ? originalAmountMinor : null, originalCurrency: r.originalCurrency }),
        ...(r.currencyConversionRate?.trim() ? { currencyConversionRate: r.currencyConversionRate } : {}),
        ...(r.inserted?.trim() ? { inserted: r.inserted } : {}),
      } : {}),
    } });
  });
  const records: SourceRecord[] = [];
  for (const [id, report] of reports) {
    if (integration && signedMinor(report.head.reportTotal) !== report.total) {
      diagnostics.push({ severity: 'error', code: 'REPORT_TOTAL', kind: 'report', sourceId: id, location: report.location,
        message: `Report ${id} does not reconcile to the exported report total` });
    }
    records.push({ namespace: NAMESPACE, kind: 'report', sourceId: id, payload: report.head, payloadHash: sha256(canonicalJson(report.head)), artifactHash, location: report.location });
  }
  for (const [id, expense] of expenses) records.push({ namespace: NAMESPACE, kind: 'expense', sourceId: id, payload: expense.payload, payloadHash: sha256(canonicalJson(expense.payload)), artifactHash, location: expense.location });
  for (const name of receipts.keys()) if (!used.has(name)) diagnostics.push({ severity: 'warning', code: 'UNUSED_RECEIPT', kind: 'receiptFile', sourceId: name, message: referencedFiles.has(name)
    ? `Receipt ${name} is named by distinct receipts and is not imported`
    : `Receipt ${name} is not named by an expense and is not imported` });
  const blocked = diagnostics.some(d => d.severity === 'error');
  const values = new Map<string, Data>();
  for (const [id, report] of reports) values.set('report:' + id, { source: 'expensify', reportId: id, name: report.head.reportName, employee: report.head.accountEmail.toLowerCase(), manager: report.head.managerEmail.toLowerCase(), sourceStatus: report.head.status, status: mapping.statuses[report.head.status] ?? null, submitted: report.head.submitted, approved: report.head.approved, reimbursed: report.head.reimbursed, totalMinor: report.total, expenses: report.expenses, currency, ...(integration ? { policyId: report.head.policyID, displayStatus: report.head.displayStatus } : {}) });
  for (const [id, expense] of expenses) values.set('expense:' + id, expense.value);
  const source: SourceBundle = { diagnostics, artifacts: [{ name, sha256: artifactHash, size: bytes.length, original: withholdOriginal ? { status: 'unavailable', reason: 'credentials-removed' } : { status: 'available', base64: Buffer.from(bytes).toString('base64') } }, ...[...receipts.values()].filter(r => used.has(r.name)).map(r => ({ name: r.name, sha256: sha256(r.bytes), size: r.bytes.length, original: { status: 'available' as const, base64: Buffer.from(r.bytes).toString('base64') } }))], records };
  const importMapping: ImportMapping = {
    version: sha256(canonicalJson({ kit: integration ? 'expensify-integration-server-v1' : 'expensify-report-template-v1', date: mapping.date, statuses: mapping.statuses, currency, ...integration ? {} : { receipts: [...receipts.values()].filter(r => used.has(r.name)).map(r => ({ name: r.name, sha256: sha256(r.bytes) })) } })),
    map: record => blocked ? { effects: [], rejection: 'Resolve the file errors before importing' } : { effects: [{ targetKind: record.kind, targetId: `expensify:${record.kind}:${record.sourceId}`, value: values.get(`${record.kind}:${record.sourceId}`)! }] },
  };
  const sourceReports = new Set(rows.map(r => r.reportID.trim()).filter(Boolean)).size;
  const count = (input: number, moved: number) => ({ input, carried: blocked ? 0 : moved, notCarried: input - (blocked ? 0 : moved) });
  const reconciliation = {
    reports: count(sourceReports, reports.size),
    expenses: count(integration ? rows.filter(row => row.recordType !== 'report').length : rows.length, expenses.size),
    receiptReferences: count(referenceCount, carriedReferences),
    receiptFiles: count(receipts.size, used.size),
  };
  return { source, mapping: importMapping, summary: { ...(integration ? { reconciliation, diagnostics } : {}), receipts: used.size, reports: reports.size, expenses: expenses.size, totalMinor: [...reports.values()].reduce((n, r) => n + r.total, 0), statuses: [...statuses], unmappedStatuses: [...statuses].filter(s => !HISTORY_STATUSES.includes(mapping.statuses[s])), errors: diagnostics.filter(d => d.severity === 'error').map(d => d.message), warnings: diagnostics.filter(d => d.severity === 'warning').map(d => d.message) } };
}
