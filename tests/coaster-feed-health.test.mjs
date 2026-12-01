import { test } from 'node:test'
import assert from 'node:assert/strict'
import { harness } from './harness.mjs'
import { issuerServer } from './fixtures/feed/server.mjs'

const n=value=>`synthetic-coaster-${value}`
const address=value=>n(value)+'@'+'example.test'
const endpoint=['feeds','program'].join('/')
const reportPath=['reports','feed-coverage'].join('/')+'?from=2031-06-29&to=2031-06-30'
const mapped={dateFormat:'YYYY-MM-DD',sign:'purchases-positive',postedDate:'Date',description:'Merchant',amount:'Amount',card:'Card',transactionId:'Transaction',sequence:'Sequence',periodStart:'Period start',periodEnd:'Period end'}
const file=(seq,date,ref,{amount=String(Number(ref.match(/\d+$/)?.[0]??1)%100+1)+'.17',end=date}={})=>'Date,Merchant,Amount,Card,Transaction,Sequence,Period start,Period end\n'+['2031-06-29',n(2000),amount,'1111',ref,seq,date,end].join(',')+'\n'

test('AGENT-004 finance retries one missed SFTP delivery and closes the task once', async () => {
  const issuer = await issuerServer()
  let h
  try {
    h = await harness({ clock: Date.parse('2031-06-30T11:00:00Z'), bindings: origin => ({ RER_DEV_ORIGIN: origin }) })
    await h.post('settings/business', { name: n(2200), currency: 'USD', timezone: 'UTC', receiptThreshold: '10000' })
    const category = await h.post('settings/categories', { name: n(2201), accountCode: n(2202), taxCode: n(2202) })
    const finance = await h.person(address(2203), { finance: true })
    const employee = await h.person(address(2204), { employee: true })
    const issuerName = n(2205), date = '2031-06-29', otherDate = '2031-06-30'
    await h.post('statements/cards', { issuer: issuerName, last4: '1111', employee: address(2204) })
    const connected = await h.post(endpoint, {
      ...issuer.credentials, issuer: issuerName, category: category.id, consent: true, mapping: mapped,
      deliveryTime: '09:00', deliveryTimezone: 'UTC', graceMinutes: 60, expectedFrom: '2031-06-28',
    }, finance)
    const worker = await h.mf.getWorker()
    const tick = iso => worker.scheduled({ scheduledTime: new Date(iso), cron: '17 * * * *' })
    const health = async () => (await h.get(endpoint, finance)).feeds.find(f => f.id === connected.id).health
    const deliveries = async () => (await h.get(endpoint)).deliveries.map(d => [d.coverage_date, d.charges]).sort()
    const recoveryPath = (day = date, id = connected.id) => `${endpoint}/${id}/recovery/${day}/retry`
    const body = { version: connected.version }
    const firstCharge = n(2207), lateCharge = n(2211)
    const charges = async () => (await h.db.prepare('SELECT transaction_key,amount_minor FROM c_card_charges ORDER BY transaction_key').all()).results.map(row => [row.transaction_key.split(':').at(-1), row.amount_minor])

    issuer.files.set('first.csv', file(n(2206), '2031-06-28', firstCharge, { amount: '12.00' }))
    await tick('2031-06-28T09:17:00Z')
    await tick('2031-06-29T10:17:00Z')
    assert.deepEqual((await health()).recoveryTasks, [
      { date, deadline: '2031-06-29T10:00:00.000Z' },
      { date: otherDate, deadline: '2031-06-30T10:00:00.000Z' },
    ])
    assert.deepEqual(await deliveries(), [['2031-06-28', 1]])
    assert.deepEqual(await charges(), [[firstCharge, 1200]])
    assert.equal((await h.get(reportPath, finance)).rows[0][3], 'uncovered')

    const initialRequests = issuer.requests.length
    await h.post(recoveryPath(), body, employee, 403)
    await h.post(recoveryPath(), body, '', 401)
    await h.post(recoveryPath(date, n(2208)), body, finance, 404)
    await h.post(recoveryPath(), { version: 0 }, finance, 409)
    await h.post(recoveryPath('2031-02-30'), body, finance, 400)
    await h.post(recoveryPath('2031-07-01'), body, finance, 409)
    assert.equal((await h.send('/api/coaster/' + recoveryPath(), body, finance, { origin: 'https://example.test' })).status, 403)
    assert.equal(issuer.requests.length, initialRequests, 'refused retries do not open SFTP')

    // This file has a transaction dated in the gap, but it covers the other day.
    issuer.files.set('another-day.csv', file(n(2209), otherDate, n(2210), { amount: '33.00' }))
    assert.deepEqual(await h.post(recoveryPath(), body, finance), { date, status: 'open', importedCharges: 0 })
    assert.deepEqual((await health()).recoveryTasks.map(task => task.date), [date, otherDate])
    assert.deepEqual(await charges(), [[firstCharge, 1200]])
    assert.deepEqual(await deliveries(), [['2031-06-28', 1]])

    // The late file repeats a transaction from the first delivery and adds one missing charge.
    const seq = n(2212)
    const lateFile = [
      file(seq, date, firstCharge, { amount: '12.00' }).split('\n')[0] + ',Issuer note',
      file(seq, date, firstCharge, { amount: '12.00' }).split('\n')[1] + ',"Existing charge, replayed"',
      file(seq, date, lateCharge, { amount: '24.00' }).split('\n')[1] + ',"Late charge, source metadata retained"',
    ].join('\n') + '\n'
    issuer.files.set('late.csv', lateFile)
    let entered, resume
    const reading = new Promise(resolve => { entered = resolve })
    const release = new Promise(resolve => { resume = resolve })
    issuer.control.beforeRead = async name => { if (name === 'late.csv') { entered(); await release } }
    const retry = h.post(recoveryPath(), body, finance)
    try {
      await Promise.race([reading, retry.then(() => assert.fail('retry finished before reading the late file'))])
      await h.post(recoveryPath(), body, finance, 409)
    } finally { resume(); issuer.control.beforeRead = null }
    assert.deepEqual(await retry, { date, status: 'closed', importedCharges: 1 })
    assert.deepEqual((await health()).recoveryTasks.map(task => task.date), [otherDate])
    assert.deepEqual(await charges(), [[firstCharge, 1200], [lateCharge, 2400]])
    assert.deepEqual(await deliveries(), [['2031-06-28', 1], [date, 1]])
    assert.deepEqual((await h.get(reportPath, finance)).rows.map(row => row[3]), ['covered', 'uncovered'])
    const recoveredFile = (await h.get(endpoint, finance)).deliveries.find(row => row.coverage_date === date)
    assert.equal(await h.get(`statements/${recoveredFile.file_id}/file`, finance), lateFile, 'the original keeps unmapped issuer fields')

    const afterRecovery = issuer.requests.length
    assert.deepEqual(await h.post(recoveryPath(), body, finance), { date, status: 'closed', importedCharges: 0 })
    assert.equal(issuer.requests.length, afterRecovery, 'replaying the closed task performs no provider read')
    issuer.files.delete('another-day.csv')
    issuer.files.set('renamed.csv', lateFile)
    await tick('2031-06-30T11:17:00Z')
    assert.deepEqual(await charges(), [[firstCharge, 1200], [lateCharge, 2400]])
    assert.deepEqual(await deliveries(), [['2031-06-28', 1], [date, 1]])
    const history = (await h.get('history', finance)).lines
    assert.deepEqual(history.filter(line => line.detail.feed === connected.id && line.detail.date === date).map(line => line.action), [
      'program-feed-date-missed', 'program-feed-date-covered', 'program-feed-delivery-recovered',
    ])
    for (const action of ['program-feed-date-covered', 'program-feed-delivery-received', 'program-feed-delivery-recovered']) {
      const line = history.find(line => line.action === action && line.detail.delivery === recoveredFile.id)
      assert.equal(line.actor_email, address(2203))
      assert.equal(line.channel, 'app')
    }
    issuer.files.set('another-day.csv', file(n(2209), otherDate, n(2210), { amount: '33.00' }))
    let enteredAfter, resumeAfter
    const readingOther = new Promise(resolve => { enteredAfter = resolve })
    const releaseOther = new Promise(resolve => { resumeAfter = resolve })
    issuer.control.beforeRead = async name => { if (name === 'another-day.csv') { enteredAfter(); await releaseOther } }
    const revoked = h.post(recoveryPath(otherDate), body, finance, 409)
    try {
      await Promise.race([readingOther, revoked.then(() => assert.fail('retry finished before finance access was revoked'))])
      await h.post('settings/members', { email: address(2203), name: n(2203), employee: true })
    } finally { resumeAfter(); issuer.control.beforeRead = null }
    await revoked
    assert.deepEqual(await charges(), [[firstCharge, 1200], [lateCharge, 2400]])
    assert.deepEqual(await deliveries(), [['2031-06-28', 1], [date, 1]])
    await h.post(`${endpoint}/${connected.id}/disconnect`, { ...body, consent: true })
    const disconnected = issuer.requests.length
    await h.post(recoveryPath(otherDate), { version: connected.version + 1 }, h.owner, 409)
    assert.equal(issuer.requests.length, disconnected, 'a disconnected feed cannot retry an outstanding task')
    assert.deepEqual((await h.get(endpoint)).feeds.find(f => f.id === connected.id).health.recoveryTasks, [])

    const { periodStart, periodEnd, ...mappingWithoutPeriod } = mapped
    const calendarOnly = await h.post(endpoint, {
      ...issuer.credentials, issuer: issuerName, category: category.id, consent: true, mapping: mappingWithoutPeriod,
      deliveryTime: '09:00', deliveryTimezone: 'UTC', graceMinutes: 60, expectedFrom: otherDate,
    })
    const calendarHealth = (await h.get(endpoint)).feeds.find(f => f.id === calendarOnly.id).health
    assert.deepEqual(calendarHealth.missedDates, [otherDate], 'the calendar still reports missing deliveries')
    assert.deepEqual(calendarHealth.recoveryTasks, [], 'a feed without a source-period mapping offers no unusable action')
    await h.post(recoveryPath(otherDate, calendarOnly.id), { version: calendarOnly.version }, h.owner, 409)
    assert.equal(issuer.requests.length, disconnected, 'a retry without a source-period mapping does not open SFTP')
    assert.ok(issuer.requests.filter(r => r.operation === 'open').every(r => r.flags === 1 && r.path.startsWith(issuer.credentials.directory + '/')))
    assert.ok(!issuer.requests.some(r => ['WRITE', 'REMOVE', 'RENAME', 'MKDIR', 'RMDIR', 'SETSTAT', 'FSETSTAT'].includes(r.operation)), 'dated recovery uses read-only requests to the consented SFTP directory')
  } finally { await h?.close(); await issuer.close() }
})

