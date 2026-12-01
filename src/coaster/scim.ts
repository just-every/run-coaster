import type { Bindings } from '../auth.server';
import { event } from './events';
import { authority, commit, need, sha256Hex } from './session';
import { provisionEmployee } from './settings';
import { email, Fault, requireThat, text, type Actor, type Data } from './types';

export const SCIM_BASE = '/scim/v2';
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';

function ownConnection(actor: Actor) {
  need(actor, 'owner');
  requireThat(!actor.delegate, 'Use your own owner session', 403);
}

export async function scimSettings(env: Bindings, actor: Actor) {
  ownConnection(actor);
  const enabled = !!await env.DB.prepare('SELECT 1 FROM c_scim_config WHERE id=1').first();
  return { enabled, baseUrl: env.AUTH_ORIGIN + SCIM_BASE };
}

export async function configureScim(env: Bindings, actor: Actor, input: Data) {
  ownConnection(actor);
  requireThat(typeof input.enabled === 'boolean', 'Choose whether to enable SCIM');
  const db = env.DB;
  const token = input.enabled ? 'scim_' + crypto.randomUUID() + crypto.randomUUID() : undefined;
  await commit(db, authority(actor, 'owner'), [
    token
      ? db.prepare('INSERT INTO c_scim_config(id,token_hash,owner_id) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash,owner_id=excluded.owner_id').bind(await sha256Hex(token), actor.operatorId)
      : db.prepare('DELETE FROM c_scim_config WHERE id=1'),
    event(db, actor, token ? 'scim-token-issued' : 'scim-disabled', {}),
  ]);
  return { enabled: !!token, baseUrl: env.AUTH_ORIGIN + SCIM_BASE, ...(token ? { token } : {}) };
}

async function credential(request: Request, db: D1Database) {
  const bearer = /^Bearer (scim_[0-9a-f-]{72})$/i.exec(request.headers.get('authorization') ?? '');
  requireThat(bearer, 'A SCIM bearer token is required', 401);
  const tokenHash = await sha256Hex(bearer[1]);
  const connection = await db.prepare(`SELECT o.email FROM c_scim_config s JOIN oa_operators o ON o.id=s.owner_id
    WHERE s.id=1 AND s.token_hash=? AND o.status='active' AND o.role='owner'`).bind(tokenHash).first<{ email: string }>();
  requireThat(connection, 'The SCIM bearer token is invalid', 401);
  return { tokenHash, owner: connection.email };
}

const headers = {
  'content-type': 'application/scim+json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function json(body: unknown, status = 200, extra?: Record<string, string>) {
  return Response.json(body, { status, headers: { ...headers, ...extra } });
}

async function objectBody(request: Request): Promise<Data> {
  const reader = request.body?.getReader();
  requireThat(reader, 'A JSON object is required');
  const decoder = new TextDecoder();
  let size = 0, raw = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireThat(size <= 32768, 'The SCIM request is too large', 413);
      raw += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const value = JSON.parse(raw + decoder.decode());
  requireThat(value && typeof value === 'object' && !Array.isArray(value), 'A JSON object is required');
  return value;
}

export async function scimResponse(request: Request, env: Bindings, url: URL): Promise<Response | null> {
  const path = SCIM_BASE + '/Users';
  if (url.pathname !== path && !url.pathname.startsWith(path + '/')) return null;
  try {
    requireThat(url.origin === env.AUTH_ORIGIN, 'Invalid host', 403);
    const connection = await credential(request, env.DB);
    requireThat(url.pathname === path && request.method === 'POST', 'Method not allowed', 405);
    const input = await objectBody(request);
    const address = email(input.userName, 'userName');
    const displayName = text(input.displayName ?? input.name?.formatted ?? address, 'displayName', 120);
    const externalId = input.externalId === undefined ? null : text(input.externalId, 'externalId', 255);
    const active = input.active ?? true;
    requireThat(typeof active === 'boolean', 'active must be a boolean');
    const user = await provisionEmployee(env.DB, connection, { address, displayName, externalId, active });
    const location = env.AUTH_ORIGIN + path + '/' + user.id;
    return json({
      schemas: [USER], id: user.id, userName: address, displayName, active,
      ...(externalId ? { externalId } : {}),
      meta: { resourceType: 'User', location, created: user.at, lastModified: user.at },
    }, 201, { location });
  } catch (error) {
    const fault = error instanceof Fault ? error : error instanceof SyntaxError ? new Fault(400, 'The request body must be JSON') : new Fault(500, 'The SCIM request failed');
    if (fault.status === 500) console.error(error);
    return json({
      schemas: [ERROR], status: String(fault.status), detail: fault.message,
      ...(fault.status === 409 ? { scimType: 'uniqueness' } : {}),
    }, fault.status, fault.status === 401 ? { 'www-authenticate': 'Bearer' } : undefined);
  }
}
