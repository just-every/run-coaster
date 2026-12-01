import type { Bindings } from '../auth.server';
import { claimNumber, loadClaim } from './claims';
import { decide } from './decisions';
import { need, type Sql } from './session';
import { tasksFor } from './workflow-routing';
import { requireThat, type Actor, type Data } from './types';

type Assignment = { revision: number; version: number; slot: number | null };
const lifetime = 7 * 24 * 60 * 60 * 1000;
const utf8 = new TextEncoder();
const encode = (value: string) => btoa(value).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = (value: string) => atob(value.replaceAll('-', '+').replaceAll('_', '/'));
const signingKey = (env: Bindings) => crypto.subtle.importKey('raw', utf8.encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const signedContent = (env: Bindings, reviewer: string, payload: string) => utf8.encode(`coaster-email-approval-v1\0${env.AUTH_ORIGIN}\0${reviewer}\0${payload}`);

export async function emailApprovalLink(env: Bindings, claim: string, reviewer: string, assignment: Assignment, at: Date) {
  const { revision, version, slot } = assignment;
  const expiresAt = at.getTime() + lifetime;
  const payload = encode(JSON.stringify([claim, revision, version, slot, expiresAt]));
  const signature = await crypto.subtle.sign('HMAC', await signingKey(env), signedContent(env, reviewer, payload));
  const token = `${payload}.${encode(String.fromCharCode(...new Uint8Array(signature)))}`;
  // The fragment keeps the link credential out of document requests and sign-in redirects.
  return `${env.AUTH_ORIGIN}/app?review=email#/email-approval/${token}`;
}

async function review(env: Bindings, actor: Actor, token: string) {
  requireThat(actor.kind === 'person' && !actor.delegate && !actor.publicCredential, 'Use your own sign-in to open this approval link', 403);
  requireThat(/^[A-Za-z0-9_-]{1,250}\.[A-Za-z0-9_-]{43}$/.test(token), 'This approval link is invalid', 403);
  const [payload, signature] = token.split('.');
  const proof = Uint8Array.from(decode(signature), c => c.charCodeAt(0));
  requireThat(await crypto.subtle.verify('HMAC', await signingKey(env), proof, signedContent(env, actor.email, payload)), 'This approval link is invalid for your account', 403);
  const [id, revision, version, slot, expiresAt] = JSON.parse(decode(payload)) as [string, number, number, number | null, number];
  requireThat(expiresAt > Date.now(), 'This approval link has expired', 410);

  const db = env.DB, claim = await loadClaim(db, id);
  requireThat(claim.status === 'submitted' && claim.revision === revision && claim.version === version, 'This approval link was already used or the claim changed. Open Approvals for current work.', 409);
  requireThat(claim.employee_email !== actor.email, 'Nobody approves their own claim', 403);
  const frozen = await db.prepare('SELECT submitted_at,snapshot FROM c_revisions WHERE claim_id=? AND revision=?')
    .bind(id, revision).first<{ submitted_at: string; snapshot: string }>();
  requireThat(frozen, 'Submitted revision missing', 409);
  const snapshot = JSON.parse(frozen.snapshot);
  const task = slot === null ? undefined : (await tasksFor(db, 'claim', id, revision)).find(t => t.slot === slot && t.status === 'waiting' && t.email === actor.email);
  requireThat(snapshot.workflow ? task : slot === null && claim.approver_email === actor.email, 'This claim is waiting for another reviewer', 403);
  need(actor, task?.role ?? 'manager');

  const assignment: Sql = task
    ? { sql: "EXISTS(SELECT 1 FROM c_workflow_tasks WHERE kind='claim' AND record_id=? AND revision=? AND slot=? AND email=? AND status='waiting')", params: [id, revision, slot, actor.email] }
    : { sql: 'EXISTS(SELECT 1 FROM c_claims WHERE id=? AND revision=? AND approver_email=?)', params: [id, revision, actor.email] };
  const fence: Sql = { sql: `(${assignment.sql}) AND ?>unixepoch('subsec')*1000`, params: [...assignment.params, expiresAt] };
  return {
    claim: { id, number: claimNumber(claim.number), employee: claim.employee_email, revision, version, title: snapshot.title, currency: snapshot.currency, total_minor: snapshot.total_minor },
    submittedAt: frozen.submitted_at, items: snapshot.items, exceptions: snapshot.exceptions ?? [], fence,
  };
}

export async function emailApprovalReview(env: Bindings, actor: Actor, token: string) {
  const { claim, submittedAt, items, exceptions } = await review(env, actor, token);
  return { claim, submittedAt, items, exceptions };
}

export async function emailApprovalDecision(env: Bindings, actor: Actor, token: string, input: Data) {
  const { claim, fence } = await review(env, actor, token);
  requireThat(input.revision === claim.revision && input.version === claim.version, 'Review the submitted revision before deciding', 409);
  // Decide advances the guarded claim version in the same batch as the decision. That consumes
  // all links for this version, including when two tabs submit at once or a workflow stays open.
  const { status } = await decide(env.DB, actor, claim.id, {
    revision: claim.revision, version: claim.version, decision: input.decision,
    reason: input.reason, acknowledge: input.acknowledge, override: input.override,
  }, { channel: 'email' }, [fence]);
  return { status };
}
