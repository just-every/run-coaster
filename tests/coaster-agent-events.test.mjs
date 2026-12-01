import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agency, harness, receipt } from './harness.mjs'
import { accessToken, autonomousPolicy, policyEnvelope, seconds, signJws } from '../src/modules/agent-door/conformance/crypto.mjs'
import { claimArguments, proposalClient } from './agent-door/proposals.mjs'

async function listen(h, token, uris) {
  const abort = new AbortController()
  const timeout = setTimeout(() => abort.abort(), 10000)
  try {
    const version = '2026-07-28'
    const response = await fetch(h.origin + '/mcp', { method: 'POST', signal: abort.signal, headers: {
      origin: h.origin, authorization: `Bearer ${token}`, 'content-type': 'application/json',
      'MCP-Protocol-Version': version, 'Mcp-Method': 'subscriptions/listen',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 'claim-approvals', method: 'subscriptions/listen', params: {
      notifications: { resourceSubscriptions: uris }, _meta: { 'io.modelcontextprotocol/protocolVersion': version },
    } }) })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^text\/event-stream/)
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    return {
      async next() {
        while (!buffer.includes('\n\n')) {
          const chunk = await reader.read()
          if (chunk.done) return null
          buffer += chunk.value
        }
        const end = buffer.indexOf('\n\n')
        const frame = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        assert.ok(frame.startsWith('data: '))
        return JSON.parse(frame.slice(6))
      },
      async close() { clearTimeout(timeout); abort.abort(); await reader.cancel().catch(() => {}) },
    }
  } catch (error) {
    clearTimeout(timeout)
    abort.abort()
    throw error
  }
}

