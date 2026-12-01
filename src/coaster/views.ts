import { accountCoding } from './accounting/coding-corrections';
import { purseHandoffs } from './purse';
import { currentWorkflow } from './workflow-configuration';
import { claimReceiptBytes } from './receipts/claim-storage';
import { policyConfiguration } from './policy-configuration';
import { business } from './settings';
import { expenseAlertPreferences } from './expense-alert-preferences';
import { canSee, claimItems, loadClaim, visible, type Claim } from './claims';
import { categories } from './items';
import { findExceptions, perPersonShares } from './exceptions';
import { bankReturnCodes, batchLines, canRecoverPayment, loadBatch, paymentRecovery, reimbursementDue } from './batches';
import { personalCardBalances } from './cards/liability';
import { requireThat, type Actor, type Data } from './types';
import { delegations } from './delegation';
import { delegateGrants } from './delegates';
import { loadRequest, requestsFor } from './requests';
import { claimComments, openQuestions } from './comments';
import { exportTemplates } from './exports';
import { currentEnvelope } from './approval-envelopes';
import { reviewerAgreement } from './policy-review-feedback';
import { currentRule } from './auto-approval';
import { localDate } from './reports';
import { businessDaysBetween } from './business-days';
import { allowancesFor } from './allowances';
import { policyOn } from './policy';
import { advancesFor, claimAdvance } from './advances';
import { can } from './permissions';
import { departments } from './departments';
import { escalationChains } from './escalation-chains';
import { codingCatalog } from './coding/catalog';
import { cardCorrectionPeriods, correctionsFor } from './accounting/expense-corrections';
import { annotateLines, recordAttributions, type Line } from './agents/attribution';
import { proposalPayload } from './agents';
import { acceptedTravelPerk, travelPerkCategory, travelPerkReview } from './agents/preparations';

