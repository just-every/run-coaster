import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { hashToken } from '../src/modules/operator-auth/crypto.mjs'
import { harness } from './harness.mjs'

test('Only native owner confirmation enables deployed managed mail and the proof sends once', async () => {
  const owner = 'owner@harbourfinch.example'
  const secret = randomBytes(32).toString('hex')
  const fingerprint = randomBytes(32).toString('hex')
  const versionId = randomUUID()
  const relay = 'https://recorder.harbourfinch.example/api/managed-mail/send'
  const messages = []
  const recorded = new EventEmitter()
  const h = await harness({
    hosted: true,
    bindings: {
      SESSION_SECRET: secret, MAIL_PROVIDER: 'rer', MAIL_FROM: 'coaster@harbourfinch.example',
      MAIL_API_KEY: randomUUID(), MAIL_RELAY_URL: relay,
      RER_DEPLOY_FINGERPRINT: fingerprint, RER_VERSION: { id: versionId },
    },
    managedMail: { url: relay, record(message) {
      messages.push(message)
      recorded.emit('message')
      return Response.json({ messageId: '<coaster-owner-mail@recorder.invalid>' }, { status: 202 })
    } },
  })
  try {
    const protocol = 'rer-mail-proof/1'
    const headers = { 'rer-mail-proof': protocol }
    const proof = async () => {
      const nonce = randomBytes(32).toString('base64url')
      const expiresAt = Date.now() + 45_000
      const signature = await hashToken(secret, protocol, JSON.stringify([h.origin, fingerprint, versionId, nonce, expiresAt]))
      return { nonce, expiresAt, signature }
    }
    const submit = input => h.send('/auth/rer-mail-proof', input, '', headers)
    const before = await submit(await proof())
    assert.equal(before.status, 200)
    assert.equal(before.value.status, 'unverified')
    assert.deepEqual(messages, [])

    const nonOwner = await h.send('/auth/owner-magic-link', { email: 'member@harbourfinch.example' })
    assert.equal(nonOwner.status, 202)
    const delivery = once(recorded, 'message', { signal: AbortSignal.timeout(10_000) })
    const requested = await h.send('/auth/owner-magic-link', { email: owner })
    assert.equal(requested.status, 202)
    assert.deepEqual(requested.value, nonOwner.value, 'request does not disclose mailbox eligibility')
    await delivery
    assert.equal(messages.length, 1)
    assert.equal(messages[0].to, owner)
    const link = new URL(messages[0].text.match(/https:\/\/[^\s]+\/auth\/confirm\?token=[^\s]+/)[0])
    assert.equal((await submit(await proof())).value.status, 'unverified', 'issuance alone grants no authority')
    const attempts = await Promise.all(Array.from({ length: 2 }, () =>
      h.send('/auth/confirm', { token: link.searchParams.get('token') })))
    assert.deepEqual(attempts.map(result => result.status).sort(), [303, 400])
    assert.equal((await h.send('/auth/session', undefined, attempts.find(result => result.status === 303).cookie)).value.operator.email, owner)
    assert.equal(await h.db.prepare(`SELECT count(*) AS n FROM oa_local_mail_authority a
      JOIN oa_owner_mailboxes m ON m.operator_id=a.operator_id AND m.operator_version=a.operator_version
      JOIN oa_mail_proof_owner o ON o.id=m.operator_id AND o.version=m.operator_version AND o.email=m.email`).first('n'), 1)

    const signed = await proof()
    const accepted = await submit(signed)
    assert.equal(accepted.status, 200)
    assert.deepEqual([accepted.value.status, accepted.value.mode, accepted.value.providerMessageId],
      ['accepted', 'rer', '<coaster-owner-mail@recorder.invalid>'])
    assert.deepEqual(messages.map(message => message.to), [owner, owner])
    assert.equal(messages[1].subject, 'Run Edit Run mail check')
    assert.doesNotMatch(messages[1].text, /https?:/)
    assert.equal((await submit(signed)).status, 403)

    await h.db.prepare("UPDATE oa_operators SET email='changed@harbourfinch.example' WHERE role='owner'").run()
    await h.db.prepare("UPDATE oa_operators SET email=? WHERE role='owner'").bind(owner).run()
    assert.equal(await h.db.prepare('SELECT count(*) AS n FROM oa_local_mail_authority').first('n'), 0)
    assert.equal((await submit(await proof())).value.status, 'unverified')
    assert.equal(messages.length, 2)
  } finally {
    await h.close()
  }
})
