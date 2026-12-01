import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agency, harness, receipt } from './harness.mjs'
import { closePeriod, importCloseStatement, prepareClose } from './close-statement-kit.mjs'

const proposalRows = h => h.db.prepare('SELECT * FROM c_proposals ORDER BY id').all().then(r => r.results)
const history = h => h.db.prepare('SELECT * FROM c_events ORDER BY seq').all().then(r => r.results)
const financial = async h => {
  const tables = ['c_claims','c_items','c_card_charges','c_card_statements','c_card_statement_resolutions','c_card_ledger','c_batches','c_reimbursement_keys','c_qbd_requests']
  return Promise.all(tables.map(async table => [table, (await h.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results]))
}
async function unchangedRefusal(h, id, act) {
  const before = [await proposalRows(h), await history(h), await financial(h)]
  await act()
  assert.deepEqual([await proposalRows(h), await history(h), await financial(h)], before, 'refused review changes no proposal, history or financial record')
  assert.equal((await proposalRows(h)).find(p => p.id === id).status, 'proposed')
}

test('Close review assesses overlapping native statements, missing reconciliation and exact differences without posting or changing accruals', async () => {
  const h = await harness()
  try {
    const t = await agency(h), employee = (await h.get('state', t.sam)).actor.email
    const door = (path, body) => h.post(path, body)
    const overlap = await importCloseStatement(door, t.c.office, employee)
    let rec = await overlap.open()
    const outside = await importCloseStatement(door, t.c.office, employee, { last4:'8822', start:'20260401',end:'20260430',date:'20260410',credit:false,key:'synthetic-coaster-822' })
    await outside.open()
    const after = await importCloseStatement(door, t.c.office, employee, { last4:'8823', start:'20260601',end:'20260630',date:'20260610',credit:false,key:'synthetic-coaster-823' })
    await after.open()
    const unknown = await importCloseStatement(door, t.c.office, employee, { last4:'8824', start:null,credit:false,key:'synthetic-coaster-824' })
    await unknown.open()
    const missing = await importCloseStatement(door, t.c.office, employee, { last4:'8825',start:null,end:null,credit:false,key:'synthetic-coaster-825' })
    const before = await financial(h), outbound = h.outbound.length
    let p = await prepareClose(h)
    assert.deepEqual(p.payload.cardEvidence.statements.map(s => s.card.last4).sort(), ['8821','8824'])
    const assessment = p.payload.cardEvidence.statements.find(s => s.id === rec.id)
    assert.deepEqual([assessment.period,assessment.status,assessment.unresolved,assessment.statementMinor,assessment.coasterMinor,assessment.differenceMinor,assessment.verified], [{start:'2026-04-20',end:'2026-06-05'},'open',1,1033,1234,-201,false])
    assert.deepEqual(assessment.differences.map(d => [d.descriptor,d.amountMinor,d.resolution]), [['Synthetic close refund',201,null]])
    assert.equal(p.payload.cardEvidence.statements.find(s => s.card.last4 === '8824').periodKnown,false)
    assert.equal(p.payload.cardEvidence.statements.find(s => s.card.last4 === '8824').verified,false)
    assert.deepEqual(p.payload.cardEvidence.missing.map(s => [s.file,s.last4,s.amountMinor]), [[missing.file,'8825',1234]])
    assert.ok(p.payload.checklist.some(s => s.label.includes('period boundaries unverified')))
    assert.ok(!JSON.stringify(p.payload).includes('Synthetic close purchase'), 'private draft descriptions are excluded from aggregates')
    assert.equal(p.payload.accrualMinor,3702)
    assert.deepEqual(p.payload.departments.map(d => [d.amountMinor,d.unsubmittedMinor]), [[3702,3702]])
    assert.deepEqual(await financial(h),before,'preparation changes no financial records')
    const totals = p.payload.departments
    // A balance restatement changes the assessment without changing claim totals.
    await h.post(`statements/${overlap.file}/reconcile`, {last4:overlap.last4,openingBalance:'1.00'})
    await unchangedRefusal(h,p.id,()=>h.post(`proposals/${p.id}/accept`,{},h.owner,409))
    p = await prepareClose(h)
    assert.equal(p.payload.cardEvidence.statements.find(s=>s.id===rec.id).differenceMinor,-301)
    assert.deepEqual(p.payload.departments,totals)
    await h.post(`statements/${overlap.file}/reconcile`,{last4:overlap.last4,openingBalance:'0.00'})
    p = await prepareClose(h)
    rec = await h.post(`statements/reconciliations/${rec.id}/resolve`,{line:2,resolution:'credit',note:'Synthetic refund reviewed'})
    await unchangedRefusal(h,p.id,()=>h.post(`proposals/${p.id}/accept`,{},h.owner,409))
    p = await prepareClose(h)
    const resolved = p.payload.cardEvidence.statements.find(s=>s.id===rec.id)
    assert.deepEqual([resolved.unresolved,resolved.differenceMinor,resolved.verified],[0,0,false],'resolved is still open')
    assert.equal(resolved.differences[0].resolution.resolution,'credit')
    await h.post(`statements/reconciliations/${rec.id}/close`,{})
    await unchangedRefusal(h,p.id,()=>h.post(`proposals/${p.id}/accept`,{},h.owner,409))
    p = await prepareClose(h)
    const closed = p.payload.cardEvidence.statements.find(s=>s.id===rec.id)
    assert.equal(closed.verified,true)
    assert.deepEqual([closed.ledger.cardAccountMinor,closed.ledger.statementMinor,closed.ledger.matches],[1033,1033,true])
    assert.ok(p.payload.checklist.some(s=>s.label.includes('Ledger clearance')),'native closure does not establish external clearance')
    // An existing imported file newly entering reconciliation invalidates the prior review.
    const newStatement = await importCloseStatement(door,t.c.office,employee,{last4:'8826',credit:false,key:'synthetic-coaster-826'})
    p = await prepareClose(h)
    await newStatement.open()
    await unchangedRefusal(h,p.id,()=>h.post(`proposals/${p.id}/accept`,{},h.owner,409))
    p = await prepareClose(h)
    const stable = await financial(h)
    await h.post(`proposals/${p.id}/accept`,{})
    await unchangedAcceptedRefusal(h,p.id)
    assert.deepEqual(await financial(h),stable,'acceptance records review only, including the exact native ledger')
    assert.equal(h.outbound.length,outbound,'no posting or chase is sent')
  } finally { await h.close() }
})

async function unchangedAcceptedRefusal(h,id) {
  const before = [await proposalRows(h),await history(h)]
  await h.post(`proposals/${id}/accept`,{},h.owner,409)
  assert.deepEqual([await proposalRows(h),await history(h)],before)
}

test('Month-end close downloads exact balanced departmental accruals without making a ledger posting', async () => {
  const h = await harness()
  try {
    const t = await agency(h)
    const sam = 'sam@harbourfinch.example', alex = 'alex@harbourfinch.example'
    for (const [email, name] of [[sam, 'Sales'], [alex, 'Operations']]) {
      const department = await h.post('settings/departments', { name })
      await h.post('settings/members', { email, name, employee: true, approver: 'priya@harbourfinch.example', department: department.id })
    }
    const door = (path, body) => h.post(path, body)
    const open = await importCloseStatement(door, t.c.office, sam, { date: '20260501', credit: false })
    const submitted = await importCloseStatement(door, t.c.office, alex, { last4: '8842', date: '20260530', credit: false, key: 'synthetic-close-submitted' })
    const { claim: cardClaim, items } = await h.get(`claims/${submitted.claims[0]}`, t.alex)
    const upload = await h.post(`claims/${cardClaim.id}/receipts`, { version: cardClaim.version, item: items[0].id, ...await receipt('bistro') }, t.alex)
    await h.post(`claims/${cardClaim.id}/submit`, { version: upload.claim.version }, t.alex)
    const posted = await importCloseStatement(door, t.c.office, sam, { last4: '8843', credit: false, key: 'synthetic-close-posted' })
    const closed = await posted.open()
    await h.post(`statements/reconciliations/${closed.id}/close`, {})
    assert.equal((await h.get(`claims/${posted.claims[0]}`, t.sam)).claim.status, 'draft', 'the native ledger can post a card purchase before its claim is submitted')
    await importCloseStatement(door, t.c.office, sam, { last4: '8844', date: '20260430', credit: false, key: 'synthetic-close-April' })
    async function cashClaim(cookie, title, expenses, submit = true) {
      let claim = await h.post('claims', { title }, cookie)
      for (const [date, amount] of expenses) {
        claim = await h.post(`claims/${claim.id}/items`, { version: claim.version, kind: 'receipt', date, amount, merchant: `${title} ${date}`, allocations: [{ category: t.c.office }], explanation: 'Fixture expense without a paper receipt' }, cookie)
      }
      return submit ? h.post(`claims/${claim.id}/submit`, { version: claim.version }, cookie) : claim
    }
    const salesClaim = await cashClaim(t.sam, 'Sales pending claim', [['2026-05-30', '9.99'], ['2026-05-31', '51.00']])
    await cashClaim(t.alex, 'Operations pending claim', [['2026-05-01', '20.07']])
    await cashClaim(t.morgan, 'Unassigned pending claim', [['2026-05-14', '3.01']])
    await cashClaim(t.sam, 'Private cash draft', [['2026-05-01', '91.00']], false)
    const approved = await cashClaim(t.alex, 'Approved expense', [['2026-05-02', '80.00']])
    await h.post(`claims/${approved.id}/decision`, { version: approved.version, revision: approved.revision, decision: 'approved', acknowledge: true }, t.priya)

    const owner = (await h.get('state')).actor.email
    await h.post('settings/members', { email: owner, name: 'Native owner', employee: true })
    await h.post('delegates', { delegate: sam, level: 'full' })
    const key = await h.post('agent-keys', { label: 'Close fixture agent' })
    const before = [await financial(h), h.outbound.length]
    const period = { from: '2026-05-01', to: '2026-05-30' }
    const p = await h.post('preparations/close', period)
    const path = `/api/coaster/proposals/${p.id}/accrual.csv`
    assert.equal(p.payload.accrualMinor, 5775)
    assert.deepEqual(p.payload.departments.map(d => [d.department, d.cardMinor, d.pendingClaimMinor]), [
      ['Operations', 1234, 2007], ['Sales', 1234, 999], ['Unassigned', 0, 301],
    ])
    const expected = [
      '"Date","Department","Account","Currency","Debit","Credit"',
      '"2026-05-31","Operations","Expenses","AUD","32.41","0.00"',
      '"2026-05-31","Operations","Accrued card expenses","AUD","0.00","12.34"',
      '"2026-05-31","Operations","Accrued reimbursements","AUD","0.00","20.07"',
      '"2026-05-31","Sales","Expenses","AUD","22.33","0.00"',
      '"2026-05-31","Sales","Accrued card expenses","AUD","0.00","12.34"',
      '"2026-05-31","Sales","Accrued reimbursements","AUD","0.00","9.99"',
      '"2026-05-31","Unassigned","Expenses","AUD","3.01","0.00"',
      '"2026-05-31","Unassigned","Accrued reimbursements","AUD","0.00","3.01"',
      '',
    ].join('\r\n')
    const downloadsBefore = [await proposalRows(h), await history(h)]
    const download = await h.send(path, undefined, h.owner)
    assert.equal(download.status, 200)
    assert.equal(download.headers.get('content-type'), 'text/csv; charset=utf-8')
    assert.equal(download.headers.get('content-disposition'), 'attachment; filename="coaster-accrual-2026-05-31.csv"')
    assert.equal(download.headers.get('cache-control'), 'no-store')
    assert.equal(download.text, expected)
    assert.equal((await h.send(path, undefined, t.morgan)).status, 403)
    assert.equal((await h.send(path, undefined, t.sam, { 'x-coaster-acting-for': owner })).status, 403)
    const delegated = await h.send('/api/coaster/state', undefined, t.sam, { 'x-coaster-acting-for': owner })
    assert.equal(delegated.status, 200)
    assert.equal(delegated.value.proposals.some(proposal => proposal.id === p.id), false)
    assert.equal((await h.send(path, undefined, '', { authorization: `Bearer ${key.token}` })).status, 401)
    assert.deepEqual([await proposalRows(h), await history(h)], downloadsBefore)
    await h.post(`proposals/${p.id}/accept`, {})
    assert.equal((await h.send(path, undefined, h.owner)).text, expected, 'the reviewed journal remains downloadable')
    assert.deepEqual([await financial(h), h.outbound.length], before, 'preparation, download and review create no posting or provider request')

    // A retained, successful Desktop purchase is already posted, even when
    // the claim that carries its charge has since returned to review.
    const charge = (await h.get(`claims/${open.claims[0]}`, t.sam)).items[0].card_charge_id
    await h.db.prepare("INSERT INTO c_qbd_requests(id,source,kind,payload,status,txn_id,created_at) VALUES(?,?,'CreditCardChargeAdd','{}','succeeded',?,?)")
      .bind('fixture-posting', `card:${charge}`, 'fixture-transaction', '2026-06-01T00:00:00Z').run()
    const stale = await h.send(path, undefined, h.owner)
    assert.equal(stale.status, 409)
    assert.match(stale.value.error, /Close inputs changed/)
    const refreshed = await h.post('preparations/close', period)
    assert.equal(refreshed.payload.accrualMinor, 4541)
    assert.deepEqual(refreshed.payload.accrualJournal.lines.filter(l => l.department === 'Sales'), [
      { department: 'Sales', account: 'Expenses', debitMinor: 999, creditMinor: 0 },
      { department: 'Sales', account: 'Accrued reimbursements', debitMinor: 0, creditMinor: 999 },
    ])

    // A successful Desktop bill identifies the posted item even after its claim
    // returns to review. The other expense in the same claim still accrues.
    const salesItems = (await h.get(`claims/${salesClaim.id}`, t.sam)).items
    const billedItem = salesItems.find(item => item.spent_on === '2026-05-30')
    await h.db.prepare("INSERT INTO c_qbd_requests(id,source,kind,payload,status,txn_id,created_at) VALUES(?,?,'BillAdd',?,'succeeded',?,?)")
      .bind('fixture-bill', `bill:fixture-batch:${sam}`, JSON.stringify({
        batch: 'fixture-batch', employee: sam,
        expenses: [{ claim: salesClaim.id, item: billedItem.id, revision: salesClaim.revision }],
      }), 'fixture-bill-transaction', '2026-06-01T00:00:00Z').run()
    assert.equal((await h.send(`/api/coaster/proposals/${refreshed.id}/accrual.csv`, undefined, h.owner)).status, 409)
    const fullMonth = await h.post('preparations/close', { ...period, to: '2026-05-31' })
    assert.equal(fullMonth.payload.accrualMinor, 8642)
    assert.deepEqual(fullMonth.payload.accrualJournal.lines.filter(l => l.department === 'Sales'), [
      { department: 'Sales', account: 'Expenses', debitMinor: 5100, creditMinor: 0 },
      { department: 'Sales', account: 'Accrued reimbursements', debitMinor: 0, creditMinor: 5100 },
    ])

    const otherCompany = await harness()
    try {
      assert.equal((await otherCompany.get('state')).actor.email, owner)
      assert.equal((await otherCompany.send(path, undefined, otherCompany.owner)).status, 404,
        'an owner with the same email in another installation cannot read this journal')
    } finally { await otherCompany.close() }
  } finally { await h.close() }
})

test('Close preparation and acceptance fence concurrent source changes at both guards and refuse delegates and agent keys without writes', async () => {
  let h, pause
  h = await harness({d1Barrier:async request=>{
    if(request.url.endsWith('/before-close-review') && pause) {const action=pause;pause=null;await action()}
    return new Response('open')
  }})
  try {
    const t=await agency(h), employee=(await h.get('state',t.sam)).actor.email
    const file=await importCloseStatement((path,body)=>h.post(path,body),t.c.office,employee,{credit:false})
    const rec=await file.open(), change=()=>h.post(`statements/${file.file}/reconcile`,{last4:file.last4,openingBalance:'1.00'})
    const before=await proposalRows(h)
    pause=change
    await h.post(['preparations','close'].join('/'),closePeriod,h.owner,409)
    assert.deepEqual(await proposalRows(h),before,'first preparation guard refuses source changed after its read')
    let p=await prepareClose(h)
    pause=()=>h.post(`statements/${file.file}/reconcile`,{last4:file.last4,openingBalance:'2.00'})
    const eventsBefore=(await history(h)).filter(e=>e.action==='proposal-accepted')
    await h.post(`proposals/${p.id}/accept`,{},h.owner,409)
    assert.equal((await proposalRows(h)).find(row=>row.id===p.id).status,'proposed')
    assert.deepEqual((await history(h)).filter(e=>e.action==='proposal-accepted'),eventsBefore)
    // Simulate a source changing inside the write transaction. The second guard
    // must roll the whole transaction back, including the trigger's mutation.
    for(const operation of ['INSERT','UPDATE']) {
      await h.db.prepare(`CREATE TRIGGER synthetic_close_change AFTER ${operation} ON c_proposals BEGIN UPDATE c_card_statements SET opening_minor=opening_minor+1 WHERE id='${rec.id}'; END`).run()
      const snapshot=[await proposalRows(h),await history(h),await financial(h)]
      if(operation==='INSERT') await h.post(['preparations','close'].join('/'),closePeriod,h.owner,409)
      else await h.post(`proposals/${p.id}/accept`,{},h.owner,409)
      assert.deepEqual([await proposalRows(h),await history(h),await financial(h)],snapshot,'second guard rolls back source, proposal and history')
      await h.db.prepare('DROP TRIGGER synthetic_close_change').run()
      p=await prepareClose(h)
    }
    const owner=(await h.get('state')).actor.email
    await h.post(['settings','members'].join('/'),{email:owner,name:'Native owner',employee:true})
    await h.post('delegates',{delegate:employee,level:'full'})
    const key=await h.post('agent-keys',{label:'synthetic-coaster-827'},t.sam)
    p=await prepareClose(h)
    const snapshot=[await proposalRows(h),await history(h),await financial(h)]
    for(const [path,body] of [[['preparations','close'].join('/'),closePeriod],[`proposals/${p.id}/accept`,{}]]) {
      assert.equal((await h.send('/api/coaster/'+path,body,t.sam,{'x-coaster-acting-for':owner})).status,403)
      assert.equal((await h.send('/api/coaster/'+path,body,'',{authorization:`Bearer ${key.token}`})).status,401)
    }
    await h.post(['preparations','close'].join('/'),closePeriod,t.morgan,403)
    assert.deepEqual([await proposalRows(h),await history(h),await financial(h)],snapshot)
    const reviewsBefore=(await history(h)).filter(e=>e.action==='proposal-accepted').length
    const decisions=await Promise.all([h.send(`/api/coaster/proposals/${p.id}/accept`,{},h.owner),h.send(`/api/coaster/proposals/${p.id}/accept`,{},h.owner)])
    assert.deepEqual(decisions.map(r=>r.status).sort(),[200,409],'simultaneous acceptance records one review only')
    assert.equal((await history(h)).filter(e=>e.action==='proposal-accepted').length,reviewsBefore+1)
    assert.deepEqual(await financial(h),snapshot[2])
    p=await prepareClose(h)
    const revokedSnapshot=[await proposalRows(h),await history(h),await financial(h)]
    pause=()=>h.db.prepare("UPDATE oa_sessions SET revoked_at='2026-01-01T00:00:00Z' WHERE operator_id IN (SELECT id FROM oa_operators WHERE role='owner')").run()
    await h.post(`proposals/${p.id}/accept`,{},h.owner,409)
    assert.deepEqual([await proposalRows(h),await history(h),await financial(h)],revokedSnapshot,'revoked native authority cannot finish a review or change financial data')
  } finally {await h.close()}
})