test('BASE-AGENT-010 native approval updates go live and replay in order until access is revoked', async () => {
  const h = await harness()
  let stream
  try {
    const t = await agency(h)
    const request = (url, init) => h.mf.dispatchFetch(url, init)
    const policy = await request(h.origin + '/agents/api/policy', { method: 'PUT', headers: { origin: h.origin, cookie: h.owner, 'content-type': 'application/json' }, body: JSON.stringify({ document: autonomousPolicy() }) })
    assert.equal(policy.status, 200)
    const key = await h.post('agent-keys', { label: 'Claim approvals' }, t.sam)
    const client = proposalClient(request, h.origin, key.token)
    const discovery = (await client('server/discover')).result
    assert.equal(discovery.capabilities.resources.subscribe, true)
    assert.ok((await client('tools/list')).result.tools.some(tool => tool.name === 'coaster.events.list' && tool._meta['com.runeditrun/scope'] === 'events:read'))
    const list = (who, args) => who('tools/call', { name: 'coaster.events.list', arguments: args })
    const replay = async args => {
      const answer = await list(client, args)
      assert.equal(answer.result?.isError, false)
      return answer.result.structuredContent
    }
    const create = async (title, cookie, automatic = false) => {
      const draft = await h.post('claims', { title }, cookie)
      const item = automatic ? claimArguments(t.c.office, title).items[0] : { kind: 'mileage', date: '2026-05-10', merchant: title, distance: '2', allocations: [{ category: t.c.car }] }
      return h.post(`claims/${draft.id}/items`, { version: draft.version, ...item }, cookie)
    }
    const submit = (claim, cookie) => h.post(`claims/${claim.id}/submit`, { version: claim.version }, cookie)
    const approve = claim => h.post(`claims/${claim.id}/decision`, {
      revision: claim.revision, version: claim.version, decision: 'approved', reason: 'Private approval note',
    }, t.priya)
    // A native automatic approval supplies an earlier cursor without inventing a pending stage.
    await h.post('settings/approval-rule', { enabled: true, limit: '100.00' })
    let earlier = await create('Earlier automatic claim', t.sam, true)
    const item = (await h.get(`claims/${earlier.id}`, t.sam)).items[0].id
    earlier = (await h.post(`claims/${earlier.id}/receipts`, { version: earlier.version, ...await receipt('bistro'), item }, t.sam)).claim
    assert.equal((await submit(earlier, t.sam)).status, 'approved')
    const baseline = await replay({})
    assert.deepEqual(baseline.events.map(event => [event.uri, event.type, event.actor.kind]), [[`coaster://claims/${earlier.id}`, 'approval.decided', 'business']])
    await h.post('settings/approval-rule', { enabled: false })

    let claim = await create('Private claim title', t.sam)
    const foreign = await create('Private foreign claim', t.alex)
    const uri = `coaster://claims/${claim.id}`, foreignUri = `coaster://claims/${foreign.id}`
    const missingUri = 'coaster://claims/missing'
    assert.deepEqual((await client('resources/read', { uri: foreignUri })).error, (await client('resources/read', { uri: missingUri })).error)
    stream = await listen(h, key.token, [uri, foreignUri, missingUri])
    const ack = await stream.next()
    assert.equal(ack.method, 'notifications/subscriptions/acknowledged')
    assert.deepEqual(ack.params.notifications.resourceSubscriptions, [uri])
    const expectUpdate = async () => {
      const message = await stream.next()
      assert.equal(message?.method, 'notifications/resources/updated')
      assert.deepEqual(message.params, { uri, _meta: { 'io.modelcontextprotocol/subscriptionId': 'claim-approvals' } })
    }
    const foreignSubmitted = await submit(foreign, t.alex)
    claim = await submit(claim, t.sam)
    await expectUpdate()
    const first = await replay({ after: baseline.cursor, limit: 1 })
    assert.deepEqual(first.events.map(e => [e.type, e.decision]), [['approval.pending', { revision: 1, disposition: 'pending', final: false }]])
    assert.equal(first.cursor, first.events[0].id)
    const pending = await client('resources/read', { uri })
    assert.deepEqual(JSON.parse(pending.result.contents[0].text), { id: claim.id, revision: 1, status: 'submitted' })
    await h.post(`claims/${claim.id}/decision`, { version: claim.version, revision: claim.revision - 1, decision: 'approved' }, t.priya, 409)
    claim = await approve(claim)
    await expectUpdate()

    const decided = await replay({ after: first.cursor })
    assert.deepEqual(decided.events.map(e => [e.type, e.decision]), [['approval.decided', { revision: 1, disposition: 'approved', final: true }]])
    const events = [...first.events, ...decided.events]
    assert.deepEqual(await replay({ after: baseline.cursor }), { events, cursor: decided.cursor })
    assert.deepEqual(await replay({ after: decided.cursor }), { events: [], cursor: decided.cursor })
    assert.equal(new Set(events.map(e => e.id)).size, 2)
    assert.deepEqual(events.map(e => e.actor.person.name), ['sam', 'priya'])
    for (const event of events) {
      assert.equal(event.uri, uri)
      assert.ok(Number.isFinite(Date.parse(event.at)))
      assert.deepEqual(event.classes, [{ class: 'standard' }])
      assert.deepEqual(Object.keys(event).sort(), ['actor', 'at', 'classes', 'decision', 'id', 'type', 'uri'])
    }
    assert.doesNotMatch(JSON.stringify(events), /Private|harbourfinch\.example/)

    const otherKey = await h.post('agent-keys', { label: 'Finance personal key' }, t.morgan)
    const other = proposalClient(request, h.origin, otherKey.token)
    assert.equal((await list(other, {})).result.structuredContent.events.length, 0, 'a personal key follows only its own claims')
    assert.deepEqual((await other('resources/read', { uri })).error, (await other('resources/read', { uri: missingUri })).error)

    await h.post(`agent-keys/${key.id}/revoke`, {}, t.sam)
    claim = await h.post(`claims/${claim.id}/unapprove`, { version: claim.version, to: 'approver', reason: 'Decide the new revision' }, t.priya)
    await approve(claim)
    const done = await stream.next()
    assert.equal(done?.id, 'claim-approvals')
    assert.equal(done?.result?.resultType, 'complete')
    assert.equal(await stream.next(), null)
    assert.equal((await list(client, { after: first.cursor })).status, 401)
    assert.equal((await client('resources/read', { uri })).status, 401)

    const replacementKey = await h.post('agent-keys', { label: 'Replacement' }, t.sam)
    const replacement = proposalClient(request, h.origin, replacementKey.token)
    const afterRevoke = (await list(replacement, { after: decided.cursor })).result.structuredContent.events
    assert.deepEqual(afterRevoke.map(e => [e.uri, e.type, e.decision.revision]), [
      [uri, 'approval.pending', 2], [uri, 'approval.decided', 2],
    ])

    await approve(foreignSubmitted)
    await h.post('settings/members', { email: 'priya@harbourfinch.example', name: 'priya', active: false, manager: true, employee: true })
    await h.post('settings/members/erase', { email: 'priya@harbourfinch.example' })
    const redacted = (await list(replacement, { after: first.cursor })).result.structuredContent.events
    assert.deepEqual(redacted.map(e => e.id), [decided.events[0].id, ...afterRevoke.map(e => e.id)])
    assert.ok(redacted.every(e => /^Former member [a-f0-9]{8}$/.test(e.actor.person.name)))
  } finally {
    await stream?.close()
    await h.close()
  }
})