test('Mapped SFTP delivery health and authorized coverage reports preserve source dates, deadlines, replay and revocation',async()=>{
  const issuer=await issuerServer();let h
  try {
    h=await harness({clock:Date.parse('2031-06-30T23:59:00Z'),bindings:origin=>({RER_DEV_ORIGIN:origin})})
    await h.post('settings/business',{name:n(2001),currency:'USD',timezone:'UTC',receiptThreshold:'10000'})
    const category=await h.post('settings/categories',{name:n(2002),accountCode:n(2003),taxCode:n(2003)})
    const finance=await h.person(address(2004),{finance:true}),employee=await h.person(address(2005),{employee:true})
    const auditor=await h.person(address(2006),{auditor:true}),admin=await h.person(address(2007),{admin:true}),bookkeeper=await h.person(address(2008),{bookkeeper:true})
    await h.post('statements/cards',{issuer:n(2009),last4:'1111',employee:address(2005)})
    const config={...issuer.credentials,issuer:n(2009),category:category.id,intervalMinutes:60,consent:true,mapping:mapped,deliveryTime:'09:00',deliveryTimezone:'America/New_York',graceMinutes:60,expectedFrom:'2031-06-29'}
    const start=await h.get(endpoint)
    for(const bad of [{deliveryTime:'24:00'},{deliveryTimezone:'synthetic-coaster-2010'},{graceMinutes:-1},{mapping:{...mapped,periodStart:'Date'}},{mapping:{...mapped,periodStart:'Sequence'}},{mapping:{...mapped,periodEnd:undefined}}]) await h.post(endpoint,{...config,...bad},finance,400)
    await h.post(endpoint,config,employee,403)
    assert.deepEqual(await h.get(endpoint),start,'refused configuration changes nothing')
    const connected=await h.post(endpoint,config,finance),worker=await h.mf.getWorker()
    const tick=iso=>worker.scheduled({scheduledTime:new Date(iso),cron:'17 * * * *'})
    const health=async id=>(await h.get(endpoint,finance)).feeds.find(f=>f.id===(id??connected.id)).health
    const changes=()=>h.db.prepare('SELECT * FROM c_program_health ORDER BY seq').all().then(r=>r.results)
    const report=()=>h.get(reportPath,finance)
    await tick('2031-06-29T13:17:00Z')
    assert.deepEqual(await changes(),[],'delivery is not missed before its grace deadline')
    let state=await health()
    assert.equal(state.lastPollAt,'2031-06-29T13:17:00.000Z');assert.equal(state.lastFile,null,'empty directory is a poll, never an accepted file')
    await tick('2031-06-29T14:17:00Z')
    assert.deepEqual((await changes()).map(r=>[r.delivery_date,r.kind]),[['2031-06-29','missed']])
    let result=await report()
    assert.deepEqual(result.rows.map(r=>[r[2],r[3]]),[['2031-06-29','uncovered'],['2031-06-30','uncovered']])
    assert.equal(result.totals.covered,0,'successful empty polls never imply coverage or zero spend')
    issuer.files.set(n(2011)+'.csv',file(n(2012),'2031-06-30',n(2013)))
    await tick('2031-06-30T11:17:00Z')
    result=await report();assert.deepEqual(result.rows.map(r=>r[3]),['uncovered','covered'],'a different valid period closes only its own date, even with a transaction dated in the gap')
    issuer.files.set(n(2014)+'.csv',file(n(2015),'2031-06-29',n(2016),{amount:'invalid'}))
    await tick('2031-06-30T12:17:00Z')
    assert.match((await h.get(endpoint)).feeds[0].error,/invalid rows/)
    assert.equal((await health()).lastPollAt,'2031-06-30T12:17:00.000Z','a successful directory poll remains distinct when its file is invalid')
    assert.equal((await report()).rows[0][3],'uncovered','invalid file cannot close the gap')
    issuer.files.delete(n(2014)+'.csv')
    issuer.files.set(n(2017)+'.csv',file(n(2018),'2031-06-29',n(2019),{end:'2031-06-30'}))
    issuer.files.set(n(2040)+'.csv',file(n(2041),'2031-07-01',n(2042)))
    issuer.files.set(n(2043)+'.csv',file(n(2044),'2031-02-30',n(2045)))
    await tick('2031-06-30T13:17:00Z')
    assert.equal((await report()).rows[0][3],'uncovered','ambiguous period evidence stays unverified')
    for(const seq of [n(2018),n(2041),n(2044)]) assert.equal((await h.get(endpoint)).deliveries.find(d=>d.issuer_sequence===seq).coverage_date,null,'ambiguous, future and invalid source dates stay unverified')
    const upload={name:n(2020)+'.csv',format:'csv',issuer:n(2009),category:category.id,mapping:mapped,content:file(n(2021),'2031-06-29',n(2022))}
    const preview=await h.post('statements/preview',upload)
    await h.post('statements/commit',{...upload,fingerprint:preview.fingerprint})
    assert.equal((await report()).rows[0][3],'uncovered','statement uploads cannot assert program coverage')
    issuer.files.set(n(2023)+'.csv',file('2031-06-29','',n(2024)))
    await tick('2031-06-30T14:17:00Z')
    assert.equal((await report()).rows[0][3],'uncovered','a date-shaped issuer sequence is not source-period evidence')
    issuer.files.set(n(2025)+'.csv',file(n(2026),'2031-06-29',n(2027)))
    await tick('2031-06-30T15:17:00Z')
    result=await report();assert.deepEqual(result.rows.map(r=>r[3]),['covered','covered'])
    state=await health();assert.deepEqual(state.missedDates,[]);assert.equal(state.lastFile.name,n(2025)+'.csv')
    assert.deepEqual(state.nextExpected,{date:'2031-07-01',at:'2031-07-01T13:00:00.000Z',deadline:'2031-07-01T14:00:00.000Z'})
    const csv=await h.get(reportPath+'&format=csv',auditor)
    assert.match(csv,/"2031-06-29","covered"/);assert.match(csv,new RegExp(n(2025)));assert.match(csv,/Total/)
    await h.get(reportPath,employee,403)
    for(const who of [admin,bookkeeper]) assert.equal((await h.get(reportPath,who)).totals.covered,2,'existing export permission remains available')
    const schedule={report:'feed-coverage',cadence:'last-business-day',recipients:[address(2004)],includeFigures:true}
    for(const who of [employee,auditor,finance])await h.post('report-schedules',schedule,who,403)
    await h.post('report-schedules',schedule)
    const counts=async()=>h.db.prepare("SELECT (SELECT COUNT(*) FROM c_card_charges) AS charges,(SELECT COUNT(*) FROM c_program_deliveries) AS deliveries,(SELECT COUNT(*) FROM c_program_health) AS health,(SELECT COUNT(*) FROM c_events WHERE action LIKE 'program-feed-%') AS history,(SELECT COUNT(*) FROM c_report_deliveries) AS reports").first()
    await tick('2031-06-30T16:17:00Z')
    const before=await counts(),sent=h.messages.filter(m=>m.subject?.startsWith('Feed coverage:'))
    assert.equal(sent.length,1);assert.equal(sent[0].attachments.length,1)
    assert.match(Buffer.from(sent[0].attachments[0].content,'base64').toString(),/"2031-06-29","covered"/)
    issuer.files.set(n(2028)+'.csv',file(n(2026),'2031-06-29',n(2027)))
    await tick('2031-06-30T17:17:00Z');await tick('2031-06-30T17:17:00Z')
    await Promise.all([tick('2031-06-30T18:17:00Z'),tick('2031-06-30T18:17:00Z')])
    assert.deepEqual(await counts(),before,'concurrent tick, renamed delivery and tick replay duplicate no charges, health, history or report delivery')
    const snapshot=await changes()
    for(const method of ['PUT','DELETE']) {
      const response=await h.mf.dispatchFetch(h.origin+'/api/coaster/'+endpoint+'/'+connected.id+'/health',{method,headers:{origin:h.origin,cookie:finance}})
      assert.equal(response.status,404,'no public route edits or deletes health history')
    }
    assert.deepEqual(await changes(),snapshot)
    for(const table of ['c_program_health','c_events']) {
      await assert.rejects(h.db.prepare(`UPDATE ${table} SET at='2031-01-01'`).run(),/permanent|immutable/)
      await assert.rejects(h.db.prepare(`DELETE FROM ${table}`).run(),/permanent|immutable/)
    }
    const history=(await h.get('history',finance)).lines.filter(l=>l.action.startsWith('program-feed-date-'))
    assert.deepEqual(history.map(l=>l.action),['program-feed-date-missed','program-feed-date-covered','program-feed-date-covered'])
    assert.ok(history.every((l,i)=>l.channel==='schedule' && l.actor_email==='automation: program feed' && (!i||l.seq>history[i-1].seq)))
    await h.post(`${endpoint}/${connected.id}/disconnect`,{version:connected.version,consent:true},finance)
    const requests=issuer.requests.length
    await tick('2031-07-01T17:17:00Z');assert.equal(issuer.requests.length,requests,'disconnected feed opens no transport')
    const newFeed=await h.post(endpoint,{...config,expectedFrom:'2031-06-30'},finance)
    issuer.files.clear();issuer.files.set(n(2029)+'.csv',file(n(2030),'2031-06-30',n(2031)))
    let arrived,resume;const paused=new Promise(r=>{arrived=r}),released=new Promise(r=>{resume=r})
    issuer.control.beforeRead=async()=>{arrived();await released}
    const running=tick('2031-07-01T18:17:00Z');await paused
    const atPause=await counts()
    await h.post(`${endpoint}/${newFeed.id}/disconnect`,{version:newFeed.version,consent:true},finance)
    resume();await running;issuer.control.beforeRead=null
    const after=await counts();assert.equal(after.charges,atPause.charges);assert.equal(after.deliveries,atPause.deliveries);assert.equal(after.health,atPause.health,'in-flight revocation prevents coverage as well as charges')
    for(const [from,time,grace,early,late,expected] of [
      ['2031-03-09','02:30',30,'2031-03-09T07:17:00Z','2031-03-09T08:17:00Z','2031-03-09T08:00:00.000Z'],
      ['2031-11-02','01:30',30,'2031-11-02T06:17:00Z','2031-11-02T07:17:00Z','2031-11-02T07:00:00.000Z'],
    ]) {
      issuer.files.clear()
      const f=await h.post(endpoint,{...config,expectedFrom:from,deliveryTime:time,graceMinutes:grace},finance)
      await tick(early)
      assert.equal((await changes()).filter(r=>r.feed_id===f.id).length,0,'no premature miss across daylight-saving transition')
      await tick(late)
      const row=(await changes()).find(r=>r.feed_id===f.id);assert.equal(row.delivery_date,from)
      const evidence=(await h.get('history',finance)).lines.find(l=>l.action==='program-feed-date-missed'&&l.detail.feed===f.id)
      assert.equal(evidence.detail.deadline,expected,'gap and repeated-hour deadlines use the configured local calendar')
      await h.post(`${endpoint}/${f.id}/disconnect`,{version:f.version,consent:true},finance)
    }
    const {deliveryTime,deliveryTimezone,graceMinutes,expectedFrom,...legacyConfig}=config
    const legacy=await h.post(endpoint,legacyConfig,finance)
    issuer.files.set(n(2046)+'.csv',file(n(2047),'2031-06-29',n(2048)))
    await tick('2031-06-30T19:17:00Z')
    const legacyRows=(await report()).rows.filter(r=>r[1]===legacy.id)
    assert.deepEqual(legacyRows.map(r=>r[3]),['unverified','unverified'],'a legacy connection without an explicit calendar makes no coverage claim')
    assert.equal((await health(legacy.id)).coverage,'unverified')
    console.log('PROBE FEED-003 calendar: real scheduled SFTP before grace -> no miss; after grace -> dated immutable miss')
    console.log('PROBE FEED-003 evidence: wrong date, ambiguous period, invalid file, upload and empty poll -> gap retained; late evidenced file -> only its date covered')
    console.log('PROBE FEED-003 reports: authorized JSON, CSV and scheduled attachment -> exact dates; replay -> one delivery')
    console.log('PROBE FEED-003 authority: forbidden roles and in-flight disconnect -> no charge or coverage commit; DST gap and fold -> expected deadlines')
  } finally {await h?.close();await issuer.close()}
})
