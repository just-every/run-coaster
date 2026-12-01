import { Fault } from '../types';
import { tripDates } from '../per-diem';
import { htmlText, type MailReceiptMessage } from './mail-content';

export type TravelPerkTrip = { reference: string; destination: string; from: string; to: string };

/** Missing fields can fall back to the date range. Conflicting fields cannot. */
function field(lines: string[], labels: string): string | undefined | null {
  const label = new RegExp(`^(?:${labels})(?:\\s*:\\s*(.*))?$`, 'i');
  const values = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const match = label.exec(line);
    if (!match) continue;
    const value = (match[1] || lines[index + 1] || '').replace(/\s+/g, ' ').trim();
    values.add(value);
  }
  return values.size > 1 ? null : values.values().next().value;
}

/** Read explicit fields from an inline confirmation. The envelope sender still controls assignment. */
export function travelPerkTrip(message: MailReceiptMessage): TravelPerkTrip | null {
  const subject = message.subject ?? '';
  if (!/\b(?:confirm(?:ed|ation)|booked)\b/i.test(subject)) return null;
  const origins = [message.text, message.html ? htmlText(message.html) : null].filter((body): body is string => Boolean(body));
  let trip: TravelPerkTrip | null = null;
  for (const body of origins) {
    const lines = body.split(/\r?\n/).map(line => line.replace(/^\s*(?:>\s*)*/, '').replace(/\s*\|\s*$/, '').replace(/\s+\|\s+/g, ': ').trim()).filter(Boolean);
    const forwardedFrom = lines.findIndex(line => /^from:.*@(?:travelperk|perk)\.com(?:[>\s]|$)/i.test(line));
    if (forwardedFrom < 0) continue;
    const fields = lines.slice(forwardedFrom + 1);
    const [rawId, destination, start, end, dates] = ['trip[ -]id', '(?:trip )?destination', '(?:trip )?start date|trip start',
      '(?:trip )?end date|trip end', 'trip dates'].map(labels => field(fields, labels));
    if ([rawId, destination, start, end, dates].includes(null)) return null;
    const reference = rawId?.toUpperCase();
    if (!reference || !/^[A-Z0-9][A-Z0-9-]{2,79}$/.test(reference)
      || !destination || !/^[\p{L}][\p{L}\p{M} .,'’()-]{1,119}$/u.test(destination)) continue;
    const range = /^(\d{4}-\d{2}-\d{2})\s*(?:[–—-]|to)\s*(\d{4}-\d{2}-\d{2})$/i.exec(dates ?? '');
    if (dates !== undefined && (!range || (start && start !== range[1]) || (end && end !== range[2]))) return null;
    const from = start ?? range?.[1], to = end ?? range?.[2];
    if (!from || !to) continue;
    try { tripDates(from, to); }
    catch (error) { if (error instanceof Fault || error instanceof RangeError) return null; throw error; }
    if (trip && (trip.reference !== reference || trip.destination.toLowerCase() !== destination.toLowerCase() || trip.from !== from || trip.to !== to)) return null;
    trip = { reference, destination, from, to };
  }
  return trip;
}
