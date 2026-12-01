import type { Bindings } from '../../../auth.server';
import { Fault, requireThat, text } from '../../types';

const isLoopbackHost = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host) || host.endsWith('.localhost');

export function pantryOrigin(env: Bindings, value: unknown) {
  const raw = text(value, 'Pantry URL', 500);
  let url: URL;
  try { url = new URL(raw); } catch { throw new Fault(400, 'Enter the origin of your Pantry installation'); }
  const loopback = isLoopbackHost(url.hostname);
  const local = env.AUTH_LOCAL === 'true' && isLoopbackHost(new URL(env.AUTH_ORIGIN).hostname);
  requireThat((raw === url.origin || raw === url.origin + '/') && url.origin !== new URL(env.AUTH_ORIGIN).origin
    && (loopback ? local && ['http:', 'https:'].includes(url.protocol) : url.protocol === 'https:'),
  'Enter a Pantry HTTPS origin, or a separate loopback origin in local development');
  return url.origin;
}

export async function pantryRequest(origin: string, token: string, path: string, write?: { key: string; body: string }): Promise<unknown> {
  const headers = new Headers({ authorization: 'Bearer ' + token, accept: 'application/json' });
  if (write) {
    headers.set('content-type', 'application/json');
    headers.set('idempotency-key', write.key);
  }
  try {
    const response = await fetch(origin + '/api/pantry/integration/v1/' + path, {
      redirect: 'manual', signal: AbortSignal.timeout(5000), headers,
      ...(write ? { method: 'POST', body: write.body } : {}),
    });
    requireThat(response.ok, `Pantry refused ${path} (HTTP ${response.status})`, 502);
    return await response.json();
  } catch (error) {
    if (error instanceof Fault) throw error;
    throw new Fault(502, `Pantry did not return a readable ${path} response. Coaster will retry with the same request key.`);
  }
}

export function recordId(result: unknown, path: string) {
  const id = (result as { id?: unknown } | null)?.id;
  requireThat(typeof id === 'string' && id.length > 0 && id.length <= 200, `Pantry did not return a ${path} record ID`, 502);
  return id;
}

export async function writeRecord(origin: string, token: string, path: 'journals' | 'documents', key: string, body: string) {
  const result = await pantryRequest(origin, token, path, { key, body });
  if (path === 'journals') {
    requireThat((result as { status?: unknown } | null)?.status === 'posted', 'Pantry did not confirm a posted journal', 502);
  }
  return recordId(result, path);
}
