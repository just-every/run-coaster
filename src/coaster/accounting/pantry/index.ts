import type { Bindings } from '../../../auth.server';
import { event } from '../../events';
import { can, needRow, rowAuthority, type Row } from '../../permissions';
import { recentProviderSignIn } from '../../provider-step-up';
import { seal, unseal } from '../../public-api/crypto';
import { all, commit, sha256Hex, type Sql } from '../../session';
import { Fault, requireThat, text, type Actor, type Data } from '../../types';
import { pantryOrigin, pantryRequest } from './network';

export type Connection = { origin: string; currency: string; credential_hash: string | null; token_sealed: string | null; version: number };
export const connection = (db: D1Database) => db.prepare(`SELECT c.origin,c.currency,c.credential_hash,c.version,k.token_sealed
  FROM c_pantry_connection c LEFT JOIN c_pantry_credentials k ON k.id=c.id WHERE c.id=1`).first<Connection>();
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
    db.prepare('SELECT id,issuer,last4 FROM c_cards ORDER BY issuer,last4').all(),
    db.prepare(`SELECT p.charge_id,p.claim_id,p.revision,p.journal_id,p.document_id,p.posted_at,p.unapproved_at,p.reversal_id,p.last_error,c.number
      FROM c_pantry_postings p LEFT JOIN c_claims c ON c.id=p.claim_id
      ORDER BY p.last_error IS NOT NULL DESC,p.attempted_at DESC,p.charge_id,p.revision DESC LIMIT 30`).all(),
  ]);
  return { connected: !!linked?.token_sealed, origin: linked?.origin, version: linked?.version ?? 0,
    mappings: mappings.results, cards: cards.results, postings: postings.results };
}

export async function connectPantry(env: Bindings, actor: Actor, b: Data) {
  const auth = all(nativeAuthority(actor, 'connections'), await recentProviderSignIn(env, actor, 'connecting Pantry'));
  const db = env.DB;
  requireThat(b.consent === true, 'Confirm sending approved card purchases and receipts to this Pantry company');
  const linked = await connection(db);
  requireThat(b.version === (linked?.version ?? 0), 'Pantry settings changed; reload', 409);
  const currency = text(b.currency, 'Pantry company currency', 3);
  const businessCurrency: Sql = { sql: 'EXISTS(SELECT 1 FROM c_business WHERE currency=?)', params: [currency] };
  requireThat(await db.prepare(`SELECT 1 WHERE ${businessCurrency.sql}`).bind(currency).first(),
    'Confirm that the Pantry company uses the same currency as Coaster', 409);
  const origin = pantryOrigin(env, b.origin), token = text(b.credential, 'Pantry integration credential', 512);
  requireThat(/^[!-~]+$/.test(token), 'Enter a valid Pantry integration credential');
  requireThat(!linked || linked.origin === origin, 'Reconnect the same Pantry installation to preserve posting identities', 409);
  requireThat(!linked || linked.currency === currency, 'Reconnect the Pantry company in its original currency', 409);
  const hash = await sha256Hex(token);
  const existingHash = linked?.credential_hash ?? (linked?.token_sealed
    ? await sha256Hex(await connectionToken(env, linked)) : null);
  requireThat(!existingHash || hash === existingHash, 'Reconnect with the original Pantry credential for this company', 409);
  const sameCredential: Sql = { sql: 'NOT EXISTS(SELECT 1 FROM c_pantry_postings WHERE credential_hash<>?)', params: [hash] };
  const gate = all(auth, connectionState(b.version), sameCredential, businessCurrency);
  requireThat(await db.prepare(`SELECT 1 WHERE ${gate.sql}`).bind(...gate.params).first(),
    'Connection authority changed or Pantry posting history requires its original credential', 409);
  await accountChoices(origin, token);
  const sealed = await seal(env.SESSION_SECRET, tokenContext(origin), token);
  await commit(db, gate, [
    // A legacy, disconnected mapping with no reserved journal has no verified destination.
    ...(linked && !existingHash ? [db.prepare('DELETE FROM c_pantry_mappings')] : []),
    db.prepare(`INSERT INTO c_pantry_connection(id,origin,currency,version,credential_hash) VALUES(1,?,?,1,?)
      ON CONFLICT(id) DO UPDATE SET credential_hash=excluded.credential_hash,version=version+1`).bind(origin, currency, hash),
    db.prepare(`INSERT INTO c_pantry_credentials(id,token_sealed) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET token_sealed=excluded.token_sealed`).bind(sealed),
    event(db, actor, 'pantry-connected', {}, { origin, currency }),
  ]);
  return pantryStatus(db, actor);
}

