import { Buffer } from 'node:buffer';
import { canonicalJson, sha256 } from '../../modules/import-kit/src/d1/index';
import { sourceIdentity } from '../../modules/import-kit/src/provenance/identity';
import { event } from '../events';
import { ownerPolicyVersion } from '../policy-configuration';
import { all, authority, commit, type Sql } from '../session';
import { refuseConcurConfigurationData } from './concur-custody';
import { requireBusiness } from '../settings';
import { now, requireThat, uid, type Actor, type Data } from '../types';

export const expensifyMemberIdentity = (address: string) => sourceIdentity('main', 'expensify', 'policy-member', address);

const object = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v);
const address = (v: unknown) => typeof v === 'string' && v.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.trim()) ? v.trim().toLowerCase() : null;
const label = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim() && v.length <= max;
const inList = 'IN (SELECT value FROM json_each(?))';
const tagDimension = 'expensify:tags';

type Entity = 'members' | 'approvers' | 'categories' | 'tags' | 'reportFields' | 'taxRates' | 'metadata';
type ReceiptRow = { entity: Entity; id: string; reason: string };
type Counts = Record<Entity, { input: number; carried: number; notCarried: number }>;

/** The policy getter lists workspace members but does not export sign-in credentials or invitation state. */
export async function expensifyPolicy(db: D1Database, actor: Actor, op: string, b: Data) {
  requireThat(!actor.delegate, 'Only the native owner imports an active roster', 403);
  const business = await requireBusiness(db);
  requireThat(typeof b.policyExport === 'string' && Buffer.byteLength(b.policyExport) <= 2_000_000, 'Choose an Expensify policy JSON file of at most 2 MB');
  const input = JSON.parse(b.policyExport);
  refuseConcurConfigurationData(input, 'Expensify');
  const policyId = b.mapping?.policyId;
  const taxCode = b.mapping?.taxCode;
  requireThat(object(input) && input.responseCode === 200 && object(input.policyInfo), 'Choose a successful Expensify policy getter response');
  requireThat(typeof policyId === 'string' && Object.hasOwn(input.policyInfo, policyId) && object(input.policyInfo[policyId]), 'Select a workspace by its policy ID');
  requireThat(b.mapping?.activeRoster === true, 'Confirm the selected workspace roster represents current members');
  requireThat(label(taxCode, 40), 'Choose the Coaster tax code to use for categories without one');
  const policy = input.policyInfo[policyId];
  const list = (data: Data, field: string): unknown[] => {
    const rows = data[field] ?? [];
    requireThat(Array.isArray(rows) && rows.length <= 500, `Expected up to 500 ${field} in the Expensify policy response`);
    return rows;
  };
  requireThat(Array.isArray(policy.employees), 'The selected policy response must include employees');
  const employees = list(policy, 'employees');
  const addresses = [...new Set(employees.flatMap(row => object(row) && address(row.email) ? [address(row.email)!] : []))];
  const selected = JSON.stringify(addresses);
  const identities = JSON.stringify(addresses.map(expensifyMemberIdentity));
  const checks = [
    { sql: `SELECT email,active,is_employee,is_manager,is_admin,is_auditor,is_finance,is_bookkeeper,is_card_admin,approver_email FROM c_members WHERE email ${inList} ORDER BY email`, param: selected },
    { sql: `SELECT email,status,role FROM oa_operators WHERE lower(email) ${inList} ORDER BY email`, param: selected },
    { sql: `SELECT identity FROM ik_d1_erased_sources WHERE destination='main' AND identity ${inList} ORDER BY identity`, param: identities },
    { sql: `SELECT name,account_code,tax_code,active FROM c_categories WHERE name ${inList} ORDER BY name`, param: JSON.stringify(list(policy, 'categories').flatMap(row => object(row) && label(row.name, 100) ? [row.name] : [])) },
    { sql: 'SELECT id,kind,active FROM c_coding_dimensions WHERE name=? OR id=? ORDER BY id', param: 'Expensify tags', extra: tagDimension },
    { sql: "SELECT name,active,parent_value_id FROM c_coding_values WHERE dimension_id=? ORDER BY name,id", param: tagDimension },
  ];
  const queries = checks.map(({ sql, param, extra }) => ({ sql, params: extra === undefined ? [param] : [param, extra] }));
  const snapshots = await db.batch(queries.map(q => db.prepare(q.sql).bind(...q.params)));
  const [native, accounts, retired, categories, dimensions, tags] = snapshots.map(s => s.results as Data[]);
  const memberByEmail = new Map(native.map(row => [row.email, row]));
  const accountByEmail = new Map(accounts.map(row => [row.email.toLowerCase(), row]));
  const retiredIds = new Set(retired.map(row => row.identity));
  const counts = Object.fromEntries(['members', 'approvers', 'categories', 'tags', 'reportFields', 'taxRates', 'metadata'].map(kind => [kind, { input: 0, carried: 0, notCarried: 0 }])) as Counts;
  const notCarried: ReceiptRow[] = [], fieldNotes: ReceiptRow[] = [];
  const record = (entity: Entity, id: string, reason?: string) => {
    counts[entity].input++;
    if (reason) {
      counts[entity].notCarried++;
      notCarried.push({ entity, id, reason });
    } else counts[entity].carried++;
  };
  const fields = (entity: Entity, id: string, row: Data, allowed: string[]) => {
    for (const key of Object.keys(row).filter(key => !allowed.includes(key))) fieldNotes.push({ entity, id, reason: `Field ${key} has no verified Coaster equivalent` });
  };

  const roster = employees.map((row, index) => {
    const member = object(row) ? row : {};
    return { id: `employees[${index}]`, member, email: address(member.email), manager: address(member.submitsTo) };
  });
  const occurrences = new Map<string, number>();
  for (const row of roster) if (row.email) occurrences.set(row.email, (occurrences.get(row.email) ?? 0) + 1);
  const memberReason = (row: typeof roster[number]) => {
    if (!row.email || !['admin', 'user', 'auditor'].includes(row.member.role)) return 'Invalid member email or unsupported workspace role';
    if (occurrences.get(row.email)! > 1) return 'The workspace contains conflicting or repeated rows for this member';
    if (retiredIds.has(expensifyMemberIdentity(row.email))) return 'This person was erased in Coaster';
    const m = memberByEmail.get(row.email), a = accountByEmail.get(row.email);
    if (!a && m && (m.is_finance || m.is_card_admin || m.is_bookkeeper ||
        m.is_manager)) {
      return 'Creating a sign-in would activate additional native roles';
    }
    if (a?.status === 'active' && a.role === 'owner') return;
    if (a && (a.status !== 'active' || a.role !== (row.member.role === 'admin' ? 'admin' : 'member'))) return 'An existing sign-in account has a different role or is not active';
    if (m && (m.active !== 1 || Boolean(m.is_employee) !== (row.member.role !== 'auditor') || Boolean(m.is_admin) !== (row.member.role === 'admin') || Boolean(m.is_auditor) !== (row.member.role === 'auditor'))) return 'An existing Coaster member has different access';
  };
  const decisions = roster.map(row => ({ ...row, reason: memberReason(row) }));
  const accepted = new Set(decisions.filter(row => !row.reason).map(row => row.email));
  const auditorEmails = new Set(decisions.filter(row => row.member.role === 'auditor').map(row => row.email));
  const approverFor = (row: typeof decisions[number]) => {
    if (!row.member.submitsTo) return null;
    const m = row.manager && memberByEmail.get(row.manager);
    if (row.reason || row.member.role === 'auditor' || !row.manager || row.manager === row.email || !accepted.has(row.manager) || auditorEmails.has(row.manager)) return { reason: 'The approver must be a different, importable member of this workspace' };
    if (m && !m.is_manager) return { reason: 'The existing Coaster person does not have manager access' };
    const current = memberByEmail.get(row.email!);
    if (current && current.approver_email !== row.manager) return { reason: 'The existing Coaster approval route differs' };
    return { email: row.manager };
  };
  const assignments = decisions.map(row => ({ ...row, approver: approverFor(row) }));
  const managers = new Set(assignments.flatMap(row => row.approver?.email ? [row.approver.email] : []));
  const newMembers: Data[] = [], newAccounts: Data[] = [];
  for (const row of assignments) {
    record('members', row.id, row.reason);
    if (row.approver) record('approvers', row.id, row.approver.reason);
    fields('members', row.id, row.member, ['email', 'role', 'submitsTo', 'fullName']);
    if (row.reason) continue;
    const email = row.email!;
    const incomingName = row.member.fullName;
    const name = label(incomingName, 120) ? incomingName : email;
    if (!label(incomingName, 120)) {
      fieldNotes.push({ entity: 'members', id: row.id, reason: 'The policy response has no usable display name. New members use their address.' });
    }
    const account = accountByEmail.get(email);
    if (account?.role === 'owner') fieldNotes.push({ entity: 'members', id: row.id, reason: 'The installation owner retains their owner access' });
    if (!memberByEmail.has(email)) newMembers.push({
      email, name, employee: Number(row.member.role !== 'auditor'), admin: Number(row.member.role === 'admin'), manager: Number(managers.has(email)),
      auditor: Number(row.member.role === 'auditor'), approver: row.approver?.email ?? null,
    });
    if (!account) newAccounts.push({ id: uid(), email, name, role: row.member.role === 'admin' ? 'admin' : 'member' });
  }

  const nativeCategories = new Map(categories.map(row => [row.name, row])), newCategories: Data[] = [];
  const categoryRows = list(policy, 'categories');
  categoryRows.forEach((row, i) => {
    const id = `categories[${i}]`;
    if (!object(row) || !label(row.name, 100) || !label(row.glCode, 40) || typeof row.enabled !== 'boolean') {
      record('categories', id, 'Category needs a name, GL code and enabled state');
      return;
    }
    if (categoryRows.some((other, j) => i !== j && object(other) && other.name === row.name)) {
      record('categories', id, 'The workspace contains duplicate category names');
      return;
    }
    fields('categories', id, row, ['name', 'glCode', 'enabled']);
    const found = nativeCategories.get(row.name);
    const active = Number(row.enabled);
    if (found && (found.account_code !== row.glCode || found.tax_code !== taxCode || found.active !== active)) {
      record('categories', id, 'The existing Coaster category has different coding or availability');
      return;
    }
    record('categories', id);
    if (!found) newCategories.push({ id: uid(), name: row.name, code: row.glCode, active, lodging: Number(/\b(lodging|hotels?|motels?)\b/i.test(row.name)) });
  });
  const nativeTags = new Map(tags.filter(row => row.parent_value_id === null).map(row => [row.name, row])), newTags: Data[] = [];
  const tagRows = list(policy, 'tags');
  const usableDimension = !dimensions.length || dimensions.length === 1 && dimensions[0].id === tagDimension && dimensions[0].kind === 'tag' && dimensions[0].active;
  tagRows.forEach((row, i) => {
    const id = `tags[${i}]`;
    if (object(row) && Array.isArray(row.tags)) {
      list(row, 'tags').forEach((_, j) => record('tags', `${id}.tags[${j}]`, 'Grouped tags need an explicit Coaster dimension mapping'));
      record('metadata', id, 'Grouped tag configuration needs an explicit Coaster dimension mapping');
      return;
    }
    if (!object(row) || !label(row.name, 100) || typeof row.enabled !== 'boolean' || !usableDimension || row.name.includes(':')) {
      record('tags', id, 'Tag needs a single-level name, enabled state and an available Expensify tags dimension');
      return;
    }
    if (tagRows.some((other, j) => i !== j && object(other) && other.name === row.name)) {
      record('tags', id, 'The workspace contains duplicate tag names');
      return;
    }
    fields('tags', id, row, ['name', 'enabled', ...row.glCode === '' ? ['glCode'] : []]);
    const found = nativeTags.get(row.name), active = Number(row.enabled);
    if (found && found.active !== active) record('tags', id, 'The existing Coaster tag has different availability');
    else {
      record('tags', id);
      if (!found) newTags.push({ id: uid(), name: row.name, active });
    }
  });
  list(policy, 'reportFields').forEach((_, i) => record('reportFields', `reportFields[${i}]`, 'Report formulas and custom fields need an explicit Coaster mapping'));
  if (object(policy.tax)) {
    list(policy.tax, 'rates').forEach((_, i) => record('taxRates', `tax.rates[${i}]`, 'Tax rates need a verified Coaster ledger mapping'));
    for (const key of Object.keys(policy.tax).filter(k => k !== 'rates')) record('metadata', `tax.${key}`, 'Tax configuration needs a verified Coaster ledger mapping');
  } else if (policy.tax != null) record('metadata', 'tax', 'Unrecognized tax configuration');
  for (const key of Object.keys(policy).filter(k => !['employees', 'categories', 'tags', 'reportFields', 'tax'].includes(k))) {
    record('metadata', key, 'No verified Coaster equivalent for this workspace field');
  }
  for (const key of Object.keys(input.policyInfo).filter(k => k !== policyId)) record('metadata', key, 'Workspace not selected. Preview this policy ID separately.');
  for (const key of Object.keys(input).filter(k => !['policyInfo', 'responseCode'].includes(k))) record('metadata', key, 'No verified Coaster equivalent for this response field');

  const summary = { counts, notCarried, fieldNotes };
  const fingerprint = sha256(canonicalJson({ version: 1, file: sha256(b.policyExport), policyId, taxCode, counts, notCarried, fieldNotes }));
  if (op === 'preview') return { fingerprint, summary };
  requireThat(b.fingerprint === fingerprint, 'The policy file, mapping or reconciliation changed. Preview again.', 409);
  const changed = [newMembers, newAccounts, newCategories, newTags].some(rows => rows.length);
  if (!changed) return { fingerprint, summary, changed };
  const at = now();
  const guards: Sql[] = queries.map((query, i) => {
    const rows = snapshots[i].results;
    if (!rows.length) return { sql: `NOT EXISTS (${query.sql})`, params: query.params };
    const columns = Object.keys(rows[0] as object).map(key => `json_extract(value,'$.${key}')`).join(',');
    return {
      sql: `NOT EXISTS(SELECT * FROM (${query.sql}) EXCEPT SELECT ${columns} FROM json_each(?)) AND (SELECT COUNT(*) FROM (${query.sql}))=?`,
      params: [...query.params, JSON.stringify(rows), ...query.params, rows.length],
    };
  });
  await commit(db, all(authority(actor, 'owner'), ...guards), [
    db.prepare(`INSERT INTO c_members(email,name,is_employee,is_manager,is_finance,is_admin,is_auditor,approver_email,active,updated_at)
      SELECT value->>'email',value->>'name',value->>'employee',value->>'manager',0,value->>'admin',value->>'auditor',value->>'approver',1,? FROM json_each(?)`).bind(at, JSON.stringify(newMembers)),
    db.prepare(`INSERT INTO oa_operators(id,email,display_name,role,status,created_at)
      SELECT value->>'id',value->>'email',value->>'name',value->>'role','active',? FROM json_each(?)`).bind(Date.now(), JSON.stringify(newAccounts)),
    db.prepare(`INSERT INTO c_categories(id,name,account_code,tax_code,active,receipt_always)
      SELECT value->>'id',value->>'name',value->>'code',?,value->>'active',value->>'lodging' FROM json_each(?)`).bind(taxCode, JSON.stringify(newCategories)),
    ...(newCategories.length ? ownerPolicyVersion(db, actor.email, business.timezone, at) : []),
    ...(newTags.length && !dimensions.length ? [db.prepare("INSERT INTO c_coding_dimensions(id,name,kind,source,updated_at) VALUES(?,'Expensify tags','tag','native',?)").bind(tagDimension, at)] : []),
    ...(newTags.length ? [
      db.prepare(`INSERT INTO c_coding_values(id,dimension_id,name,active,updated_at)
        SELECT value->>'id',?,value->>'name',value->>'active',? FROM json_each(?)`).bind(tagDimension, at, JSON.stringify(newTags)),
      db.prepare('UPDATE c_coding_version SET version=version+1 WHERE id=1'),
    ] : []),
    event(db, actor, 'expensify-policy-imported', {}, { channel: 'import', counts: summary.counts }),
  ]);
  return { fingerprint, summary, changed };
}