test('BASE-AGENT-010 Business subscriptions and replay follow changes to the sponsor’s native claim access', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const signer = { issuer: 'https://business.example.test', installationId: 'coaster-approval-test', kid: 'fixture', privateKey: pair.privateKey }
  const keys = { [signer.kid]: await crypto.subtle.exportKey('jwk', pair.publicKey) }
  const h = await harness({ bindings: origin => ({
    RER_OWNER_CLAIM_ISSUER: signer.issuer, RER_OWNER_CLAIM_INSTALLATION_ID: signer.installationId,
    RER_OWNER_CLAIM_PUBLIC_KEYS: JSON.stringify(keys), RER_BUSINESS_TRUST: JSON.stringify({ v: 1, issuer: signer.issuer, audience: origin, subject: signer.installationId, keys }),
  }) })
  let stream
  try {
    const t = await agency(h)
    const person = { sub: 'finance-sponsor', email: 'morgan@harbourfinch.example' }
    const context = { origin: h.origin, signer, person, business: 'coaster-approval-business', agentId: 'approval-agent', consent: 'approval-consent', surface: { tools: [], specialist: 'Expense controller' }, revision: 0, seq: 0 }
    const iat = seconds()
    const settings = await signJws(pair.privateKey, signer.kid, 'rer-business-settings+jwt', {
      v: 1, iss: signer.issuer, aud: h.origin, sub: signer.installationId, business: context.business,
      email: 'owner@harbourfinch.example', owner_id: 'owner', jti: crypto.randomUUID(), iat, exp: iat + 300,
      rev: 1, values: {}, logo: null, team: [{ id: person.sub, email: person.email, name: 'Morgan', role: 'member', invite: 1 }],
    })
    assert.equal((await h.send('/api/rer/business-settings', { settings })).status, 200)
    const { policy } = await policyEnvelope(context, autonomousPolicy())
    assert.equal((await h.send('/api/rer/agent-policy', { policy })).status, 200)
    const token = await accessToken(context)
    const request = (url, init) => h.mf.dispatchFetch(url, init)
    const client = proposalClient(request, h.origin, token)
    const replay = async () => {
      const answer = await client('tools/call', { name: 'coaster.events.list', arguments: {} })
      assert.equal(answer.result?.isError, false)
      return answer.result.structuredContent.events
    }
    const draft = async (title, cookie) => {
      const claim = await h.post('claims', { title }, cookie)
      return h.post(`claims/${claim.id}/items`, { version: claim.version, kind: 'mileage', date: '2026-05-10', merchant: title, distance: '2', allocations: [{ category: t.c.car }] }, cookie)
    }
    let claim = await draft('Another person’s claim', t.sam)
    const own = await draft('Finance sponsor’s claim', t.morgan)
    const uri = `coaster://claims/${claim.id}`, ownUri = `coaster://claims/${own.id}`
    const submit = (entry, cookie) => h.post(`claims/${entry.id}/submit`, { version: entry.version }, cookie)
    const approve = entry => h.post(`claims/${entry.id}/decision`, { revision: entry.revision, version: entry.version, decision: 'approved' }, t.priya)
    claim = await submit(claim, t.sam)
    assert.deepEqual((await replay()).map(e => [e.uri, e.type]), [[uri, 'approval.pending']])
    const unscoped = proposalClient(request, h.origin, await accessToken(context, { scope: 'proposals:read' }))
    assert.equal((await unscoped('tools/call', { name: 'coaster.events.list', arguments: {} })).status, 403)
    assert.equal((await unscoped('resources/read', { uri })).status, 403)
    const foreign = proposalClient(request, h.origin, await accessToken({ ...context, business: 'another-business' }))
    assert.equal((await foreign('tools/call', { name: 'coaster.events.list', arguments: {} })).status, 401)
    assert.equal((await foreign('resources/read', { uri })).status, 401)
    assert.equal((await foreign('subscriptions/listen', { notifications: { resourceSubscriptions: [uri] } })).status, 401)

    stream = await listen(h, token, [uri, ownUri])
    assert.deepEqual((await stream.next()).params.notifications.resourceSubscriptions, [uri, ownUri])
    claim = await approve(claim)
    assert.equal((await stream.next()).params.uri, uri)
    await h.post('settings/members', { email: person.email, name: 'morgan', employee: true, finance: false, approver: 'priya@harbourfinch.example' })
    claim = await h.post(`claims/${claim.id}/unapprove`, { version: claim.version, to: 'approver', reason: 'Review again' }, t.priya)
    await approve(claim)
    await submit(own, t.morgan)
    assert.equal((await stream.next()).params.uri, ownUri, 'the still-open stream skips the inaccessible decision')
    assert.deepEqual((await replay()).map(e => [e.uri, e.type]), [[ownUri, 'approval.pending']])
    assert.equal((await client('resources/read', { uri })).error.data.code, 'resource_unavailable')
  } finally {
    await stream?.close()
    await h.close()
  }
})

