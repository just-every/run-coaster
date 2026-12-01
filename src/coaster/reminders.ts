import { cardEvidenceChases } from './card-evidence-chases';
import { receiptQuestions } from './receipts/questions';
import { authority, commit } from './session';
import { event, ruleEvent } from './events';
import { business, requireBusiness, type Business } from './settings';
import { claimNumber } from './claims';
import { localDate } from './reports';
import { businessDayAfter, businessDaysBetween, isBusinessDay } from './business-days';
import { operatorMail } from '../mail.server.mjs';
import { escalate, escalationDays } from './escalations';
import { escalationRoutes } from './escalation-chains';
import type { Bindings } from '../auth.server';
import { now, requireThat, type Actor, type Data } from './types';

/** One open item a person owes, keyed so that a new revision, approver or edit starts its own reminder sequence. */
type Open = { key: string; person: string; claim: string; number: number; title: string; action: string; postedOn?: string };

/** Everything someone owes today: receipts a draft still needs, unsubmitted claims, held claims (APPROVE-005), open
 * questions (APPROVE-006) and claims waiting for their approver. Anything resolved simply stops being open. */
export async function openItems(db: D1Database, settings: Business): Promise<Open[]> {
  const [receipts, unsubmitted, held, questions, decisions] = await db.batch([
    db.prepare("SELECT i.id,i.merchant,c.id AS claim,c.number,c.title,c.employee_email FROM c_items i JOIN c_claims c ON c.id=i.claim_id WHERE c.status IN ('draft','returned') AND i.kind='receipt' AND i.card_charge_id IS NULL AND i.receipt_id IS NULL AND (i.amount_minor>? OR EXISTS(SELECT 1 FROM c_allocations a JOIN c_categories g ON g.id=a.category_id WHERE a.item_id=i.id AND g.receipt_always=1))").bind(settings.receipt_threshold_minor),
    db.prepare("SELECT id,number,title,employee_email,revision FROM c_claims c WHERE status IN ('draft','returned') AND NOT (held_from IS NOT NULL AND revision=0) AND EXISTS(SELECT 1 FROM c_items i WHERE i.claim_id=c.id)"),
    db.prepare("SELECT id,number,title,employee_email FROM c_claims WHERE held_from IS NOT NULL AND status='returned' AND revision=0"),
    db.prepare('SELECT q.id,q.asks_email,c.id AS claim,c.number,c.title FROM c_comments q JOIN c_claims c ON c.id=q.claim_id WHERE q.asks_email IS NOT NULL AND NOT EXISTS(SELECT 1 FROM c_comments r WHERE r.parent_id=q.id AND (r.author_email=q.asks_email OR r.on_behalf_of=q.asks_email))'),
    db.prepare("SELECT id,number,title,approver_email,revision FROM c_claims WHERE status='submitted' AND approver_email IS NOT NULL"),
  ]);
  const tasks=await db.prepare("SELECT t.*,c.number,c.title FROM c_workflow_tasks t JOIN c_claims c ON t.kind='claim' AND c.id=t.record_id AND c.revision=t.revision WHERE c.status='submitted' AND t.status='waiting'").all<Data>();
  const agentQuestions=await receiptQuestions(db);
  const rows = (r: D1Result) => r.results as Data[];
  return [
    ...await cardEvidenceChases(db, settings),
    ...agentQuestions.map(q=>({key:`receipt-question:${q.id}`,person:q.employee,claim:q.claimId,number:q.claimNumber,title:q.title,action:'Answer your private receipt question'})),
    ...rows(receipts).map(r => ({ key: `receipt:${r.id}`, person: r.employee_email, claim: r.claim, number: r.number, title: r.title, action: `Attach the receipt for ${r.merchant}` })),
    ...rows(unsubmitted).map(r => ({ key: `unsubmitted:${r.id}:${r.revision}`, person: r.employee_email, claim: r.id, number: r.number, title: r.title, action: `Submit ${claimNumber(r.number)}` })),
    ...rows(held).map(r => ({ key: `held:${r.id}`, person: r.employee_email, claim: r.id, number: r.number, title: r.title, action: `Answer the hold on ${claimNumber(r.number)}` })),
    ...rows(questions).map(r => ({ key: `question:${r.id}`, person: r.asks_email, claim: r.claim, number: r.number, title: r.title, action: `Answer the question on ${claimNumber(r.number)}` })),
    ...tasks.results.map(t=>({key:`decision:${t.record_id}:${t.revision}:task${t.slot}:${t.email}`,person:t.email,claim:t.record_id,number:t.number,title:t.title,action:`Decide ${claimNumber(t.number)}`})),
    ...rows(decisions).filter(r=>!tasks.results.some(t=>t.record_id===r.id)).map(r => ({ key: `decision:${r.id}:${r.revision}:${r.approver_email}`, person: r.approver_email, claim: r.id, number: r.number, title: r.title, action: `Decide ${claimNumber(r.number)}` })),
  ];
}

