import { all, authority, commit } from './session';
import { requireBusiness, type Business } from './settings';
import { requireThat, text, type Actor, type Data } from './types';

type Frequency = 'off' | 'immediate' | 'digest';
export type ExpenseAlertPreferences = {
  submissions: Frequency;
  decisions: Frequency;
  reminders: Exclude<Frequency, 'off'>;
  timezone: string;
  quietFrom: number;
  quietUntil: number;
  version: number;
};

export async function expenseAlertPreferences(db: D1Database, email: string, business: Business): Promise<ExpenseAlertPreferences> {
  return await db.prepare(`SELECT p.submissions,p.decisions,p.reminders,p.timezone,p.quiet_from AS quietFrom,p.quiet_until AS quietUntil,p.version
    FROM c_expense_alert_preferences p JOIN c_members m ON m.member_id=p.member_id AND m.active=1 WHERE m.email=?`)
    .bind(email).first<ExpenseAlertPreferences>() ?? {
      submissions: 'off', decisions: 'off', reminders: 'immediate',
      timezone: business.timezone, quietFrom: business.quiet_from, quietUntil: business.quiet_until, version: 0,
    };
}

export async function saveExpenseAlertPreferences(db: D1Database, actor: Actor, body: Data) {
  requireThat(actor.kind === 'person' && !actor.delegate, 'Only you can change your email alerts', 403);
  const business = await requireBusiness(db);
  const { submissions, decisions, reminders, version } = body;
  requireThat(['off', 'immediate', 'digest'].includes(submissions) && ['off', 'immediate', 'digest'].includes(decisions)
    && ['immediate', 'digest'].includes(reminders), 'Choose a delivery frequency for each alert type');
  requireThat(Number.isInteger(version) && version >= 0, 'Reload your email alert preferences before saving');
  const requestedZone = text(body.timezone, 'Time zone', 64);
  let timezone: string;
  try {
    requireThat(/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(requestedZone), 'Choose a named time zone');
    timezone = new Intl.DateTimeFormat('en', { timeZone: requestedZone }).resolvedOptions().timeZone;
  } catch { requireThat(false, 'Use a time zone such as America/Chicago'); }
  const hour = (value: unknown, label: string) => {
    requireThat((typeof value === 'number' || typeof value === 'string') && /^(?:[01]?[0-9]|2[0-3])$/.test(String(value)),
      `${label} must be an hour from 0 to 23`);
    return Number(value);
  };
  const quietFrom = hour(body.quietFrom, 'Quiet from'), quietUntil = hour(body.quietUntil, 'Quiet until');
  const live = authority(actor, ['owner', 'employee', 'manager', 'finance', 'auditor', 'admin', 'cardAdmin', 'bookkeeper']);
  const member = { sql: 'EXISTS(SELECT 1 FROM c_members WHERE email=? AND active=1)', params: [actor.email] };
  const auth = all(live, member);
  await commit(db, all(auth, { sql: `COALESCE((SELECT p.version FROM c_expense_alert_preferences p JOIN c_members m
    ON m.member_id=p.member_id WHERE m.email=?),0)=?`, params: [actor.email, version] }), [
    db.prepare(`INSERT INTO c_expense_alert_preferences(member_id,submissions,decisions,reminders,timezone,quiet_from,quiet_until,version)
      SELECT member_id,?,?,?,?,?,?,? FROM c_members WHERE email=?
      ON CONFLICT(member_id) DO UPDATE SET submissions=excluded.submissions,decisions=excluded.decisions,reminders=excluded.reminders,
        timezone=excluded.timezone,quiet_from=excluded.quiet_from,quiet_until=excluded.quiet_until,version=excluded.version`)
      .bind(submissions, decisions, reminders, timezone, quietFrom, quietUntil, version + 1, actor.email),
    db.prepare(`DELETE FROM c_expense_alerts WHERE delivery_id IS NULL AND member_id=(SELECT member_id FROM c_members WHERE email=?)
      AND CASE kind WHEN 'submitted' THEN ?='off' WHEN 'reminder' THEN 0 ELSE ?='off' END`)
      .bind(actor.email, submissions, decisions),
  ]);
  return expenseAlertPreferences(db, actor.email, business);
}
