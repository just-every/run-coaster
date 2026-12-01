// AGENT-005: read the actual submitted evidence in the approver's claim panel.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { api } from './browser-journey.mjs'

export async function inspectPolicyReview(person, origin, claimId, width, evidence, shots, phase='submitted') {
 const {page,context}=person,detail=await api(context,origin,`claims/${claimId}`)
 const frozen=detail.revisions.at(-1).snapshot.policyReview
 const section=page.getByRole('region',{name:'Policy review',exact:true})
 await section.getByRole('heading',{name:`Policy review · revision ${detail.claim.revision}`,exact:true}).waitFor()
 assert.equal(frozen.recommendations.length,detail.revisions.at(-1).snapshot.items.length)
 assert.match(await section.innerText(),/This advice grants no approval/)
 for(const r of frozen.recommendations){
  for(const reason of r.reasons)assert.ok((await section.innerText()).includes(reason.message),'AGENT-005 actual evaluator reason is visible')
 }
 for(const disclosure of await section.getByText('Review evidence',{exact:true}).all())if(!await disclosure.evaluate(el=>el.parentElement.open))await disclosure.click()
 for(const r of frozen.recommendations)if(r.evidence.receipt)assert.ok((await section.innerText()).includes(r.evidence.receipt.sha256),'AGENT-005 exact receipt citation is visible')
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`AGENT-005 no overflow at ${width}`)
 const path=join(evidence,`policy-review-${phase}-${width}.jpg`);await section.screenshot({path,type:'jpeg',quality:85});shots.push({screen:`policy-review-${phase}`,viewport:width,path})
 return frozen
}

/** AGENT-005 / FEED-004: owner consent and both per-expense approval forms in
 * native screens. Set-up calls use the same signed-in public API as the app. */
