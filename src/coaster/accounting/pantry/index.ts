import type { Bindings } from '../../../auth.server';
import { event } from '../../events';
import { can, needRow, rowAuthority, type Row } from '../../permissions';
import { seal } from '../../public-api/crypto';
import { all, commit, sha256Hex, type Sql } from '../../session';
import { requireThat, text, type Actor, type Data } from '../../types';
import { pantryOrigin, pantryRequest } from './network';

export type Connection = { origin: string; token_sealed: string | null; version: number };
export const connection = (db: D1Database) => db.prepare('SELECT origin,token_sealed,version FROM c_pantry_connection WHERE id=1').first<Connection>();
export const connectionState = (version: number): Sql => ({
  sql: 'COALESCE((SELECT version FROM c_pantry_connection WHERE id=1),0)=?', params: [version],
});
export const tokenContext = (origin: string) => 'pantry:' + origin;

function nativeAuthority(actor: Actor, row: Row) {
  requireThat(actor.kind === 'person' && !actor.delegate && !actor.publicCredential, 'Use your own native Coaster session', 403);
  needRow(actor, row);
  return rowAuthority(actor, row);
}

export async function pantryStatus(db: D1Database, actor: Actor) {
  nativeAuthority(actor, can(actor, 'connections') ? 'connections' : 'sync');
  const [linked, mappings, cards, postings] = await Promise.all([
    connection(db),
    db.prepare('SELECT kind,source,account_id FROM c_pantry_mappings ORDER BY kind,source').all(),
    db.prepare("SELECT id,issuer,last4 FROM c_cards ORDER BY issuer,last4").all(),
    db.prepare(`SELECT p.charge_id,p.claim_id,p.journal_id,p.document_id,p.posted_at,p.last_error,c.number
      FROM c_pantry_postings p LEFT JOIN c_claims c ON c.id=p.claim_id ORDER BY p.posted_at IS NULL DESC,p.attempted_at DESC,p.charge_id LIMIT 30`).all(),
  ]);
  return { connected: !!linked?.token_sealed, origin: linked?.origin, version: linked?.version ?? 0,
    mappings: mappings.results, cards: cards.results, postings: postings.results };
}

export async function connectPantry(env: Bindings, actor: Actor, b: Data) {
  const auth = nativeAuthority(actor, 'connections'), db = env.DB;
  requireThat(b.consent === true, 'Confirm sending approved card purchases and receipts to this Pantry company');
  const linked = await connection(db);
  requireThat(b.version === (linked?.version ?? 0), 'Pantry settings changed; reload', 409);
  const origin = pantryOrigin(env, b.origin), token = text(b.credential, 'Pantry integration credential', 512);
  requireThat(/^[!-~]+$/.test(token), 'Enter a valid Pantry integration credential');
  requireThat(!linked || linked.origin === origin, 'Reconnect the same Pantry installation to preserve posting identities', 409);
  const hash = await sha256Hex(token);
  const sameCredential: Sql = { sql: 'NOT EXISTS(SELECT 1 FROM c_pantry_postings WHERE posted_at IS NULL AND credential_hash<>?)', params: [hash] };
  requireThat(await db.prepare(`SELECT 1 WHERE (${auth.sql}) AND (${sameCredential.sql})`).bind(...auth.params, ...sameCredential.params).first(),
    'Connection authority changed or an outstanding posting needs its original Pantry credential', 409);
  const state = await pantryRequest(origin, token, 'state') as { accounts?: unknown } | null;
  requireThat(Array.isArray(state?.accounts), 'This URL did not return the Pantry accounts catalog', 502);
  const sealed = await seal(env.SESSION_SECRET, tokenContext(origin), token);
  await commit(db, all(auth, connectionState(b.version), sameCredential), [
    db.prepare(`INSERT INTO c_pantry_connection(id,origin,token_sealed,version) VALUES(1,?,?,1)
      ON CONFLICT(id) DO UPDATE SET token_sealed=excluded.token_sealed,version=version+1`).bind(origin, sealed),
    event(db, actor, 'pantry-connected', {}, { origin }),
  ]);
  return pantryStatus(db, actor);
}

export async function disconnectPantry(db: D1Database, actor: Actor, b: Data) {
  const auth = nativeAuthority(actor, 'connections'), linked = await connection(db);
  requireThat(linked?.token_sealed && b.version === linked.version && b.consent === true, 'Review the current connection and confirm disconnect', 409);
  await commit(db, all(auth, connectionState(linked.version)), [
    db.prepare('UPDATE c_pantry_connection SET token_sealed=NULL,version=version+1 WHERE id=1'),
    event(db, actor, 'pantry-disconnected', {}, { origin: linked.origin }),
  ]);
  return pantryStatus(db, actor);
}

export async function mapPantry(db: D1Database, actor: Actor, b: Data) {
  const auth = nativeAuthority(actor, 'sync'), linked = await connection(db);
  requireThat(linked?.token_sealed && b.version === linked.version, 'Connect Pantry or reload the current mapping', 409);
  requireThat(b.kind === 'expense' || b.kind === 'card', 'Choose an expense code or a company card');
  const source = text(b.source, b.kind === 'expense' ? 'Coaster account code' : 'Coaster card', 100);
  const account = text(b.accountId, 'Pantry account ID', 200);
  const guards = b.kind === 'card' ? [{ sql: "EXISTS(SELECT 1 FROM c_cards WHERE id=?)", params: [source] }] : [];
  await commit(db, all(auth, connectionState(linked.version), ...guards), [
    db.prepare('INSERT INTO c_pantry_mappings(kind,source,account_id) VALUES(?,?,?) ON CONFLICT(kind,source) DO UPDATE SET account_id=excluded.account_id').bind(b.kind, source, account),
    db.prepare('UPDATE c_pantry_connection SET version=version+1 WHERE id=1'),
    event(db, actor, 'pantry-account-mapped', {}, { kind: b.kind, source, account }),
  ]);
  return pantryStatus(db, actor);
}
