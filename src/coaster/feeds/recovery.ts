import type { Bindings } from '../../auth.server';
import { parseCsv } from '../imports/csv';
import { all, commit } from '../session';
import { Fault, isoDate, requireThat, type Actor } from '../types';
import { feedDate, hasCalendar } from './calendar.mjs';
import { receiveDelivery } from './delivery';
import { coverageDates, deliveryPeriod, recordMiss, uncoveredState } from './health';
import { connectionAuthority, feed, feedState } from './model';
import { claimFeed, leaseState, pollFeed } from './poll';

function readCandidate(content: string) {
  try { return parseCsv(content); }
  catch (error) {
    if (!(error instanceof Fault)) throw error;
    // A malformed CSV cannot establish which date it belongs to.
    return null;
  }
}

export async function retryMissingDelivery(env: Bindings, actor: Actor, id: string, candidateDate: string, version: unknown) {
  const auth = connectionAuthority(actor), db = env.DB;
  const held = await feed(db, id);
  requireThat(held, 'Program feed not found', 404);
  requireThat(held.enabled && held.version === version, 'The program feed changed; reload before retrying', 409);
  requireThat(Number.isFinite(Date.parse(candidateDate + 'T00:00:00Z')), 'Delivery date must be a real date (YYYY-MM-DD)');
  const date = isoDate(candidateDate, 'Delivery date'), at = new Date();
  requireThat(hasCalendar(held) && date >= held.expected_from! && date <= feedDate(at, held.delivery_timezone!), 'Choose a missed delivery date for this feed', 409);
  const [day] = await coverageDates(db, held, date, date, at);
  if (day.status === 'covered') return { date, status: 'closed', importedCharges: 0 };
  requireThat(day.status === 'uncovered', 'Choose a missed delivery date for this feed', 409);
  const mapping = JSON.parse(held.mapping);
  requireThat(mapping.periodStart && mapping.periodEnd, 'Both delivery period columns must be mapped to retry a missed date', 409);
  const connected = feedState(id, held.version);
  const lease = await claimFeed(db, held, all(auth, connected), uncoveredState(held, date));
  const guard = () => all(auth, leaseState(held, lease));
  let importedCharges: number | null = null;
  try {
    const missed = await db.prepare("SELECT 1 FROM c_program_health WHERE feed_id=? AND delivery_date=? AND kind='missed'").bind(id, date).first();
    if (!missed) await recordMiss(db, held, date, day.deadline, at, guard());
    await pollFeed(env, held, guard, async file => {
      const csv = readCandidate(file.content);
      if (!csv || deliveryPeriod(held, csv.headers, csv.rows, at) !== date) return false;
      importedCharges = await receiveDelivery(db, held, file, guard(), at, { date, actor });
      return importedCharges !== null;
    }, at);
    return { date, status: importedCharges === null ? 'open' : 'closed', importedCharges: importedCharges ?? 0 };
  } finally {
    // Release only our lease, including after a session or role is revoked.
    await commit(db, connected, [
      db.prepare('UPDATE c_program_feeds SET lease_id=NULL,lease_until=0 WHERE id=? AND lease_id=?').bind(id, lease),
    ]).catch(error => {
      if (!(error instanceof Fault && error.status === 409)) throw error;
    });
  }
}