/** Finance sets after how many business days an open item is chased (up to five rising steps), the quiet hours, the
 * approval service level and the escalation gap (FOLLOWUP-002; empty turns escalation off). */
export async function saveReminderSettings(db: D1Database, actor: Actor, b: Data) {
  requireThat(actor.roles.finance || actor.roles.owner, 'Finance or owner access required', 403);
  requireThat(actor.kind === 'person', 'Only a person changes reminders', 403);
  await requireBusiness(db);
  const days = String(b.days ?? '').split(',').map(x => x.trim()).filter(Boolean).map(Number);
  requireThat(days.length >= 1 && days.length <= 5 && days.every((d, i) => Number.isInteger(d) && d >= 1 && d <= 60 && (i === 0 || d > days[i - 1])), 'Reminders take one to five rising whole numbers of business days from 1 to 60, such as 2, 5, 10');
  const hour = (v: unknown, label: string) => { const n = Number(v); requireThat(String(v ?? '').trim() !== '' && Number.isInteger(n) && n >= 0 && n <= 23, `${label} must be an hour from 0 to 23`); return n; };
  const quietFrom = hour(b.quietFrom, 'Quiet from'), quietUntil = hour(b.quietUntil, 'Quiet until');
  const span = (v: unknown, label: string) => { const n = Number(v); requireThat(Number.isInteger(n) && n >= 1 && n <= 30, `${label} must be a whole number of business days from 1 to 30`); return n; };
  const serviceLevel = b.serviceLevel === undefined ? 3 : span(b.serviceLevel, 'Approval service level');
  const escalateAfter = b.escalateAfter === undefined ? 2 : String(b.escalateAfter).trim() === '' ? null : span(b.escalateAfter, 'Escalate after');
  await commit(db, authority(actor, actor.roles.owner ? 'owner' : 'finance'), [
    db.prepare('UPDATE c_business SET reminder_days=?,quiet_from=?,quiet_until=?,service_level_days=?,escalation_days=?,updated_at=? WHERE id=1').bind(JSON.stringify(days), quietFrom, quietUntil, serviceLevel, escalateAfter, now()),
    event(db, actor, 'reminders-set', {}, { days, quietFrom, quietUntil, serviceLevel, escalateAfter }),
  ]);
  return { days, quietFrom, quietUntil, serviceLevel, escalateAfter };
}

export const localHour = (at: Date, timezone: string) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(at));
/** Quiet hours run from `from` to `until` and may wrap midnight; equal hours mean none. */
const quiet = (hour: number, from: number, until: number) => from === until ? false : from > until ? hour >= from || hour < until : hour >= from && hour < until;

const reminderAllowed = (at: Date, day: string, settings: Business) =>
  isBusinessDay(day) && !quiet(localHour(at, settings.timezone), settings.quiet_from, settings.quiet_until);

/** Find the first hourly tick on or after both the due day and the time of the read. Walk actual UTC ticks so
 * the time zone's clock changes and partial-hour offsets behave exactly as they do on the scheduled worker. */
function nextReminderRun(at: Date, dueDay: string, settings: Business) {
  const hour = 3_600_000, minuteOffset = 17 * 60_000; // The hourly trigger in wrangler.jsonc.
  // Begin before the due day in every supported time zone, without walking from an old posting date.
  const earliest = Math.max(at.getTime(), Date.parse(dueDay + 'T00:00:00Z') - 24 * hour);
  const tick = new Date(Math.ceil((earliest - minuteOffset) / hour) * hour + minuteOffset);
  for (;;) {
    const day = localDate(tick.toISOString(), settings.timezone);
    if (day >= dueDay && reminderAllowed(tick, day, settings)) return tick.toISOString();
    tick.setTime(tick.getTime() + hour);
  }
}