export async function policyAgentScreens(browser,root,server,evidence){
 const {readFile}=await import('node:fs/promises'),{session,PEOPLE}=await import('./browser-journey.mjs'),{assertAccessible}=await import('./browser-accessibility.mjs');
 const origin=server.origin,run=Date.now();
 for(const width of [1440,390]){
  const owner=await session(browser,root,origin,'owner',width),employee=await session(browser,root,origin,'employee',width),manager=await session(browser,root,origin,'manager',width),finance=await session(browser,root,origin,'finance',width);
  try{
   const state=await api(owner.context,origin,'state'),category=state.categories.find(c=>c.name==='Meals').id,currency=state.business.currency;
   const rules=await api(owner.context,origin,'coding/automatic/rules');
   if(!rules.rules.some(r=>r.merchant==='Lunch'&&r.active))await api(owner.context,origin,'coding/automatic/rules',{version:rules.version,scope:'finance',merchant:'Lunch',coding:{category},active:true});
   const shot=async(page,name,target=page)=>{await assertAccessible(page,`${name} at ${width}`);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`${name} fits ${width}`);await target.screenshot({path:join(evidence,`${name}-${width}.png`)});};
   await owner.page.goto(origin+'/app#/settings');await owner.page.reload();
   const envelope=owner.page.getByRole('region',{name:'Policy agent envelope',exact:true});
   await envelope.getByLabel('Enable the policy agent envelope',{exact:true}).check();await envelope.getByLabel('Envelope expense limit',{exact:true}).fill('100.00');
   const consent=envelope.getByLabel('I authorize qualifying approvals on my behalf',{exact:true});assert.equal(await consent.isChecked(),false);await consent.check();
   await shot(owner.page,'policy-agent-consent',envelope);
   await Promise.all([owner.page.waitForResponse(r=>r.url().endsWith('/settings/approval-envelope')&&r.status()===200),envelope.getByRole('button',{name:'Save policy agent envelope',exact:true}).click()]);
   const granted=(await api(owner.context,origin,'state')).approvalEnvelope;assert.equal(granted.enabled,1);
   await api(owner.context,origin,'settings/audit-sample',{percent:'100'});
   async function original(name,fixture,merchant,total,date){
    const storedName=`${name}-${run}.png`;
    if(width===390){fixture+=5;date=date.replace('-10-','-09-');}
    await employee.page.goto(origin+'/app#/claims');await employee.page.reload();
    const inbox=employee.page.getByRole('region',{name:'Receipt inbox',exact:true});
    await inbox.getByLabel('Upload receipts',{exact:true}).setInputFiles({name:`${name}-${run}.png`,mimeType:'image/png',buffer:Buffer.concat([await readFile(`tests/fixtures/policy-review/synthetic-coaster-${fixture}.png`),Buffer.from(`\nsynthetic-coaster-${width}-${run}\n`)])});
    const row=inbox.locator('.receipt-inbox-list > li').filter({has:employee.page.getByRole('link',{name:storedName,exact:true})});await row.getByRole('link',{name:storedName,exact:true}).waitFor();
    const receipt=(await api(employee.context,origin,'receipt-inbox')).receipts.find(r=>r.name===storedName);
    await api(employee.context,origin,`receipt-inbox/${receipt.id}/card-match`,{expectedSequence:receipt.lifecycleSequence,enabled:true,merchant,date,total,currency,notice:receipt.matchChoice.notice});return receipt.id;
   }
   async function statement(name,rows){
    const issuer=`${name} ${width} ${run}`;await api(owner.context,origin,'statements/cards',{issuer,last4:'1111',employee:PEOPLE.employee});
    // The fresh installation needs only scenario/width/row identity. A timestamp plus row index can look like a valid card number during restore.
    const body={format:'csv',name:`${name}-${width}.csv`,issuer,category,content:'Date,Merchant,Amount,Id\n'+rows.map(([merchant,amount,date],i)=>`${width===390?date.replace('-10-','-09-'):date},${merchant},${amount},synthetic-coaster-${width}-${name}-${i}`).join('\n'),mapping:{dateFormat:'YYYY-MM-DD',sign:'purchases-positive',postedDate:'Date',description:'Merchant',amount:'Amount',transactionId:'Id',wholeFileLast4:'1111'}};
    const preview=await api(owner.context,origin,'statements/preview',body);return api(owner.context,origin,'statements/commit',{...body,fingerprint:preview.fingerprint});
   }
   async function submitMixed(job,flagged){
    let detail=await api(employee.context,origin,`claims/${job.claims[0]}`),item=detail.items.find(i=>i.merchant===flagged);
    const changed=await api(employee.context,origin,`claims/${detail.claim.id}/items`,{version:detail.claim.version,item:item.id,kind:'receipt',date:item.spent_on,merchant:item.merchant,amount:(item.amount_minor/100).toFixed(2),receipt:item.receipt_id,category,explanation:'This expense needs a person to review its exception'});
    await employee.page.goto(origin+`/app#/claims/${changed.id}`);await employee.page.reload();
    const [response]=await Promise.all([employee.page.waitForResponse(r=>r.url().endsWith(`/claims/${changed.id}/submit`)),employee.page.getByRole('button',{name:'Submit for approval',exact:true}).click()]);
    assert.equal(response.status(),200,await response.text());
    return api(manager.context,origin,`claims/${changed.id}`);
   }
   await original(`synthetic-coaster-agent-lunch-${width}.png`,6001,'Lunch','60.00','2026-10-02');await original(`synthetic-coaster-agent-dinner-${width}.png`,6002,'Dinner','180.00','2026-10-02');
   const mixed=await statement('agent',[['Lunch','60.00','2026-10-02'],['Dinner','180.00','2026-10-02']]);const tick=await server.scheduled();assert.equal(tick.status,200);
   const detail=await submitMixed(mixed,'Dinner');assert.equal(detail.claim.status,'submitted');assert.equal(detail.revisions.at(-1).snapshot.expenseApprovals.length,1);assert.equal(detail.revisions.at(-1).snapshot.expenseApprovals[0].source,'agent');
   await manager.page.goto(origin+`/app#/approvals/${detail.claim.id}`);await manager.page.reload();
   const review=manager.page.getByRole('region',{name:'Policy review',exact:true});await review.getByText(`Approved by policy agent v${granted.version}`,{exact:true}).waitFor();await review.getByText('Coding needs review.',{exact:false}).waitFor();
   await review.getByRole('button',{name:'Agree with Lunch recommendation',exact:true}).click();await review.getByRole('button',{name:'Disagree with Dinner recommendation',exact:true}).click();await review.getByText(/\(50.0%\)/).waitFor();
   for(const disclosure of await review.getByText('Review evidence',{exact:true}).all())await disclosure.click();await shot(manager.page,'policy-agent-cited-review',review);
   await owner.page.reload();await envelope.getByLabel('Enable the policy agent envelope',{exact:true}).uncheck();
   await Promise.all([owner.page.waitForResponse(r=>r.url().endsWith('/settings/approval-envelope')&&r.status()===200),envelope.getByRole('button',{name:'Save policy agent envelope',exact:true}).click()]);
   await envelope.getByText('No active approval envelope',{exact:true}).waitFor();await shot(owner.page,'policy-agent-revoked',envelope);
   await original(`synthetic-coaster-agent-next-${width}.png`,6003,'Lunch','60.00','2026-10-03');const next=await statement('revoked',[['Lunch','60.00','2026-10-03']]);await server.scheduled();
   let nextDetail=await api(employee.context,origin,`claims/${next.claims[0]}`);const nextClaim=await api(employee.context,origin,`claims/${nextDetail.claim.id}/submit`,{version:nextDetail.claim.version});assert.equal(nextClaim.status,'submitted');nextDetail=await api(manager.context,origin,`claims/${nextClaim.id}`);assert.equal(nextDetail.revisions[0].snapshot.expenseApprovals,undefined);assert.equal(nextDetail.revisions[0].snapshot.policyReview.recommendations[0].evidence.agentEligible,true);
   // Same mixed-report foundation, now with APPROVE-004's rule instead of an envelope.
   const policy=(await api(owner.context,origin,'policy')).versions[0];
   await api(owner.context,origin,'policy',{rules:[...policy.rules.map(r=>'limit_minor'in r?{...r,limit:(r.limit_minor/100).toFixed(2)}:r),...policy.rules.some(r=>r.kind==='blocked-merchant'&&r.merchant==='Flagged Dinner')?[]:[{kind:'blocked-merchant',merchant:'Flagged Dinner',hard:false}]]});
   const rule=await api(owner.context,origin,'settings/approval-rule',{enabled:true,limit:'75.00'});
   await original(`synthetic-coaster-rule-lunch-${width}.png`,6004,'Lunch','40.00','2026-10-02');await original(`synthetic-coaster-rule-dinner-${width}.png`,6005,'Flagged Dinner','40.00','2026-10-20');
   const cards=await statement('rule',[['Lunch','40.00','2026-10-02'],['Flagged Dinner','40.00','2026-10-20']]);await server.scheduled();const cardClaim=await submitMixed(cards,'Flagged Dinner');assert.equal(cardClaim.claim.status,'submitted');assert.equal(cardClaim.revisions[0].snapshot.expenseApprovals[0].actor,`rule v${rule.version}`);
   await manager.page.goto(origin+`/app#/approvals/${cardClaim.claim.id}`);await manager.page.reload();await review.getByText(`Approved by rule v${rule.version}`,{exact:true}).waitFor();await shot(manager.page,'card-rule-mixed-review',review);
   await finance.page.goto(origin+'/app#/batches');await finance.page.reload();const sample=finance.page.getByRole('region',{name:'Audit sample',exact:true});await sample.getByText(new RegExp(`rule v${rule.version}.*expense approval`)).waitFor();await shot(finance.page,'card-expense-audit-sample',sample);
   const sampled=sample.locator('li').filter({has:finance.page.locator(`a[href="#/approvals/${cardClaim.claim.id}"]`)}),finding=`Synthetic Coaster ${width}: card statement and receipt agree`;
   await sampled.getByLabel('Expense outcome',{exact:true}).selectOption('clean');await sampled.getByLabel('Expense finding',{exact:true}).fill(finding);
   const [findingResponse]=await Promise.all([finance.page.waitForResponse(r=>r.url().endsWith('/audit-samples/finding')&&r.request().method()==='POST'),sampled.getByRole('button',{name:'Record expense finding',exact:true}).click()]);assert.equal(findingResponse.status(),200,await findingResponse.text());
   await sampled.getByText(new RegExp(finding)).waitFor();await finance.page.reload();await sampled.getByText(new RegExp(finding)).waitFor();assert.equal(await sampled.getByRole('button',{name:'Record expense finding',exact:true}).count(),0);
   await shot(finance.page,'card-expense-audit-finding',sample);
   await api(owner.context,origin,'settings/approval-rule',{enabled:false});
  }finally{await owner.context.close();await employee.context.close();await manager.context.close();await finance.context.close();}
 }
}

