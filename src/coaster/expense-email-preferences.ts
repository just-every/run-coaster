import { all, authority, commit } from './session';
import { type Business, requireBusiness } from './settings';
import { requireThat, text, type Actor, type Data } from './types';

export type Frequency = 'off' | 'immediate' | 'digest';
export type EmailPreferences = {
  version: number; submissions: Frequency; decisions: Frequency; reminders: Frequency;
  timezone: string; quietFrom: number; quietUntil: number; digestHour: number;
};
const columns = 'version,submissions,decisions,reminders,timezone,quiet_from AS quietFrom,quiet_until AS quietUntil,digest_hour AS digestHour';

export async function emailPreferences(db: D1Database, person: string, business: Business): Promise<EmailPreferences> {
  return await db.prepare(`SELECT ${columns} FROM c_expense_email_preferences WHERE person=?`).bind(person).first<EmailPreferences>() ??
    { version: 0, submissions: 'off', decisions: 'off', reminders: 'immediate', timezone: business.timezone,
      quietFrom: business.quiet_from, quietUntil: business.quiet_until, digestHour: 9 };
}

export async function saveEmailPreferences(db: D1Database, actor: Actor, input: Data) {
  requireThat(actor.kind === 'person' && !actor.delegate && !actor.publicCredential && !actor.doorCredential, 'Sign in as yourself to change your expense emails', 403);
  const business = await requireBusiness(db);
  const frequency = (key: string): Frequency => {
    requireThat(['off', 'immediate', 'digest'].includes(input[key]), 'Choose off, immediate or daily digest for each event');
    return input[key];
  };
  const hour = (key: string) => {
    requireThat(/^(?:[01]?\d|2[0-3])$/.test(String(input[key])), 'Choose whole hours from 0 to 23');
    return Number(input[key]);
  };
  const timezone = text(input.timezone, 'Time zone', 64);
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { requireThat(false, 'Enter a time zone such as America/Los_Angeles'); }
  const version = input.version;
  requireThat(Number.isSafeInteger(version) && version >= 0, 'Reload your preferences before saving');
  const current = { sql: 'COALESCE((SELECT version FROM c_expense_email_preferences WHERE person=?),0)=?', params: [actor.email, version] };
  await commit(db, all(authority(actor, ['employee','bookkeeper','auditor']), current), [
    db.prepare(`INSERT INTO c_expense_email_preferences(person,version,submissions,decisions,reminders,timezone,quiet_from,quiet_until,digest_hour)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(person) DO UPDATE SET version=excluded.version,submissions=excluded.submissions,
      decisions=excluded.decisions,reminders=excluded.reminders,timezone=excluded.timezone,quiet_from=excluded.quiet_from,
      quiet_until=excluded.quiet_until,digest_hour=excluded.digest_hour`)
      .bind(actor.email, version+1, frequency('submissions'), frequency('decisions'), frequency('reminders'), timezone, hour('quietFrom'), hour('quietUntil'), hour('digestHour')),
  ]);
  return emailPreferences(db, actor.email, business);
}