/** Everything one person's workspace shows, already narrowed to what they may see. */
export async function workspace(db: D1Database, actor: Actor) {
  const [claims, members, proposals, keys, batches] = await db.batch([
    db.prepare(`SELECT c.id,c.number,c.employee_email,c.approver_email,c.on_behalf_of,c.title,c.status,c.revision,c.version,
      c.total_minor,c.currency,c.prepared_by,c.batch_id,c.created_at,c.updated_at,
      EXISTS(SELECT 1 FROM c_revisions w WHERE w.claim_id=c.id AND json_type(w.snapshot,'$.workflow')='object') AS workflow_history,
      r.submitted_at, ${reimbursementDue('c.id')} AS payment_returned,
      CASE WHEN c.status='draft' OR (c.status='returned' AND c.employee_email=?) THEN (
        SELECT json_group_array(DISTINCT i.project) FROM c_items i WHERE i.claim_id=c.id AND i.project<>''
      ) ELSE (
        SELECT json_group_array(DISTINCT json_extract(i.value,'$.project')) FROM json_each(r.snapshot,'$.items') i
        WHERE json_type(i.value,'$.project')='text' AND json_extract(i.value,'$.project')<>''
      ) END AS projects
      FROM c_claims c LEFT JOIN c_revisions r ON r.claim_id=c.id AND r.revision=c.revision ORDER BY c.number DESC`).bind(actor.email),
    db.prepare('SELECT member_id,email,name,is_employee,is_manager,is_finance,is_auditor,is_admin,is_card_admin,is_bookkeeper,department_id,may_release,is_contractor,approver_email,active FROM c_members ORDER BY name'),
    db.prepare("SELECT id,kind,agent_label,payload,status,created_at,decided_at,result_id FROM c_proposals WHERE for_email=? AND (?=0 OR json_extract(payload,'$.preparation') IS NOT 'card-trip') ORDER BY created_at DESC").bind(actor.email, actor.delegate ? 1 : 0),
    db.prepare('SELECT id,label,created_at,revoked_at FROM c_agent_keys WHERE member_email=? ORDER BY created_at DESC').bind(actor.email),
    db.prepare(`SELECT *,EXISTS(SELECT 1 FROM c_batch_claims bc WHERE bc.batch_id=c_batches.id AND ${reimbursementDue('bc.claim_id')}) AS payment_returned FROM c_batches ORDER BY number DESC`),
  ]);
  const workflowTasks=(await db.prepare("SELECT t.* FROM c_workflow_tasks t JOIN c_claims c ON t.kind='claim' AND c.id=t.record_id AND c.revision=t.revision").all<import('./workflow-routing').Task>()).results;
  const hydrated=(claims.results as (Claim & { projects: string; submitted_at?: string })[]).map(c=>{const tasks=workflowTasks.filter(t=>t.record_id===c.id); return {...c,workflow_tasks:tasks,assigned_emails:tasks.filter(t=>t.status==='waiting').map(t=>t.email),workflow_readers:[...new Set(tasks.flatMap(t=>[t.email,...(t.on_behalf_of?[t.on_behalf_of]:[])]))]};});
  const seen = hydrated.filter(c => canSee(actor, c));
  const names = Object.fromEntries((members.results as Data[]).map(m => [m.email, m.name])), questions = await openQuestions(db);
  // A waiting claim shows its business days since submission against the approval service level (FOLLOWUP-002).
  const settings = await business(db), today = settings && localDate(new Date().toISOString(), settings.timezone);
  const policy = settings && await policyOn(db, today!);
  const waiting = (c: Claim & { submitted_at?: string }) => settings && c.status === 'submitted' && c.submitted_at ? businessDaysBetween(localDate(c.submitted_at, settings.timezone), today!) : null;
  const proposalsForActor = (proposals.results as Data[]).map(p => ({ ...p, payload: proposalPayload(p) }) as Data)
    .filter(p => {
      if (p.payload.preparation === 'travelperk') return actor.roles.employee && !actor.delegate && !actor.publicCredential;
      if (p.payload.preparation === 'close') return actor.roles.owner && !actor.delegate;
      return !actor.delegate || !p.payload.nativeConversation;
    });
  const knownCategories = await categories(db);
  return {
    actor: { email: actor.email, name: actor.name, roles: actor.roles, delegate: actor.delegate ?? null },
    business: settings,
    expenseAlerts: settings && !actor.delegate && (members.results as Data[]).some(m => m.email === actor.email && m.active)
      ? await expenseAlertPreferences(db, actor.email, settings) : null,
    categories: knownCategories,
    coding: await codingCatalog(db),
    policyFields: policy?.rules.filter(r => r.kind === 'required-field').map(r => ({ category: r.category, field: r.field })) ?? [],
    claims: seen.map(c => ({ ...c, projects: (JSON.parse(c.projects) as string[]).sort(), open_questions: questions[c.id] ?? 0, waiting_business_days: waiting(c), over_service_level: settings ? (waiting(c) ?? 0) > settings.service_level_days : false, employee_name: names[c.employee_email] ?? c.employee_email, approver_name: c.approver_email ? names[c.approver_email] ?? c.approver_email : null })),
    names: Object.fromEntries((members.results as Data[]).filter(m => m.active).map(m => [m.email, m.name])),
    financeReviewers: (members.results as Data[]).filter(m => m.active && m.is_finance).map(m => m.email),
    managers: (members.results as Data[]).filter(m => m.active && m.is_manager).map(m => m.email),
    members: can(actor, 'people') ? members.results : (members.results as Data[]).filter(m => m.email === actor.email),
    departments: await departments(db),
    escalationChains: can(actor, 'policy') ? await escalationChains(db) : [],
    proposals: await Promise.all(proposalsForActor.map(async p => p.payload.preparation === 'travelperk' && p.status === 'proposed'
      ? { ...p, payload: { ...p.payload, cardExpenses: await travelPerkReview(db, actor.email, p.payload),
        prefillCategory: travelPerkCategory(settings?.currency, knownCategories)?.name ?? null } } : p)),
    agentKeys: actor.delegate ? [] : keys.results,
    batches: can(actor, 'readAll') ? batches.results : [],
    exportTemplates: can(actor, 'exportFiles') ? await exportTemplates(db) : [],
    delegations: actor.roles.manager || actor.roles.finance ? await delegations(db, actor) : [],
    delegates: await delegateGrants(db, actor),
    requests: await requestsFor(db, actor),
    approvalWorkflow: can(actor, 'settings') ? await currentWorkflow(db) : null,
    approvalEnvelope: actor.roles.owner&&!actor.delegate ? await currentEnvelope(db) : null,
    reviewerAgreement: await reviewerAgreement(db,actor),
    approvalRule: can(actor, 'readAll') ? await currentRule(db) : null,
    allowances: await allowancesFor(db, actor),
    advances: settings ? (await advancesFor(db, actor)).advances : [],
    personalCardBalances: await personalCardBalances(db, actor),
  };
}

