import { decimal } from '../../types';
import { extractPdfText, type PdfText } from './pdf-evidence';
import { FIELD_NAMES, LOCAL_FOLIO_METHOD, type FieldValue, type Fields, type ReadField } from './model';
import { cleanReceiptText, flag, reconcile, scalar } from './normalize';

const folioHeading = /^(?:(?:hotel|guest|room|departure|final)\s+)?folio(?:\s+(?:no\.?|number|statement)|\s*[#:]|\s*$)/i;
const propertyName = /\b(?:hotel|resort|inn|suites|lodge|motel)\b/i;
const dateLabel = /^(folio date|receipt date|invoice date|check[ -]?out(?: date)?|depart(?:ure)?(?: date)?|date)(?:\s*:\s*|\s+)(.+)$/i;
const chargeDate = /^(?:\d{4}-\d\d-\d\d|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|[A-Za-z]{3,9}\.? \d{1,2}(?:,? \d{4})?)\s+/;
const money = /^(.*?)\s*[:\s]\s*(\()?\s*([-−])?\s*(?:(US\$|CA\$|C\$|A\$|[$€£]|[A-Z]{3})\s*)?((?:\d{1,3}(?:,\d{3})+|\d{1,8})\.\d{2})(?:\s+([A-Z]{3}))?\s*(\))?$/;
const roomCharge = /^(?:(?:nightly )?room(?: (?:charge|rate|rent|revenue|accommodation)s?)?|accommodation(?: charges?)?)$/i;
const taxCharge = /^(?:(?:lodging|room|occupancy|hotel|sales|city|state|tourism|local|county|accommodation) )?tax(?:es)?$/i;
const roomTotal = /^(?:total room(?: charges?| revenue)?|room(?: charges?)? total|room subtotal|total lodging(?: charges?)?)$/i;
const taxTotal = /^(?:total (?:(?:lodging|room|occupancy|sales) )?tax(?:es)?|(?:(?:lodging|room|occupancy|sales) )?tax(?:es)? total)$/i;
const stayTotal = /^(?:(?:grand|folio|stay|invoice|final) total|total(?: (?:charges|amount))?)$/i;
const balance = /^(?:folio )?balance(?: due)?$/i;
const currencies = new Set(Intl.supportedValuesOf('currency'));
const prefixes: Record<string,string> = { 'US$':'USD', 'CA$':'CAD', 'C$':'CAD', 'A$':'AUD', '€':'EUR', '£':'GBP' };
const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];

/** Rejoin label and amount columns on the same baseline, keeping each row on its actual page. */
function rowsByPage(items: PdfText[]): PdfText[] {
  const lines: PdfText[][] = [];
  const middle = (item: PdfText) => item.region.y + item.region.height / 2;
  for (const item of [...items].sort((a,b) => a.region.page - b.region.page || middle(a) - middle(b))) {
    const line = lines.at(-1);
    if (line && line[0].region.page === item.region.page && Math.abs(middle(line[0]) - middle(item)) <= 0.004) line.push(item);
    else lines.push([item]);
  }
  return lines.map(line => {
    line.sort((a,b) => a.region.x - b.region.x);
    const x = line[0].region.x, y = Math.min(...line.map(item => item.region.y));
    const right = Math.max(...line.map(item => item.region.x + item.region.width));
    const bottom = Math.max(...line.map(item => item.region.y + item.region.height));
    return { text: line.map(item => item.text.trim()).join(' ').replace(/\s+/g,' '), region: { page: line[0].region.page, x, y, width: right - x, height: bottom - y } };
  });
}

function pricedLine(row: PdfText) {
  const match = row.text.replace(chargeDate, '').match(money);
  if (!match) return [];
  const [, label, open, minus, prefix, digits, suffix, close] = match;
  if (Boolean(open) !== Boolean(close)) return [];
  const [major, cents] = digits.replaceAll(',', '').split('.');
  if (major.length > 8) return [];
  const minor = (Number(major) * 100 + Number(cents)) * (open || minus ? -1 : 1);
  const codes = [prefixes[prefix] ?? prefix, suffix].filter(code => currencies.has(code));
  return [{ row, label: label.trim(), minor, codes }];
}

type PricedLine = ReturnType<typeof pricedLine>[number];

function component(lines: PricedLine[], detail: RegExp, summary: RegExp) {
  const charges = lines.filter(line => detail.test(line.label));
  const totals = lines.filter(line => summary.test(line.label));
  const printed = new Set(totals.map(line => line.minor));
  const summed = charges.reduce((sum, line) => sum + line.minor, 0);
  const minor = totals[0]?.minor ?? summed;
  const valid = (charges.length > 0 || totals.length > 0) && minor >= 0 && minor < 10_000_000_000
    && printed.size <= 1 && (!totals.length || !charges.length || minor === summed) && charges.every(line => line.minor >= 0);
  return { charges, minor: valid ? minor : null, rows: [...charges, ...totals].map(line => line.row) };
}

function evidence(rows: PdfText[]) {
  return rows.slice(0, 20).map(row => ({ ...row.region, text: cleanReceiptText(row.text).slice(0, 200) }));
}

function field(value: FieldValue, rows: PdfText[], reason = ''): ReadField {
  return { value, confidence: value === null ? 0 : 1, regions: evidence(rows), review: Boolean(reason), reasons: reason ? [reason] : [], source: 'reader' };
}

function folioDate(value: string) {
  value = value.replace(/^(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?),?\s+/i, '');
  const numeric = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (numeric) {
    const [, a, b, year] = numeric;
    if (Number(a) <= 12 && Number(b) <= 12 && Number(a) !== Number(b)) return null;
    const [month, day] = Number(a) > 12 ? [b,a] : [a,b];
    value = [year, month.padStart(2,'0'), day.padStart(2,'0')].join('-');
  }
  const monthFirst = value.match(/^([A-Za-z]+) (\d{1,2}),? (\d{4})$/);
  const dayFirst = value.match(/^(\d{1,2}) ([A-Za-z]+) (\d{4})$/);
  if (monthFirst || dayFirst) {
    const [month, day, year] = monthFirst ? monthFirst.slice(1) : [dayFirst![2], dayFirst![1], dayFirst![3]];
    const name = month.toLowerCase();
    const number = months.findIndex(known => known === name || known.slice(0,3) === name) + 1;
    value = [year, String(number).padStart(2,'0'), day.padStart(2,'0')].join('-');
  }
  try { return scalar('date', value); } catch { return null; }
}

/** Only prefill a full-stay amount backed by a printed final charge and room/tax arithmetic. */
export async function readHotelFolio(bytes: Uint8Array) {
  const { pages, items } = await extractPdfText(bytes);
  const rows = rowsByPage(items);
  const headers = rows.filter(row => row.region.page === 1).slice(0, 10);
  const named = headers.flatMap(row => {
    const explicit = row.text.match(/^(?:hotel|property)\s*:\s*(.+)$/i)?.[1];
    const heading = row.text.length <= 160 && !folioHeading.test(row.text) && propertyName.test(row.text)
      && !/[:@\d]|\b(?:tax|charges?|statement|reservation)\b/i.test(row.text);
    return explicit || heading ? [{ row, name: cleanReceiptText(explicit ?? row.text).slice(0, 200).trimEnd() }] : [];
  });
  const folioIndex = headers.findIndex(row => folioHeading.test(row.text));
  if (!named.length && folioIndex === 1 && /^[\p{L}][\p{L} &’'.-]{1,159}$/u.test(headers[0].text)
    && !/\b(?:guest|invoice|statement|receipt|reservation)\b/i.test(headers[0].text)) {
    named.push({ row: headers[0], name: headers[0].text });
  }
  const priced = rows.flatMap(pricedLine);
  const room = component(priced, roomCharge, roomTotal);
  const tax = component(priced, taxCharge, taxTotal);
  if (folioIndex === -1 && !(named.length && room.rows.length && tax.rows.length)) return null;

  const fields = Object.fromEntries(FIELD_NAMES.map(name => [name, field(null, [])])) as Fields;
  const merchants = new Set(named.map(entry => entry.name.toLowerCase()));
  fields.merchant = field(merchants.size === 1 ? named[0].name : null, named.map(entry => entry.row), merchants.size === 1 ? '' : 'Confirm the hotel name');
  const dates = rows.flatMap(row => {
    const match = row.text.match(dateLabel);
    if (!match) return [];
    const priority = /^(folio|receipt|invoice)/i.test(match[1]) ? 0 : /^date$/i.test(match[1]) ? 2 : 1;
    return [{ row, priority, value: folioDate(match[2]) }];
  }).sort((a,b) => a.priority - b.priority);
  const relevantDates = dates.filter(date => date.priority === dates[0].priority);
  const date = relevantDates.every(entry => entry.value === relevantDates[0].value) ? relevantDates[0]?.value ?? null : null;
  fields.date = field(date, relevantDates.map(entry => entry.row), date ? '' : 'Confirm the folio or checkout date');

  const final = priced.filter(line => stayTotal.test(line.label));
  const balances = priced.filter(line => balance.test(line.label) && line.minor > 0);
  // A balance due can differ after payments. A bare balance may be another printed stay total.
  const candidates = final.length ? [...final, ...balances.filter(line => !/\bdue$/i.test(line.label))] : balances;
  const amounts = new Set(candidates.map(line => line.minor));
  const total = candidates[0]?.minor;
  const complete = new Set(rows.map(row => row.region.page)).size === pages;
  const printedCurrencies = rows.flatMap(row => {
    const code = row.text.match(/^currency(?:\s*:\s*|\s+)([A-Z]{3})$/i)?.[1]?.toUpperCase();
    return code && currencies.has(code) ? [{ row, code }] : [];
  });
  const relevantCharges = priced.filter(line => [roomCharge,taxCharge,roomTotal,taxTotal,stayTotal,balance].some(label => label.test(line.label)));
  const currency = new Set([...printedCurrencies.map(entry => entry.code), ...relevantCharges.flatMap(line => line.codes)]);
  fields.currency = field(currency.size === 1 ? [...currency][0] : null,
    [...printedCurrencies.map(entry => entry.row), ...relevantCharges.filter(line => line.codes.length).map(line => line.row)],
    currency.size > 1 ? 'The folio shows conflicting currencies' : currency.size === 0 ? 'Confirm the folio currency' : '');

  for (const [name, part] of [['subtotal', room], ['salesTax', tax]] as const) {
    fields[name] = field(complete && part.minor !== null && currency.size <= 1 ? decimal(part.minor) : null, part.rows,
      !complete ? 'Some pages have no readable text' : part.minor === null || currency.size > 1 ? 'Confirm the folio breakdown' : '');
  }
  if (fields.subtotal.value !== null) {
    const lines = room.charges.length ? room.charges : [{ minor: room.minor!, row: room.rows[0] }];
    if (lines.length <= 100) fields.lineItems = field(lines.map(line => ({
      description: 'Room charge', amount: decimal(line.minor), quantity: 1, confidence: 1, regions: evidence([line.row]),
    })), room.rows);
  }

  const reconciles = room.minor !== null && room.minor > 0 && tax.minor !== null && total === room.minor + tax.minor;
  const reason = !complete ? 'Some pages have no readable text'
    : currency.size > 1 ? 'The folio shows conflicting currencies'
    : amounts.size > 1 ? 'The folio shows conflicting stay totals'
    : !total || total <= 0 ? 'Confirm the final amount for the whole stay'
    : !reconciles ? 'The final amount does not reconcile with the room and lodging tax across the folio'
    : '';
  // Repeated totals must leave room for evidence of every distinct amount.
  const distinct = new Map<number, PdfText>();
  const repeated = [];
  for (const { minor, row } of candidates) {
    if (distinct.has(minor)) repeated.push(row);
    else distinct.set(minor, row);
  }
  fields.total = field(reason ? null : decimal(total), [...distinct.values(), ...repeated], reason);
  if (!reconciles && total > 0 && amounts.size === 1) {
    flag(fields, ['subtotal','salesTax','lineItems'], 'The breakdown does not reconcile with the printed stay total');
  }
  return { fields: reconcile(fields, [], LOCAL_FOLIO_METHOD), pages };
}
