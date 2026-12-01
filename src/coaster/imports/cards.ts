import { canonicalJson, sha256, type Diagnostic, type ImportMapping, type SourceBundle, type SourceRecord } from '../../modules/import-kit/src/d1/index';
import { parseCsv } from './csv';
import { SAGE_EXPENSE_PROFILE } from './sage';
import { refuseConcurFinancialData } from './concur-custody';
import { day, DATE_FORMATS, minor } from './expensify';
import { receiptBytes } from '../claims';
import { Fault, requireThat, type Data } from '../types';
import type { FxConversion, FxResolver } from '../fx';
import { NEXONIA_HISTORY_COLUMNS, NEXONIA_SOURCE, checkNexoniaFinancialData, nexoniaAmount, nexoniaDay } from './nexonia';

type Profile = { label: string; id: string; date: string; employee: string; merchant: string; amount: string; currency: string; memo: string; category: string; gl?: string; receipt?: string; report?: string; approver?: string; status?: string };

/** Card transactions from Ramp, Brex and Navan CSV exports come in as read-only history with their receipts and coding
 * (MOVE-004). Each profile names the columns that tool's transaction export uses (IMPORTING.md); the fixtures are
 * synthetic, and no call is made to any of them. */
export const CARD_SOURCES = {
  ramp: { label: 'Ramp', id: 'Transaction ID', date: 'Transaction Date', employee: 'User Email', merchant: 'Merchant Name', amount: 'Amount', currency: 'Currency', memo: 'Memo', category: 'Ramp Category', gl: 'Accounting Category', receipt: 'Receipt File' },
  brex: { label: 'Brex', id: 'Transaction ID', date: 'Posted Date', employee: 'Card Member Email', merchant: 'Merchant', amount: 'Amount', currency: 'Currency', memo: 'Memo', category: 'Category', gl: 'GL Account', receipt: 'Receipt File' },
  navan: { label: 'Navan', id: 'Transaction ID', date: 'Transaction Date', employee: 'Employee Email', merchant: 'Merchant', amount: 'Amount', currency: 'Currency', memo: 'Description', category: 'Expense Type', gl: 'GL Code', receipt: 'Receipt File' },
} as const satisfies Record<string, Profile>;
/** Expense lines from Emburse's Certify, Chrome River and Abacus report exports, with their report and approver, come in
 * the same way (MOVE-003). */
export const EMBURSE_SOURCES = {
  certify: { label: 'Certify', id: 'Expense ID', report: 'Report ID', date: 'Expense Date', employee: 'Employee Email', approver: 'Approver Email', merchant: 'Vendor', amount: 'Amount', currency: 'Currency', memo: 'Description', category: 'Category', gl: 'GL Code', receipt: 'Receipt File' },
  chromeriver: { label: 'Chrome River', id: 'Line Item ID', report: 'Report ID', date: 'Transaction Date', employee: 'Employee Email', approver: 'Approver Email', merchant: 'Merchant', amount: 'Amount', currency: 'Currency', memo: 'Business Purpose', category: 'Expense Type', gl: 'GL Account', receipt: 'Receipt File' },
  abacus: { label: 'Abacus', id: 'Expense ID', report: 'Report ID', date: 'Date', employee: 'User Email', approver: 'Approver Email', merchant: 'Merchant', amount: 'Amount', currency: 'Currency', memo: 'Description', category: 'Category', gl: 'GL Code', receipt: 'Receipt File' },
  nexonia: NEXONIA_SOURCE,
} as const satisfies Record<string, Profile>;
const EXPENSE_SOURCES = { ...EMBURSE_SOURCES, sage: SAGE_EXPENSE_PROFILE };
export const HISTORY_SOURCES: Record<string, Profile> = { ...CARD_SOURCES, ...EXPENSE_SOURCES };
export type CardSource = keyof typeof CARD_SOURCES | keyof typeof EXPENSE_SOURCES;
const REQUIRED = ['id', 'date', 'employee', 'merchant', 'amount', 'currency'] as const;
const OPTIONAL = ['memo', 'category', 'gl', 'receipt', 'report', 'approver', 'status'] as const;

/** Plan input for import-kit: one record per charge, the export and each receipt file kept as originals; diagnostics
 * that block commit. Refunds and credits come in as negative amounts. */
