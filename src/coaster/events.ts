import { now, uid, type Actor, type Data } from './types';
import type { Sql } from './session';

const claimDecisionActions = new Set(['claim-approved', 'claim-step-approved', 'claim-returned', 'claim-rejected']);

export function isEmailDecision(action: string, detail: Data) {
  return detail.channel === 'email' && claimDecisionActions.has(action);
}

/** One append-only history line, numbered in write order (seq survives export and restore); agents are named alongside
 * the person they act for, and a delegate's line is theirs with the person they acted for. */
export function event(db: D1Database, actor: Actor, action: string, target: { claim?: string; batch?: string }, detail: Data = {}) {
  const who = actor.publicCredential ? { ...detail, apiCredential: actor.publicCredential.id, channel: 'public-api' } : actor.kind === 'agent' ? { ...detail, agent: actor.agentLabel } : actor.delegate ? { ...detail, actingFor: actor.email } : detail;
  return ruleEvent(db, actor.delegate?.email ?? actor.email, action, target, who);
}

/** A history line written under a name rather than by a signed-in actor: the approval rule's "rule vN" (APPROVE-004). */
export function ruleEvent(db: D1Database, by: string, action: string, target: { claim?: string; batch?: string }, detail: Data = {}, condition?: Sql) {
  return db.prepare(`INSERT INTO c_events(id,seq,at,actor_email,action,claim_id,batch_id,detail)
    SELECT ?,(SELECT COALESCE(MAX(seq),0)+1 FROM c_events),?,?,?,?,?,?${condition ? ` WHERE (${condition.sql})` : ''}`)
    .bind(uid(), now(), by, action, target.claim ?? null, target.batch ?? null, JSON.stringify(detail), ...(condition?.params ?? []));
}

export type DecisionAlert = 'approved' | 'returned' | 'rejected' | 'held';
export type ExpenseAlertKind = 'submitted' | DecisionAlert | 'reminder';

/** Queue alongside the guarded claim event, or once per reminder step. Resolve addresses
 * through this installation's people and keep only opaque member IDs in the outbox. */
export function queueExpenseAlert(db: D1Database, kind: ExpenseAlertKind, claim: string, to: string[], at: string, reminder?: { key: string; step: number; age: number; claimVersion: number }) {
  return db.prepare(`INSERT INTO c_expense_alerts(id,member_id,claim_id,kind,created_at,reminder_key,reminder_step,business_days,claim_revision)
    SELECT lower(hex(randomblob(16))),m.member_id,c.id,?,?,?,?,?,CASE WHEN ?='submitted' THEN c.revision END
    FROM c_members m LEFT JOIN c_expense_alert_preferences p ON p.member_id=m.member_id
    JOIN c_claims c ON c.id=?
    WHERE m.active=1 AND m.email IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR (c.version=? AND EXISTS(SELECT 1 FROM c_reminder_items r WHERE r.key=? AND r.person=m.email)))
      AND CASE ? WHEN 'submitted' THEN p.submissions<>'off' WHEN 'reminder' THEN 1 ELSE p.decisions<>'off' END
      AND (?<>'submitted' OR NOT EXISTS(SELECT 1 FROM c_expense_alerts a
        WHERE a.kind='submitted' AND a.claim_id=c.id AND a.claim_revision=c.revision
          AND a.member_id=m.member_id AND a.delivery_id IS NULL))
    ON CONFLICT(reminder_key,reminder_step) DO UPDATE SET claim_id=excluded.claim_id
      WHERE c_expense_alerts.delivery_id IS NULL AND c_expense_alerts.member_id=excluded.member_id
        AND c_expense_alerts.claim_id<>excluded.claim_id`)
    .bind(kind, at, reminder?.key ?? null, reminder?.step ?? null, reminder?.age ?? null, kind, claim, JSON.stringify(to),
      reminder?.claimVersion ?? null, reminder?.claimVersion ?? null, reminder?.key ?? null, kind, kind);
}