/** Finance's live view of the same open posted-charge tasks the hourly worker chases. */
export async function cardExpenseChaseQueue(db: D1Database, actor: Actor, at = new Date()) {
  requireThat(actor.kind === 'person' && (actor.roles.finance || actor.roles.owner), 'Finance or owner access required', 403);
  const settings = await requireBusiness(db);
  const [items, history] = await Promise.all([
    cardEvidenceChases(db, settings),
    db.prepare(`SELECT r.key,
      (SELECT MAX(step) FROM c_reminders WHERE key=r.key) AS reminder_step,
      (SELECT MAX(sent_at) FROM c_reminders WHERE key=r.key) AS last_reminder_at,
      (SELECT MAX(level) FROM c_escalations WHERE key=r.key) AS escalation_level
      FROM c_reminder_items r WHERE r.key GLOB 'card-evidence:*'`).all<{
        key: string; reminder_step: number | null; last_reminder_at: string | null; escalation_level: number | null;
      }>(),
  ]);
  const progress = new Map(history.results.map(row => [row.key, row]));
  const levels = escalationDays(settings, 'card-evidence:');
  const people = new Set<string>();
  if (levels.length) {
    for (const { key, person } of items) {
      const record = progress.get(key);
      if ((record?.reminder_step ?? 0) >= settings.reminder_days.length && (record?.escalation_level ?? 0) < levels.length) people.add(person);
    }
  }
  const routes = await escalationRoutes(db, [...people]);
  const runs = new Map<string, string>();
  const rows = items.map(({ key, person, claim, number, postedOn, missing, charge, merchant, amountMinor, currency, employeeName, status }) => {
    const record = progress.get(key);
    let days = settings.reminder_days[record?.reminder_step ?? 0];
    let kind: 'reminder' | 'escalation' = 'reminder';
    if (days === undefined) {
      kind = 'escalation';
      const sent = record?.escalation_level ?? 0;
      if (sent < (routes.get(person)?.levels ?? 0)) days = levels[sent];
    }
    let nextChase: { at: string; kind: typeof kind } | null = null;
    if (days !== undefined) {
      const dueDay = businessDayAfter(postedOn, days);
      const next = runs.get(dueDay) ?? nextReminderRun(at, dueDay, settings);
      runs.set(dueDay, next);
      nextChase = { at: next, kind };
    }
    // The posted charge can be chased before its employee shares the claim.
    const visibleClaim = status !== 'draft' || actor.email === person ? { id: claim, number } : null;
    return { charge, claim: visibleClaim, merchant, amountMinor, currency, person, employeeName, postedOn, missing,
      lastReminderAt: record?.last_reminder_at ?? null, nextChase };
  });
  return { timezone: settings.timezone, rows };
}

/** The hourly run notes open items and sends each due email step on a US business day outside quiet hours.
 * Card evidence ages from its posting date; other tasks age from discovery. Complete evidence closes a card chase. */
export async function runReminders(env: Bindings, at: Date) {
  const db = env.DB, settings = await business(db);
  if (!settings) return;
  const items = await openItems(db, settings);
  if (items.length) await db.batch(items.map(i => db.prepare('INSERT INTO c_reminder_items(key,person,claim_id,first_seen_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING').bind(i.key, i.person, i.claim, at.toISOString())));
  const today = localDate(at.toISOString(), settings.timezone);
  if (!reminderAllowed(at, today, settings)) return;
  const seen = new Map((await db.prepare('SELECT r.key,r.first_seen_at,(SELECT MAX(step) FROM c_reminders s WHERE s.key=r.key) AS sent FROM c_reminder_items r').all<Data>()).results.map(r => [r.key, r]));
  const mail = operatorMail(env);
  for (const item of items) {
    const record = seen.get(item.key)!, age = businessDaysBetween(item.postedOn ?? localDate(record.first_seen_at, settings.timezone), today);
    const due = settings.reminder_days.filter(d => d <= age).length;
    // An overdue imported charge still owes every configured step, each with its own durable delivery identity.
    if (item.postedOn) {
      for (let step = (record.sent ?? 0) + 1; step <= due; step++) await remind(env, mail, item, age, step, record.sent ?? 0, at);
    } else {
      await remind(env, mail, item, age, due, record.sent ?? 0, at);
    }
    await escalate(env, settings, mail, item, age, at);
  }
}

/** Sends the item's reminder for this step once; a step already sent (or none due) sends nothing. */
async function remind(env: Bindings, mail: ReturnType<typeof operatorMail>, item: Open, age: number, step: number, sentStep: number, at: Date) {
  const db = env.DB;
  if (!step || sentStep >= step) return;
  const claimed = await db.prepare('INSERT INTO c_reminders(key,step,person,sent_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING RETURNING key').bind(item.key, step, item.person, at.toISOString()).first();
  if (!claimed) return;
  const link = `${env.AUTH_ORIGIN}/app#/claims/${item.claim}`;
  const words = `${item.action} “${item.title}”: it has waited ${age} business ${age === 1 ? 'day' : 'days'}. Open it in Coaster: ${link}`;
  const sent = mail ? await mail.send({ deliveryId: `reminder-${item.key}-${step}`, from: env.MAIL_FROM ?? '', to: [item.person], subject: `Reminder: ${item.action}`, text: words, html: `<p>${words.replace(link, '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)}<a href="${link}">${link}</a></p>`, headers: {} }) : null;
  await ruleEvent(db, 'reminder', 'reminder-sent', { claim: item.claim }, { item: item.key.startsWith('receipt-question:')?'private-employee-task':item.key, step, to: item.person, businessDays: age, ...(item.postedOn ? { postedOn: item.postedOn, channel: 'email' } : {}), mail: sent?.status ?? 'mail not set up' }).run();
}
