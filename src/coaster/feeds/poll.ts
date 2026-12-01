import type { Bindings } from '../../auth.server';
import { all, commit, type Sql } from '../session';
import { requireThat, uid } from '../types';
import { feedState, permittedHost, type Feed } from './model';
import { unseal } from './sealing';
import { pullDeliveries, type Delivery } from './transport';

export function leaseState(f: Feed, id: string): Sql {
  return all(feedState(f.id, f.version), {
    sql: 'EXISTS(SELECT 1 FROM c_program_feeds WHERE id=? AND lease_id=? AND lease_until>?)',
    params: [f.id, id, Date.now()],
  });
}

export async function claimFeed(db: D1Database, f: Feed, authority: Sql, ...state: Sql[]) {
  const lease = uid();
  await commit(db, all(authority, {
    sql: 'EXISTS(SELECT 1 FROM c_program_feeds WHERE id=? AND lease_until<?)',
    params: [f.id, Date.now()],
  }, ...state), [
    db.prepare('UPDATE c_program_feeds SET lease_id=?,lease_until=? WHERE id=?').bind(lease, Date.now() + 90_000, f.id),
  ]);
  return lease;
}

export async function pollFeed(env: Bindings, f: Feed, guard: () => Sql, receive: (file: Delivery) => Promise<void | boolean>, at: Date) {
  requireThat(f.credentials_sealed, 'Connect the program feed again', 409);
  const credentials = await unseal(env, f.id, f.credentials_sealed);
  permittedHost(env, credentials.host);
  const authorized = async () => {
    const check = guard();
    requireThat(await env.DB.prepare(`SELECT 1 WHERE ${check.sql}`).bind(...check.params).first(), 'The program feed or your access changed; delivery stopped', 409);
  };
  const known = new Set((await env.DB.prepare('SELECT name FROM c_program_deliveries WHERE feed_id=?').bind(f.id).all<{ name: string }>()).results.map(row => row.name));
  const polledAt = at.toISOString();
  await pullDeliveries(credentials, authorized, receive, known, async () => {
    await commit(env.DB, guard(), [
      env.DB.prepare('UPDATE c_program_feeds SET last_success_at=? WHERE id=? AND (last_success_at IS NULL OR last_success_at<?)').bind(polledAt, f.id, polledAt),
    ]);
  });
}
