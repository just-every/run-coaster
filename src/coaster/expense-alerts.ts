import branding from '../branding.json';
import type { Bindings } from '../auth.server';
import { operatorMail } from '../mail.server.mjs';
import { claimNumber } from './claims';
import { emailApprovalLink } from './email-approvals';
import { ruleEvent, type ExpenseAlertKind } from './events';
import { expectedAt, feedDate } from './feeds/calendar.mjs';
import { localHour, quietHour, type runReminders, type OpenReminder } from './reminders';
import { MATRIX } from './permissions';
import { holds, notDeactivated } from './session';
import { uid } from './types';

type PendingAlert = {
  id: string; member_id: string; email: string; claim_id: string; number: number;
  kind: ExpenseAlertKind; created_at: string; reminder_key: string | null;
  reminder_step: number | null; business_days: number | null;
  frequency: 'off' | 'immediate' | 'digest';
  timezone: string | null; quiet_from: number | null; quiet_until: number | null; version: number;
};

const ownerRole = "EXISTS(SELECT 1 FROM oa_operators o WHERE lower(o.email)=m.email AND o.role='owner' AND o.status='active')";
const readsAll = MATRIX.readAll.map(role => role === 'owner' ? ownerRole : holds(role, 'm')).join(' OR ');
const reviewerTasks = "t.kind='claim' AND t.record_id=c.id AND t.revision=c.revision";
// A reminder can include a claim title. Its recipient must still be able to
// see the claim, including a reviewer who was asked a question before a retraction.
const seesClaim = `(c.employee_email=m.email OR (c.status<>'draft' AND (
  (${holds('manager', 'm')} AND m.email IN (c.approver_email,c.on_behalf_of)) OR ${readsAll}
  OR EXISTS(SELECT 1 FROM c_workflow_tasks t WHERE ${reviewerTasks} AND m.email IN (t.email,t.on_behalf_of))
)))`;
// A queued submission still belongs to its routed reviewer after a decision on
// the same revision, provided they hold the relevant role.
const currentRecipient = `m.active=1 AND ${notDeactivated('m.email')} AND CASE a.kind
  WHEN 'reminder' THEN ${seesClaim}
    AND EXISTS(SELECT 1 FROM c_reminder_items r WHERE r.key=a.reminder_key AND r.person=m.email)
    AND NOT EXISTS(SELECT 1 FROM c_reminders s WHERE s.key=a.reminder_key AND
      (s.step=a.reminder_step OR (a.reminder_key NOT LIKE 'card-evidence:%' AND s.step>a.reminder_step)))
    AND NOT EXISTS(SELECT 1 FROM c_expense_alerts newer WHERE newer.reminder_key=a.reminder_key
      AND a.reminder_key NOT LIKE 'card-evidence:%' AND newer.reminder_step>a.reminder_step)
    AND (a.reminder_key NOT LIKE 'question:%' OR EXISTS(
      SELECT 1 FROM c_comments q WHERE q.id=substr(a.reminder_key,10) AND q.claim_id=c.id AND q.asks_email=m.email
      AND NOT EXISTS(SELECT 1 FROM c_comments r WHERE r.parent_id=q.id AND m.email IN (r.author_email,r.on_behalf_of))))
  WHEN 'submitted' THEN a.claim_revision=c.revision AND c.status<>'draft' AND (
    EXISTS(SELECT 1 FROM c_workflow_tasks t WHERE ${reviewerTasks}
      AND t.email=m.email AND ((t.role='manager' AND m.is_manager=1) OR (t.role='finance' AND m.is_finance=1)))
    OR (m.is_manager=1 AND c.approver_email=m.email AND NOT EXISTS(
      SELECT 1 FROM c_workflow_tasks t WHERE ${reviewerTasks})))
  ELSE c.employee_email=m.email END`;

/** Deliver at the first hourly pass outside personal quiet hours. A digest
 * covers alerts due by the most recent 09:00 in the recipient's own calendar. */