/** One claim with its expenses, receipts, every revision, decision and history line. */
export async function claimDetail(db: D1Database, actor: Actor, id: string) {
  const claim = await loadClaim(db, id);
  visible(actor, claim);
  const items = await claimItems(db, claim.id);
  const [revisions, decisions, events, receipts] = await db.batch([
    db.prepare('SELECT revision,submitted_by,submitted_at,total_minor,snapshot FROM c_revisions WHERE claim_id=? ORDER BY revision').bind(claim.id),
    db.prepare('SELECT revision,decision_step,workflow_final,decision,reason,actor_email,on_behalf_of,at,exceptions FROM c_decisions WHERE claim_id=? ORDER BY revision,at,rowid').bind(claim.id),
    db.prepare('SELECT at,actor_email,action,claim_id,detail FROM c_events WHERE claim_id=? ORDER BY seq').bind(claim.id),
    db.prepare('SELECT id,name,media_type,size,sha256,source,uploaded_by,uploaded_at,capture_receipt_id FROM c_receipts WHERE claim_id=? ORDER BY uploaded_at, id').bind(claim.id),
  ]);
  const history = (revisions.results as Data[]).map(r => ({ ...r, snapshot: JSON.parse(r.snapshot) }));
  const submittedReceipts = new Set(history.flatMap(r => (r.snapshot.items as Data[]).map(i => i.receipt?.id ?? i.receipt_id)));
  const hiddenReceipts = new Set((receipts.results as Data[]).filter(r => r.capture_receipt_id && actor.email !== claim.employee_email && !submittedReceipts.has(r.id)).map(r => r.id));
  const shownReceipts = (receipts.results as Data[]).filter(r => !hiddenReceipts.has(r.id)).map(({ capture_receipt_id, ...r }) => r);
  const shownItems = items.map(item => hiddenReceipts.has(item.receipt_id)
    ? { ...item, receipt_id: null, receipt_sha256: null, receipt_name: null, receipt_media: null, receipt_size: null, card_match_basis: null, receipt_resolution: null }
    : actor.email!==claim.employee_email&&['draft','returned'].includes(claim.status)
      ? {...item,receipt_resolution:history.at(-1)?.snapshot.items.find((i:Data)=>i.id===item.id)?.receipt_resolution??null}
      : item);
  const settings = await business(db), known = await categories(db);
  const configured = settings ? await policyConfiguration(db, settings, known, ['draft', 'returned'].includes(claim.status) ? undefined : history.at(-1)?.snapshot.policyVersion) : { categories: known };
  const byId = new Map(configured.categories.map(c => [c.id, c]));
  const exceptions = ['draft', 'returned'].includes(claim.status) && settings
    ? await findExceptions(db, claim, items, settings, known)
    : history.at(-1)?.snapshot.exceptions ?? [];
  // Estimate against actual for each spend request this claim's expenses link to, seen by anyone who sees the claim.
  const linked = [...new Set(items.map(i => i.request_id).filter(Boolean))];
  const requests = await Promise.all(linked.map(async id => ({ ...(await loadRequest(db, id)), claim_minor: items.filter(i => i.request_id === id).reduce((n, i) => n + i.amount_minor, 0) })));
  const codingCorrections = await correctionsFor(db, id);
  const historyLines = (events.results as Data[]).map(e => ({ ...e, detail: JSON.parse(e.detail) }) as Line);
  const trip = actor.email === claim.employee_email && actor.roles.employee && !actor.delegate && !actor.publicCredential
    ? await acceptedTravelPerk(db, actor.email, claim.id) : null;
  return {
    claim, requests, purseHandoffs: await purseHandoffs(db, id), codingCorrections, cardCorrectionPeriods: await cardCorrectionPeriods(db, actor, claim, history.at(-1)?.snapshot.items ?? [], codingCorrections), accountCoding: await accountCoding(db, actor, claim), advance: await claimAdvance(db, claim.id), comments: await claimComments(db, claim.id), items: shownItems.map(({ receipt_sha256, ...item }) => ({ ...item, receipt_sha256, per_person: perPersonShares(item, byId) })), exceptions, receipts: shownReceipts,
    ...(trip ? { trip } : {}),
    revisions: history, decisions: (decisions.results as Data[]).map(d => ({ ...d, exceptions: JSON.parse(d.exceptions) })),
    events: await annotateLines(db, historyLines),
    paymentRecovery: paymentRecovery(historyLines),
    attribution: (await recordAttributions(db, 'claim', [claim.id])).get(claim.id) ?? null,
  };
}