export async function disconnectPantry(db: D1Database, actor: Actor, b: Data) {
  const auth = nativeAuthority(actor, 'connections'), linked = await connection(db);
  requireThat(linked?.token_sealed && b.version === linked.version && b.consent === true, 'Review the current connection and confirm disconnect', 409);
  await commit(db, all(auth, connectionState(linked.version)), [
    db.prepare('DELETE FROM c_pantry_credentials WHERE id=1'),
    db.prepare('UPDATE c_pantry_connection SET version=version+1 WHERE id=1'),
    event(db, actor, 'pantry-disconnected', {}, { origin: linked.origin }),
  ]);
  return pantryStatus(db, actor);
}

async function accountChoices(origin: string, token: string) {
  const state = await pantryRequest(origin, token, 'state') as { accounts?: Record<string, unknown>[] } | null;
  requireThat(Array.isArray(state?.accounts), 'This URL did not return the Pantry accounts catalog', 502);
  return state.accounts.flatMap(a => {
    const active = a?.active ?? a?.is_active;
    if (typeof a?.id !== 'string' || active === false || active === 0) return [];
    const type = a.type ?? a.account_type;
    return [{ id: a.id, name: typeof a.name === 'string' ? a.name : a.id, code: typeof a.code === 'string' ? a.code : '',
      type: typeof type === 'string' ? type.toLowerCase() : '' }];
  });
}

export async function connectionToken(env: Bindings, linked: Connection) {
  requireThat(linked.token_sealed, 'Connect Pantry first', 409);
  pantryOrigin(env, linked.origin);
  let token: string;
  try { token = await unseal(env.SESSION_SECRET, tokenContext(linked.origin), linked.token_sealed); }
  catch { throw new Fault(409, 'Reconnect Pantry in this Coaster installation'); }
  const hash = await sha256Hex(token);
  const destinationMatches = linked.credential_hash ? hash === linked.credential_hash
    : !await env.DB.prepare('SELECT 1 FROM c_pantry_postings WHERE credential_hash<>? LIMIT 1').bind(hash).first();
  requireThat(destinationMatches,
    'Reconnect with the original Pantry credential for this company', 409);
  return token;
}

async function connectedAccounts(env: Bindings, linked: Connection, auth: Sql) {
  const token = await connectionToken(env, linked);
  const gate = all(auth, connectionState(linked.version));
  requireThat(await env.DB.prepare(`SELECT 1 WHERE ${gate.sql}`).bind(...gate.params).first(), 'Pantry settings or your access changed; reload', 409);
  const accounts = await accountChoices(linked.origin, token);
  requireThat(await env.DB.prepare(`SELECT 1 WHERE ${gate.sql}`).bind(...gate.params).first(), 'Pantry settings or your access changed; reload', 409);
  return accounts;
}

export async function pantryAccounts(env: Bindings, actor: Actor) {
  const auth = nativeAuthority(actor, 'sync'), linked = await connection(env.DB);
  requireThat(linked, 'Connect Pantry first', 409);
  return { accounts: await connectedAccounts(env, linked, auth) };
}

export async function mapPantry(env: Bindings, actor: Actor, b: Data) {
  const db = env.DB, auth = nativeAuthority(actor, 'sync'), linked = await connection(db);
  requireThat(linked?.token_sealed && b.version === linked.version, 'Connect Pantry or reload the current mapping', 409);
  requireThat(b.kind === 'expense' || b.kind === 'card', 'Choose an expense code or a company card');
  const source = text(b.source, b.kind === 'expense' ? 'Coaster account code' : 'Coaster card', 100);
  const account = text(b.accountId, 'Pantry account ID', 200);
  const choice = (await connectedAccounts(env, linked, auth)).find(a => a.id === account);
  requireThat(choice, 'Choose an active account from the connected Pantry company');
  requireThat(b.kind !== 'card' || choice.type === 'liability', 'Choose a Pantry liability account for this card');
  const guards = b.kind === 'card' ? [{ sql: 'EXISTS(SELECT 1 FROM c_cards WHERE id=?)', params: [source] }] : [];
  await commit(db, all(auth, connectionState(linked.version), ...guards), [
    db.prepare('INSERT INTO c_pantry_mappings(kind,source,account_id) VALUES(?,?,?) ON CONFLICT(kind,source) DO UPDATE SET account_id=excluded.account_id').bind(b.kind, source, account),
    db.prepare('UPDATE c_pantry_connection SET version=version+1 WHERE id=1'),
    event(db, actor, 'pantry-account-mapped', {}, { kind: b.kind, source, account }),
  ]);
  return pantryStatus(db, actor);
}
