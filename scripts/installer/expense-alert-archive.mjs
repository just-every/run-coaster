import { PortabilityError } from '@runeditrun/rer/modules/portability';

function validDate(value, dateOnly = false) {
  if (typeof value !== 'string') return false;
  const date = new Date(dateOnly ? value + 'T00:00:00Z' : value);
  return Number.isFinite(date.getTime()) && (dateOnly ? date.toISOString().slice(0, 10) : date.toISOString()) === value;
}

/** Check cross-row ownership before a restored hourly worker can send mail. */
export async function validateExpenseAlertArchive(read, claims, revisions) {
  const [people, preferences, deliveries, alerts, reminderItems] = await Promise.all(
    ['c_members', 'c_expense_alert_preferences', 'c_expense_alert_deliveries', 'c_expense_alerts', 'c_reminder_items'].map(table => read(table)),
  );
  const check = ok => { if (!ok) throw new PortabilityError('coaster_expense_alerts', 409); };
  const members = new Map(people.map(member => [member.member_id, member]));
  const claimsById = new Map(claims.map(claim => [claim.id, claim]));
  const savedRevisions = new Set(revisions.map(r => `${r.claim_id}:${r.revision}`));
  const attempts = new Map(deliveries.map(delivery => [delivery.id, delivery]));
  const reminders = new Map(reminderItems.map(item => [item.key, item]));
  for (const preference of preferences) {
    check(members.has(preference.member_id) && Number.isSafeInteger(preference.version) && preference.version > 0);
    check(typeof preference.timezone === 'string' && /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(preference.timezone));
    try { new Intl.DateTimeFormat('en', { timeZone: preference.timezone }); } catch { check(false); }
  }
  for (const delivery of deliveries) {
    check(members.has(delivery.member_id) && validDate(delivery.attempted_at) && (delivery.digest_day === null || validDate(delivery.digest_day, true)));
  }
  for (const alert of alerts) {
    const member = members.get(alert.member_id), claim = claimsById.get(alert.claim_id), attempt = attempts.get(alert.delivery_id);
    check(member && claim && validDate(alert.created_at));
    check(alert.delivery_id === null || (attempt?.member_id === member.member_id && attempt.attempted_at >= alert.created_at));
    if (alert.kind === 'reminder') {
      const item = reminders.get(alert.reminder_key);
      // A missing receipt can move to the remaining draft during automatic
      // submission. The discovery age still belongs to the original expense.
      const movedExpense = item && /^(receipt|card-evidence):/.test(item.key)
        && claimsById.get(item.claim_id)?.employee_email === member.email && claim.employee_email === member.email;
      check(item?.person === member.email && (item.claim_id === claim.id || movedExpense) && alert.claim_revision === null
        && Number.isSafeInteger(alert.reminder_step) && alert.reminder_step > 0
        && Number.isSafeInteger(alert.business_days) && alert.business_days > 0);
    } else {
      check(alert.reminder_key === null && alert.reminder_step === null && alert.business_days === null);
      check(alert.kind === 'submitted' ? savedRevisions.has(`${claim.id}:${alert.claim_revision}`)
        : alert.claim_revision === null && claim.employee_email === member.email);
    }
  }
}
