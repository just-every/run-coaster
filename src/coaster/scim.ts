import type { Bindings } from '../auth.server';
import { AuthError, normalizeEmail } from '../modules/operator-auth/index.mjs';
import { event } from './events';
import { authority, commit, need, sha256Hex } from './session';
import { changeScimEmployee, provisionEmployee, scimUser, scimUsers, type ScimUser } from './settings';
import { Fault, requireThat, text, type Actor, type Data } from './types';

export const SCIM_BASE = '/scim/v2';
const USERS = SCIM_BASE + '/Users';
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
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

function representation(origin: string, user: ScimUser) {
  return {
    schemas: [USER], id: user.id, userName: user.email, displayName: user.name,
    name: { formatted: user.name }, emails: [{ value: user.email, primary: true }],
    active: user.rosterActive === 1 && user.status === 'active',
    ...(user.externalId === null ? {} : { externalId: user.externalId }),
    meta: {
      resourceType: 'User', location: origin + USERS + '/' + user.id,
      created: new Date(user.createdAt).toISOString(), lastModified: user.updatedAt,
    },
  };
}

function scimActive(value: unknown): boolean {
  if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  requireThat(typeof value === 'boolean', 'active must be a boolean');
  return value;
}

function displayName(input: Data) {
  const parts = [input.name?.givenName, input.name?.familyName].filter(value => typeof value === 'string' && value.trim());
  return input.displayName ?? input.name?.formatted ?? (parts.length ? parts.join(' ') : undefined);
}

function userChanges(input: Data, user: ScimUser) {
  if (input.userName !== undefined) requireThat(normalizeEmail(input.userName) === user.email, 'userName cannot be changed');
  const name = displayName(input);
  return {
    ...(name === undefined ? {} : { name: text(name, 'displayName', 120) }),
    ...(input.externalId === undefined ? {} : { externalId: input.externalId === null ? null : text(input.externalId, 'externalId', 255) }),
    ...(input.active === undefined ? {} : { active: scimActive(input.active) }),
  };
}

function patchChanges(input: Data, user: ScimUser) {
  requireThat(Array.isArray(input.Operations) && input.Operations.length > 0 && input.Operations.length <= 32, 'Supply 1 to 32 SCIM patch operations');
  const fields = new Map([['active', 'active'], ['displayname', 'displayName'], ['username', 'userName'], ['externalid', 'externalId']]);
  const changes: ReturnType<typeof userChanges> = {};
  for (const operation of input.Operations) {
    const method = typeof operation?.op === 'string' ? operation.op.toLowerCase() : '';
    const path = typeof operation?.path === 'string' ? operation.path.toLowerCase() : operation?.path;
    if (method === 'remove' && path === 'externalid') {
      changes.externalId = null;
      continue;
    }
    requireThat(method === 'add' || method === 'replace', 'Use add or replace for SCIM user attributes');
    requireThat(operation.value !== undefined, 'A SCIM patch value is required');
    if (path === undefined) {
      requireThat(operation.value && typeof operation.value === 'object' && !Array.isArray(operation.value), 'A pathless SCIM patch needs an object');
      Object.assign(changes, userChanges(operation.value, user));
    } else if (path === 'name' || path === 'name.formatted') {
      const value = path === 'name' ? { name: operation.value } : { displayName: operation.value };
      Object.assign(changes, userChanges(value, user));
    } else {
      const field = fields.get(path);
      requireThat(field, 'Unsupported SCIM user attribute');
      Object.assign(changes, userChanges({ [field]: operation.value }, user));
    }
  }
  return changes;
}

function userFilter(raw: string | null) {
  if (raw === null) return null;
  const match = /^(userName|externalId)\s+eq\s+("(?:[^"\\]|\\.)*")$/i.exec(raw.trim());
  requireThat(match, 'Use an equality filter on userName or externalId');
  const value = JSON.parse(match[2]);
  return match[1].toLowerCase() === 'username'
    ? { field: 'userName' as const, value: normalizeEmail(value) }
    : { field: 'externalId' as const, value: text(value, 'externalId', 255) };
}

function pageNumber(raw: string | null, fallback: number) {
  if (raw === null) return fallback;
  requireThat(/^\d{1,9}$/.test(raw), 'SCIM pagination requires an integer');
  return Number(raw);
}

export async function scimResponse(request: Request, env: Bindings, url: URL): Promise<Response | null> {
  if (url.pathname !== USERS && !url.pathname.startsWith(USERS + '/')) return null;
  try {
    requireThat(url.origin === env.AUTH_ORIGIN, 'Invalid host', 403);
    const db = env.DB, origin = env.AUTH_ORIGIN;
    const connection = await credential(request, db);
    const method = request.method;
    if (url.pathname === USERS) {
      if (method === 'GET') {
        const startIndex = Math.max(1, pageNumber(url.searchParams.get('startIndex'), 1));
        const count = Math.min(100, pageNumber(url.searchParams.get('count'), 100));
        const { total, users } = await scimUsers(db, userFilter(url.searchParams.get('filter')), startIndex, count);
        return json({ schemas: [LIST], totalResults: total, startIndex, itemsPerPage: users.length, Resources: users.map(user => representation(origin, user)) });
      }
      requireThat(method === 'POST', 'Method not allowed', 405);
      const input = await objectBody(request), address = normalizeEmail(input.userName);
      const name = text(displayName(input) ?? address, 'displayName', 120);
      const externalId = input.externalId == null ? null : text(input.externalId, 'externalId', 255);
      const active = input.active === undefined ? true : scimActive(input.active);
      const { id, at } = await provisionEmployee(db, connection, { address, displayName: name, externalId, active });
      const result = representation(origin, { id, email: address, name, externalId, status: active ? 'active' : 'inactive',
        rosterActive: Number(active), version: 1, createdAt: Date.parse(at), updatedAt: at });
      return json(result, 201, { location: result.meta.location });
    }

    const id = url.pathname.slice(USERS.length + 1);
    requireThat(/^[a-f0-9-]{36}$/.test(id), 'User not found', 404);
    const user = await scimUser(db, id);
    if (method === 'GET') return json(representation(origin, user));
    if (method === 'DELETE') {
      await changeScimEmployee(db, connection, user, { active: false, unlink: true });
      return new Response(null, { status: 204, headers });
    }
    requireThat(method === 'PATCH' || method === 'PUT', 'Method not allowed', 405);
    const input = await objectBody(request);
    const changes = method === 'PATCH' ? patchChanges(input, user) : userChanges(input, user);
    return json(representation(origin, await changeScimEmployee(db, connection, user, changes)));
  } catch (error) {
    const fault = error instanceof Fault ? error
      : error instanceof AuthError ? new Fault(400, 'userName must be an email address')
      : error instanceof SyntaxError ? new Fault(400, 'Invalid SCIM JSON')
      : new Fault(500, 'The SCIM request failed');
    if (fault.status === 500) console.error(error);
    return json({ schemas: [ERROR], status: String(fault.status), detail: fault.message },
      fault.status, fault.status === 401 ? { 'www-authenticate': 'Bearer' } : undefined);
  }
}