test('BASE-AGENT-010 replay follows retraction, partial approval, hold release and unapproval', async () => {
  const h = await harness()
  try {
    const t = await agency(h)
    const approverAddress = 'former-member-reviewer@harbourfinch.example'
    const approver = await h.person(approverAddress, { employee: true, manager: true })
    await h.post('settings/members', { email: 'sam@harbourfinch.example', name: 'sam', employee: true, approver: approverAddress })
    const policy = await h.mf.dispatchFetch(h.origin + '/agents/api/policy', { method: 'PUT', headers: {
      origin: h.origin, cookie: h.owner, 'content-type': 'application/json',
    }, body: JSON.stringify({ document: autonomousPolicy() }) })
    assert.equal(policy.status, 200)
    const key = await h.post('agent-keys', { label: 'Approval history' }, t.sam)
    const client = proposalClient((url, init) => h.mf.dispatchFetch(url, init), h.origin, key.token)
    let claim = await h.post('claims', { title: 'Claim with a held item' }, t.sam)
    const path = `claims/${claim.id}`
    for (const merchant of ['First item', 'Second item']) {
      claim = await h.post(path + '/items', {
        version: claim.version, kind: 'mileage', date: '2026-05-10', merchant, distance: '2', allocations: [{ category: t.c.car }],
      }, t.sam)
    }
    claim = await h.post(path + '/submit', { version: claim.version }, t.sam)
    claim = await h.post(path + '/retract', { version: claim.version }, t.sam)
    claim = await h.post(path + '/submit', { version: claim.version }, t.sam)
    const { items } = await h.get(path, t.sam)
    claim = await h.post(path + '/decision', {
      version: claim.version, revision: claim.revision, decision: 'approved', hold: [items[1].id], reason: 'Check this item',
    }, approver)
    const { revisions } = await h.get(path, t.sam)
    const heldId = revisions.at(-1).snapshot.split.heldClaim
    const { claim: held } = await h.get(`claims/${heldId}`, t.sam)
    await h.post(`claims/${held.id}/release`, { version: held.version, reason: 'Checked this item' }, approver)
    await h.post(path + '/unapprove', { version: claim.version, to: 'employee', reason: 'Correct this claim' }, approver)

    const answer = await client('tools/call', { name: 'coaster.events.list', arguments: {} })
    assert.equal(answer.result?.isError, false)
    const { events } = answer.result.structuredContent
    const uri = `coaster://claims/${claim.id}`
    assert.deepEqual(events.map(e => [e.uri, e.type, e.decision.disposition, e.decision.revision]), [
      [uri, 'approval.pending', 'pending', 1],
      [uri, 'approval.decided', 'retracted', 1],
      [uri, 'approval.pending', 'pending', 2],
      [uri, 'approval.decided', 'approved', 3],
      [`coaster://claims/${held.id}`, 'approval.decided', 'approved', 1],
      [uri, 'approval.decided', 'unapproved', 3],
    ])
    assert.equal(events[3].actor.person.name, 'former-member-reviewer')
    assert.ok(!JSON.stringify(events).includes(approverAddress))
  } finally {
    await h.close()
  }
})
