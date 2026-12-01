import { Fault } from '../types';
import { tripDates } from '../per-diem';
import { htmlText, type MailReceiptMessage } from './mail-content';

export type TravelPerkTrip = { reference: string; destination: string; from: string; to: string };

/** Read explicit fields from an inline confirmation. The envelope sender still controls assignment. */
export function travelPerkTrip(message: MailReceiptMessage): TravelPerkTrip | null {
  const subject = message.subject ?? '';
  if (!/\b(?:confirm(?:ed|ation)|booked)\b/i.test(subject)) return null;
  const origins = [message.text, message.html ? htmlText(message.html) : null].filter((body): body is string => Boolean(body));
  for (const body of origins) {
    const lines = body.split(/\r?\n/).map(line => line.replace(/^\s*(?:>\s*)*/, '').replace(/\s*\|\s*$/, '').replace(/\s+\|\s+/g, ': ').trim());
    const forwardedFrom = lines.findIndex(line => /^from:.*@(?:travelperk|perk)\.com(?:[>\s]|$)/i.test(line));
    if (forwardedFrom < 0 && !/\btravelperk\b/i.test(subject)) continue;
    const fields = lines.slice(forwardedFrom + 1).join('\n');
    const field = (labels: string) => {
      const values = new Set([...fields.matchAll(new RegExp(`^(?:${labels})(?: *: *| *\\n *)([^\\n]+)$`, 'gim'))].map(match => match[1].trim()));
      return values.size === 1 ? [...values][0] : '';
    };
    const reference = field('trip[ -]id').toUpperCase();
    const destination = field('destination|trip destination').replace(/\s+/g, ' ');
    const range = /^(\d{4}-\d{2}-\d{2})\s*(?:[–—-]|to)\s*(\d{4}-\d{2}-\d{2})$/i.exec(field('trip dates'));
    const from = field('trip start(?: date)?|start date') || range?.[1];
    const to = field('trip end(?: date)?|end date') || range?.[2];
    if (!/^[A-Z0-9][A-Z0-9-]{2,79}$/.test(reference) || !/^[\p{L}][\p{L}\p{M} .,'’()-]{1,119}$/u.test(destination) || !from || !to) continue;
    try { tripDates(from, to); }
    catch (error) { if (error instanceof Fault || error instanceof RangeError) continue; throw error; }
    return { reference, destination, from, to };
  }
  return null;
}