/** POLICY-001 through the employee expense form and finance policy settings. */
export async function hotelCapScreens(browser, root, origin) {
 const { session } = await import('./browser-journey.mjs');
 const owner = await session(browser, root, origin, 'owner', 390);
 const finance = await session(browser, root, origin, 'finance', 390);
 const employee = await session(browser, root, origin, 'employee', 390);
 const manager = await session(browser, root, origin, 'manager', 390);
 try {
  const category = await api(owner.context, origin, 'settings/categories', { name: 'Lodging', accountCode: '6200', taxCode: 'GST' });
  await finance.page.goto(origin + '/app#/settings');
  const settings = finance.page.getByRole('region', { name: 'Expense policy', exact: true });
  await settings.getByLabel('Rule', { exact: true }).selectOption('nightly-hotel-cap');
  await settings.getByLabel('Default nightly hotel cap', { exact: true }).fill('175.00');
  const [published] = await Promise.all([
   finance.page.waitForResponse(r => r.url().endsWith('/api/coaster/policy') && r.request().method() === 'POST'),
   settings.getByRole('button', { name: 'Publish with this rule', exact: true }).click(),
  ]);
  assert.equal(published.status(), 200, await published.text());

  const claim = await api(employee.context, origin, 'claims', { title: 'Denver hotel cap' });
  await employee.page.goto(origin + `/app#/claims/${claim.id}`);
  await employee.page.reload();
  await employee.page.getByRole('button', { name: 'Add expense', exact: true }).click();
  const form = employee.page.locator('form.item-form');
  await form.getByLabel('Merchant', { exact: true }).fill('Denver room');
  await form.getByLabel('Amount', { exact: true }).fill('412.80');
  await form.getByLabel('Category', { exact: true }).selectOption(category.id);
  await form.getByLabel('Lodging city', { exact: true }).fill('Denver');
  await form.getByLabel('Nightly room rate', { exact: true }).fill('179.00');
  await form.getByLabel('Receipt photo or PDF', { exact: true }).setInputFiles('tests/fixtures/receipts/hotel.png');
  await form.getByLabel('Explanation for your approver', { exact: true }).fill('Client meeting at this hotel');
  await form.getByRole('button', { name: 'Add expense', exact: true }).click();
  await employee.page.getByText('Denver · AUD 179.00 a night', { exact: true }).waitFor();
  await employee.page.getByText('Over the nightly hotel cap', { exact: true }).waitFor();
  const [sent] = await Promise.all([
   employee.page.waitForResponse(r => r.url().endsWith(`/claims/${claim.id}/submit`)),
   employee.page.getByRole('button', { name: 'Submit for approval', exact: true }).click(),
  ]);
  assert.equal(sent.status(), 200, await sent.text());
  const submitted = await sent.json();
  await api(manager.context, origin, `claims/${claim.id}/decision`, { revision: submitted.revision, version: submitted.version, decision: 'approved', acknowledge: true });
  const approved = await api(manager.context, origin, `claims/${claim.id}`);
  assert.equal(approved.claim.status, 'approved');

  async function preview(person) {
   const replay = person.page.getByRole('region', { name: 'Policy replay assistant', exact: true });
   await replay.getByLabel('Proposed rule', { exact: true }).selectOption('nightly-hotel-cap');
   assert.equal(await replay.getByLabel('Default nightly hotel cap', { exact: true }).inputValue(), '175.00');
   await replay.getByLabel('City overrides', { exact: true }).fill('Denver = 215.00');
   await replay.getByRole('button', { name: 'Update hotel cap in proposal', exact: true }).click();
   await replay.getByLabel('Estimated review minutes per exception', { exact: true }).fill('4');
   await replay.getByRole('button', { name: 'Preview proposed rules', exact: true }).click();
   await replay.getByText('Affected claims (1)', { exact: true }).click();
   await replay.getByText('After: No configurable exception', { exact: true }).waitFor();
   return replay.getByRole('button', { name: 'Adopt previewed rules', exact: true });
  }
  assert.equal(await (await preview(finance)).count(), 0);
  assert.equal(await finance.page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await owner.page.goto(origin + '/app#/settings');
  const adopt = await preview(owner);
  const [adopted] = await Promise.all([
   owner.page.waitForResponse(r => r.url().endsWith('/api/coaster/policy/advice/adopt')),
   adopt.click(),
  ]);
  assert.equal(adopted.status(), 200, await adopted.text());
  const after = await api(manager.context, origin, `claims/${claim.id}`);
  assert.deepEqual(after.revisions, approved.revisions);
  assert.deepEqual(after.decisions, approved.decisions);
 } finally {
  await Promise.all([owner.context.close(), finance.context.close(), employee.context.close(), manager.context.close()]);
 }
}

/** Public CLI proof that restored approval authority has its exact frozen evidence. */
export async function policyReviewArchive(root){
 const {command,fresh,freePort}=await import('./browser-runtime.mjs'),{rows,records,tampered}=await import('./browser-archive.mjs'),{copyFile,mkdir,writeFile,rm}=await import('node:fs/promises');
 let destination;
 try{
  await command(root,['export','--output','exports/policy-agent.rer']);
  const archive=join(root,'exports/policy-agent.rer'),before=rows(await records(archive));
  assert.ok(before.some(r=>r.table==='c_approval_envelopes'));
  assert.ok(before.some(r=>r.table==='c_revisions'&&JSON.parse(r.row.snapshot).expenseApprovals?.length));
  assert.ok(before.some(r=>r.table==='c_events'&&r.row.action==='policy-review-feedback'));
  assert.ok(before.some(r=>r.table==='c_events'&&r.row.action==='expense-audit-finding-recorded'));
  destination=await fresh();await command(destination,['setup','--owner-email','owner@harbourfinch.example','--port',String(await freePort())]);
  await mkdir(join(destination,'exports'),{recursive:true});await copyFile(archive,join(destination,'exports/policy-agent.rer'));
  await command(destination,['export','--output','exports/empty.rer']);const empty=rows(await records(join(destination,'exports/empty.rer')));
  const cases = {
   approval_envelope: ['c_approval_envelopes', row => { row.limit_minor = -1; }, row => row.enabled === 1],
   expense_approval: ['c_revisions', row => {
    const snapshot = JSON.parse(row.snapshot); snapshot.expenseApprovals[0].version = 999999; row.snapshot = JSON.stringify(snapshot);
   }, row => JSON.parse(row.snapshot).expenseApprovals?.length],
   lodging_details: ['c_items', row => { row.lodging = JSON.stringify({ city: 'Denver', nightlyMinor: -1 }); }, row => row.lodging != null],
   hotel_cap: ['c_policies', row => {
    const rules = JSON.parse(row.rules), cap = rules.find(rule => rule.kind === 'nightly-hotel-cap');
    cap.overrides.push({ city: 'DENVER', limit_minor: 20000 }); row.rules = JSON.stringify(rules);
   }, row => JSON.parse(row.rules).some(rule => rule.kind === 'nightly-hotel-cap' && rule.overrides.length)],
  };
  assert.ok(before.some(r => r.table === 'c_revisions' && JSON.parse(r.row.snapshot).items.some(item => item.lodging?.city === 'Denver')));
  for(const [kind, edit] of Object.entries(cases)){
   await writeFile(join(destination,'exports/invalid.rer'),await tampered(archive,...edit),{mode:0o600});
   const log=await command(destination,['import','--input','exports/invalid.rer','--yes'],{expected:4});assert.match(log,new RegExp(`coaster_${kind}`));
   await command(destination,['export','--output',`exports/after-${kind}-refusal.rer`]);assert.deepEqual(rows(await records(join(destination,`exports/after-${kind}-refusal.rer`))),empty,`invalid ${kind} never writes a destination row`);
  }
  await command(destination,['import','--input','exports/policy-agent.rer','--yes']);await command(destination,['export','--output','exports/roundtrip.rer']);
  assert.deepEqual(rows(await records(join(destination,'exports/roundtrip.rer'))),before,'policy rules, lodging, envelopes, approvals, samples, feedback and revisions round-trip exactly');
 }finally{if(destination)await rm(destination,{recursive:true,force:true})}
}