export async function deliverExpenseAlerts(env: Bindings, at: Date, reminders: Awaited<ReturnType<typeof runReminders>>) {
  if (!reminders) return;
  const { settings, items, businessDay } = reminders;
  const open = new Map(items.map(item => [item.key, item]));
  const timestamp = at.toISOString();
  const pending = (await env.DB.prepare(`SELECT a.*,c.number,m.email,p.timezone,p.quiet_from,p.quiet_until,COALESCE(p.version,0) AS version,
    CASE a.kind WHEN 'submitted' THEN COALESCE(p.submissions,'off')
      WHEN 'reminder' THEN COALESCE(p.reminders,'immediate') ELSE COALESCE(p.decisions,'off') END AS frequency
    FROM c_expense_alerts a JOIN c_members m ON m.member_id=a.member_id JOIN c_claims c ON c.id=a.claim_id
    LEFT JOIN c_expense_alert_preferences p ON p.member_id=m.member_id
    WHERE a.delivery_id IS NULL AND a.created_at<=? AND ${currentRecipient}
    ORDER BY a.created_at,a.rowid`).bind(timestamp).all<PendingAlert>()).results;

  const digests = new Map<string, { day: string; cutoff: number; alerts: PendingAlert[] }>();
  for (const alert of pending) {
    if (alert.frequency === 'off') continue;
    if (alert.reminder_key) {
      const item = open.get(alert.reminder_key);
      if (!businessDay || item?.person !== alert.email || item.claim !== alert.claim_id) continue;
    }
    const timezone = alert.timezone ?? settings.timezone;
    if (quietHour(localHour(at, timezone), alert.quiet_from ?? settings.quiet_from, alert.quiet_until ?? settings.quiet_until)) continue;
    if (alert.frequency === 'immediate') {
      await deliver(env, timestamp, null, [alert], open);
      continue;
    }
    let digest = digests.get(alert.member_id);
    if (!digest) {
      let day = feedDate(at, timezone);
      if (expectedAt(day, '09:00', timezone) > at.getTime()) {
        day = new Date(Date.parse(day + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);
      }
      digest = { day, cutoff: expectedAt(day, '09:00', timezone), alerts: [] };
      digests.set(alert.member_id, digest);
    }
    if (Date.parse(alert.created_at) <= digest.cutoff) digest.alerts.push(alert);
  }
  for (const { day, alerts } of digests.values()) {
    if (alerts.length) await deliver(env, timestamp, day, alerts, open);
  }
}

async function deliver(env: Bindings, at: string, day: string | null, alerts: PendingAlert[], open: Map<string, OpenReminder>) {
  const db = env.DB, [first] = alerts, id = uid();
  const ids = JSON.stringify(alerts.map(alert => alert.id));
  const versions = JSON.stringify(Object.fromEntries(alerts.flatMap(alert => {
    const reminder = alert.reminder_key && open.get(alert.reminder_key);
    return reminder ? [[alert.id, reminder.version]] : [];
  })));
  // Reserve every row in the same transaction. A competing run either wins
  // that reservation or sees it and leaves the provider alone. A crash after
  // reservation leaves an uncertain attempt, which must not be sent again.
  const [reservation] = await db.batch([
    db.prepare(`INSERT INTO c_expense_alert_deliveries(id,member_id,digest_day,attempted_at,status)
      SELECT ?,?,?,?,'uncertain'
      WHERE (SELECT COUNT(*) FROM c_expense_alerts a JOIN c_members m ON m.member_id=a.member_id
        JOIN c_claims c ON c.id=a.claim_id LEFT JOIN c_expense_alert_preferences p ON p.member_id=m.member_id
        WHERE a.id IN (SELECT value FROM json_each(?)) AND a.delivery_id IS NULL AND COALESCE(p.version,0)=?
          AND (a.kind<>'reminder' OR EXISTS(SELECT 1 FROM json_each(?) v WHERE v.key=a.id AND v.value=c.version))
          AND ${currentRecipient})=?
        AND NOT EXISTS(SELECT 1 FROM c_expense_alert_deliveries WHERE member_id=? AND digest_day>=?)
      ON CONFLICT DO NOTHING RETURNING id`).bind(id, first.member_id, day, at, ids, first.version, versions, alerts.length, first.member_id, day),
    db.prepare(`UPDATE c_expense_alerts SET delivery_id=? WHERE id IN (SELECT value FROM json_each(?))
      AND EXISTS(SELECT 1 FROM c_expense_alert_deliveries WHERE id=?)`).bind(id, ids, id),
  ]);
  if (!reservation.results.length) return;

  const lines = alerts.map(alert => {
    const item = alert.reminder_key ? open.get(alert.reminder_key) : undefined;
    const subject = item ? `Reminder: ${item.action}` : `Claim ${alert.kind}: ${claimNumber(alert.number)}`;
    const words = item ? `${item.action} “${item.title}”: it has waited ${alert.business_days} business ${alert.business_days === 1 ? 'day' : 'days'}.` : subject;
    return { alert, item, subject, words, link: `${env.AUTH_ORIGIN}/app#/claims/${alert.claim_id}` };
  });
  let status = 'uncertain', code: string | null = 'mail_error', providerMessageId: string | null = null;
  try {
    const mail = operatorMail(env);
    if (mail) {
      const sentAt = new Date(at);
      const mailLines = await Promise.all(lines.map(async ({ item, words, link }) => item?.approval ? {
        words,
        link: await emailApprovalLink(env, item.claim, first.email, item.approval, sentAt),
        label: `Review revision ${item.approval.revision} in ${branding.name}`,
        expiry: ' This link expires in 7 days and can record one decision.',
      } : { words, link, label: `Open it in ${branding.name}`, expiry: '' }));
      const subject = day ? `${branding.name} daily expense digest` : lines[0].subject;
      const escape = (value: string) => value.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
      const result = await mail.send({
        deliveryId: `expense-alert-${id}`, from: env.MAIL_FROM ?? '', to: [first.email], subject,
        text: mailLines.map(({ words, link, label, expiry }) => `${words} ${label}: ${link}${expiry}`).join('\n\n'),
        html: mailLines.map(({ words, link, label, expiry }) => `<p>${escape(words)} <a href="${escape(link)}">${escape(label)}</a>${expiry}</p>`).join(''),
        headers: {},
      });
      status = result.status;
      code = result.code ?? null;
      providerMessageId = result.providerMessageId;
    } else {
      status = 'rejected';
      code = 'mail_not_configured';
    }
  } catch { /* A transport error after reservation has an unknown outcome. */ }

  await db.batch([
    db.prepare('UPDATE c_expense_alert_deliveries SET status=?,provider_message_id=?,code=? WHERE id=?').bind(status, providerMessageId, code, id),
    ...lines.flatMap(({ alert, item }) => item ? [
      db.prepare(`INSERT INTO c_reminders(key,step,person,sent_at)
        SELECT r.key,?,?,? FROM c_reminder_items r JOIN c_expense_alerts a ON a.reminder_key=r.key
        WHERE a.id=? ON CONFLICT DO NOTHING`).bind(alert.reminder_step, first.email, at, alert.id),
      ruleEvent(db, 'reminder', 'reminder-sent', { claim: item.claim }, {
        item: item.key.startsWith('receipt-question:') ? 'private-employee-task' : item.key,
        step: alert.reminder_step, to: first.email, businessDays: alert.business_days,
        ...(item.postedOn ? { postedOn: item.postedOn, channel: 'email' } : {}),
        mail: code === 'mail_not_configured' ? 'mail not set up' : status,
      }, { sql: 'EXISTS(SELECT 1 FROM c_expense_alerts WHERE id=? AND delivery_id=?)', params: [alert.id, id] }),
    ] : []),
  ]);
}