/** Receipt bytes, for anyone who can see a claim (any revision) or proposal holding them. */
export async function receiptFile(db: D1Database, actor: Actor, id: string, inline: boolean, bucket?: R2Bucket) {
  const receipt = await db.prepare('SELECT r.*, p.for_email,p.agent_label,p.payload FROM c_receipts r LEFT JOIN c_proposals p ON p.id=r.proposal_id WHERE r.id=?').bind(id).first<Data>();
  requireThat(receipt, 'Receipt not found', 404);
  if (receipt.claim_id) {
    const claim = await loadClaim(db, receipt.claim_id);
    visible(actor, claim);
    if (receipt.capture_receipt_id && actor.email !== claim.employee_email) {
      const submitted = await db.prepare(`SELECT 1 FROM c_revisions v,json_each(v.snapshot,'$.items') i WHERE v.claim_id=? AND COALESCE(json_extract(i.value,'$.receipt.id'),json_extract(i.value,'$.receipt_id'))=? LIMIT 1`).bind(claim.id, receipt.id).first();
      requireThat(submitted, 'Receipt not found', 404);
    }
  } else {
    requireThat(receipt.for_email === actor.email, 'This receipt is outside your access', 403);
    if (proposalPayload(receipt).nativeConversation) {
      requireThat(actor.kind === 'person' && !actor.delegate && !actor.publicCredential, 'Review this conversation in your own native session', 403);
    }
  }
  const image = String(receipt.media_type).startsWith('image/') && receipt.media_type !== 'image/heic';
  const safeName = String(receipt.name).replace(/[^a-zA-Z0-9._-]/g, '_');
  return new Response(new Uint8Array(await claimReceiptBytes(db, receipt, bucket)), { headers: {
    'content-type': receipt.media_type, 'content-disposition': `${inline && image ? 'inline' : 'attachment'}; filename="${safeName}"`,
    'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store',
  } });
}

/** Finance and auditors read batches. */
const needBatchReader = (actor: Actor) => requireThat(can(actor, 'readAll'), 'Finance, auditor, admin or bookkeeper access required', 403);

export async function batchDetail(db: D1Database, actor: Actor, id: string) {
  needBatchReader(actor);
  const batch = await loadBatch(db, id);
  const [claims, events] = await db.batch([
    db.prepare('SELECT bc.claim_id,bc.revision,bc.amount_minor,c.number,c.title,c.employee_email,c.status FROM c_batch_claims bc JOIN c_claims c ON c.id=bc.claim_id WHERE bc.batch_id=? ORDER BY c.number').bind(id),
    db.prepare('SELECT at,actor_email,action,batch_id,claim_id,detail FROM c_events WHERE batch_id=? ORDER BY seq').bind(id),
  ]) as [D1Result<Data>, D1Result<Data>];
  const { lines, people } = await batchLines(db, id);
  const historyLines = events.results.map(e => ({ ...e, detail: JSON.parse(e.detail) }) as Line);
  const reimbursements = people.map(person => {
    const claim = claims.results.find(c => c.employee_email === person.email && c.amount_minor > 0);
    return { ...person, paymentRecovery: paymentRecovery(historyLines.filter(e => e.claim_id === claim?.claim_id), person.amountMinor) };
  });
  return {
    batch, claims: claims.results, lines, people: reimbursements,
    bankReturnCodes: actor.roles.finance && !actor.delegate && await canRecoverPayment(db, batch) ? bankReturnCodes : [],
    events: await annotateLines(db, historyLines), attribution: (await recordAttributions(db, 'batch', [id])).get(id) ?? null,
  };
}