export async function cardSource(source: CardSource, raw: unknown, filename: unknown, config: unknown, files: unknown, currency: string, fx?: FxResolver) {
  const profile = HISTORY_SOURCES[source], card = source in CARD_SOURCES, nexonia = source === 'nexonia', noun = card ? 'card charge' : 'expense';
  requireThat(typeof raw === 'string' && raw.length > 0 && raw.length <= 2_000_000, `Choose the ${profile.label} CSV (at most 2 MB)`);
  const name = typeof filename === 'string' && filename.trim() ? filename.trim().slice(0, 200) : `${source}.csv`;
  const date = (config as Data)?.date ?? (nexonia ? 'MM/DD/YYYY' : undefined);
  requireThat(DATE_FORMATS.includes(date), 'Choose how the CSV writes dates');
  requireThat(files === undefined || (Array.isArray(files) && files.length <= 50), 'Add at most 50 receipt files per import');
  if (nexonia) requireThat(!((files as Data[] | undefined)?.length), 'Nexonia Expenses CSVs contain expense history only. Remove the receipt files.');
  const receipts = new Map<string, { name: string; media: string; bytes: Uint8Array; sha: string }>();
  for (const f of (files ?? []) as Data[]) {
    let parsed: ReturnType<typeof receiptBytes>;
    try { parsed = receiptBytes(f); } catch (e) { throw new Fault(400, `${f?.name ?? 'A receipt file'}: ${(e as Error).message}`); }
    requireThat(!receipts.has(parsed.name), `Receipt file ${parsed.name} is there twice`);
    receipts.set(parsed.name, { name: parsed.name, media: parsed.media!, bytes: parsed.bytes, sha: sha256(parsed.bytes) });
  }
  const { headers, rows } = parseCsv(raw);
  const required = nexonia ? [...REQUIRED.filter(k => k !== 'merchant').map(k => profile[k]), NEXONIA_SOURCE.report] : REQUIRED.map(k => profile[k]);
  const missing = required.filter(h => !headers.includes(h));
  requireThat(!missing.length, `The ${profile.label} CSV is missing required columns: ${missing.join(', ')}`);
  requireThat(rows.length <= 2000, `Import at most 2,000 ${noun}s per file`);
  if (nexonia) {
    requireThat(rows.length > 0, 'The Nexonia CSV has no expense rows');
    checkNexoniaFinancialData(headers, rows, name);
  }
  const bytes = new TextEncoder().encode(raw), artifactHash = sha256(bytes), known = new Set<string>([...REQUIRED, ...OPTIONAL].flatMap(k => profile[k] ?? []));
  if (nexonia) {
    requireThat(bytes.length <= 2_000_000, 'Choose a Nexonia CSV of at most 2 MB');
    for (const column of Object.values(NEXONIA_HISTORY_COLUMNS)) known.add(column);
  }
  if (source === 'sage') {
    requireThat(bytes.length <= 2_000_000, 'Choose the Sage Expense Management CSV (at most 2 MB)');
    requireThat(rows.length > 0, 'The Sage Expense Management CSV has no expenses');
    refuseConcurFinancialData(rows.map(r => headers.map(h => r[h])), headers, false);
  }
  const diagnostics: Diagnostic[] = [], charges = new Map<string, Data>(), used = new Set<string>(), credits: string[] = [];
  const ignored = headers.filter(h => !known.has(h));
  if (ignored.length) diagnostics.push({ severity: 'warning', code: 'IGNORED_COLUMNS', message: `Columns kept in the original file but not mapped: ${ignored.join(', ')}` });
  for (const [index, r] of rows.entries()) {
    const location = { artifact: name, row: index + 2 }, id = r[profile.id].trim(), at = (col: string | undefined) => (col ? r[col] ?? '' : '').trim();
    const fail = (code: string, message: string) => diagnostics.push({ severity: 'error', code, message: `Row ${index + 2}: ${message}`, kind: 'expense', sourceId: id, location });
    if (!id) { fail('MISSING_TRANSACTION', `${profile.id} is empty`); continue; }
    const prior = charges.get(id);
    if (prior) {
      if (nexonia && canonicalJson(prior.payload) === canonicalJson(r)) diagnostics.push({ severity: 'warning', code: 'REPEATED_ROW', message: `Row ${index + 2}: repeated Nexonia expense ${id} was skipped`, location });
      else fail('DUPLICATE_TRANSACTION', `${profile.id} ${id} appears twice`);
      continue;
    }
    const amountText = at(profile.amount), parsedAmount = nexonia ? nexoniaAmount(amountText) : amountText;
    // A refund or credit comes in as negative-amount history, so a later feed can match it as well.
    const credit = parsedAmount.startsWith('-'), magnitude = minor(credit ? parsedAmount.slice(1) : parsedAmount), amount = magnitude === null ? null : credit ? -magnitude : magnitude;
    if (credit) credits.push(id);
    const when = (nexonia ? nexoniaDay : day)(at(profile.date), date), employee = at(profile.employee).toLowerCase(), file = at(profile.receipt);
    if (nexonia && !at(profile.report)) fail('MISSING_REPORT', `${NEXONIA_SOURCE.report} is empty`);
    if (!when) fail('BAD_DATE', `${profile.date} "${at(profile.date)}" is not a ${date} date`);
    const validAmount = amount !== null && (amount !== 0 || source === 'sage');
    if (!validAmount) fail('BAD_AMOUNT', `${profile.amount} "${amountText}" must be an amount like 12.50 (a refund or credit like -12.50)`);
    const originalCurrency = at(profile.currency).toUpperCase();
    let conversion: FxConversion | undefined;
    if (fx && when && validAmount) {
      try { conversion = await fx(amount, originalCurrency, when); }
      catch (error) { fail('FX_CONVERSION', (error as Error).message); }
    } else if (originalCurrency !== currency) fail('OTHER_CURRENCY', `currency ${at(profile.currency)} is not this business's ${currency}`);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(employee)) fail('BAD_EMPLOYEE', `${profile.employee} "${employee}" is not an email address`);
    const approver = at(profile.approver).toLowerCase();
    if (approver && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(approver)) fail('BAD_APPROVER', `${profile.approver} "${approver}" is not an email address`);
    const receipt = file ? receipts.get(file) : undefined;
    if (file && !receipt) fail('MISSING_RECEIPT', `receipt ${file} was not added`);
    if (receipt) used.add(file);
    charges.set(id, { payload: r, location, value: {
      source, label: `${profile.label} ${noun} ${id}`, transactionId: id, employee, date: when, merchant: at(profile.merchant), amountMinor: conversion?.amount_minor ?? amount, currency,
      originalAmount: amountText, originalCurrency, ...conversion,
      memo: at(profile.memo), category: at(profile.category), glCode: at(profile.gl), ...(card ? { card: true } : { ...(source in EMBURSE_SOURCES ? { emburse: true } : {}), report: at(profile.report), approver }),
      ...(profile.status ? { status: at(profile.status) } : {}),
      ...(nexonia ? Object.fromEntries(Object.entries(NEXONIA_HISTORY_COLUMNS).map(([key, col]) => [key, at(col)])) : {}),
      receipt: receipt ? { name: receipt.name, sha256: receipt.sha, size: receipt.bytes.length, mediaType: receipt.media } : null,
    } });
  }
  for (const file of receipts.keys()) if (!used.has(file)) diagnostics.push({ severity: 'warning', code: 'UNUSED_RECEIPT', message: `Receipt file ${file} is not named by any charge and is not imported` });
  const records: SourceRecord[] = [...charges].map(([id, c]) => ({ namespace: source, kind: 'expense', sourceId: id, payload: c.payload, payloadHash: sha256(canonicalJson(c.payload)), artifactHash, location: c.location }));
  const blocked = diagnostics.some(d => d.severity === 'error');
  const original = (b: Uint8Array) => ({ status: 'available' as const, base64: btoa(Array.from(b, x => String.fromCharCode(x)).join('')) });
  const kept = [...receipts.values()].filter(r => used.has(r.name));
  const bundle: SourceBundle = { diagnostics, records, artifacts: [{ name, sha256: artifactHash, size: bytes.length, original: original(bytes) }, ...kept.map(r => ({ name: r.name, sha256: r.sha, size: r.bytes.length, original: original(r.bytes) }))] };
  const mapping: ImportMapping = {
    // Overlapping Nexonia and Sage exports share the mapping version for their profile. Import-kit
    // still verifies each row's source and mapped-effect hashes before reuse.
    version: sha256(canonicalJson(nexonia || source === 'sage' ? { kit: `${source}-expenses-v1`, date, currency }
      : { kit: `${source}-transactions-v2`, date, currency, values: [...charges].map(([id, c]) => ({ id, value: c.value })) })),
    map: record => blocked ? { effects: [], rejection: 'Resolve the file errors before importing' } : { effects: [{ targetKind: 'expense', targetId: `${source}:expense:${record.sourceId}`, value: charges.get(record.sourceId)!.value }] },
  };
  const values = [...charges.values()].map(c => c.value);
  return { source: bundle, mapping, summary: { charges: charges.size, totalMinor: values.reduce((n, v) => n + (v.amountMinor ?? 0), 0), receipts: values.filter(v => v.receipt).length, credits, errors: diagnostics.filter(d => d.severity === 'error').map(d => d.message), warnings: diagnostics.filter(d => d.severity === 'warning').map(d => d.message) } };
}
