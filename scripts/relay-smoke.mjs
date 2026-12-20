/**
 * Unit-level checks for the relay bridge that do not need a running DSH or
 * relay server: normalized view construction, pending approval/question races,
 * answer validation (including native skip), and notification link selection.
 */

import assert from 'node:assert/strict'
import { resolveConfig } from '../host/config.js'
import { ViewBuilder, normalizeBlocks, streamingFromBaseline } from '../host/relay-view.js'
import { RelayBridge } from '../host/relay.js'
import { BarkReminderRuntime } from '../host/runtime.js'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// Visible view normalization: user/assistant text, tools, and errors are kept;
// system prompts and hidden reasoning never become relay messages.
const builder = new ViewBuilder()
const event = (seq, type, data) => ({ type: 'event', event: { type, seq, time: seq, data } })
builder.applyRecords([
  event(1, 'system/message', { message: { role: 'system', content: [{ type: 'text', text: 'SECRET SYSTEM' }] } }),
  event(2, 'turn/start', { turn: 1 }),
  event(3, 'user/message', { role: 'user', content: [{ type: 'text', text: '你好' }, { type: 'image', attachment: { attachmentId: 'sha256:img', mediaType: 'image/png', width: 10, height: 10, bytes: 12, name: 'a.png' } }] }),
  event(4, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'HIDDEN' }, { type: 'text', text: '回答' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } }),
  event(5, 'tool/call', { callId: 'c1', name: 'bash', arguments: '{"command":"echo hi"}' }),
  event(6, 'tool/result', { callId: 'c1', message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'hi' }] } }),
  event(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
])
const view = builder.messageList()
assert.equal(view.length, 3)
assert.deepEqual(view[0].blocks[0], { type: 'text', text: '你好' })
assert.equal(view[0].blocks[1].type, 'image')
assert.equal(view[1].blocks.length, 1)
assert.equal(view[1].blocks[0].text, '回答')
assert.equal(view[2].name, 'bash')
assert.equal(view[2].result, 'hi')
assert.ok(!JSON.stringify(view).includes('SECRET SYSTEM'))
assert.ok(!JSON.stringify(view).includes('HIDDEN'))
assert.equal(builder.running, false)
assert.deepEqual(normalizeBlocks([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), [{ type: 'text', text: 'ab' }])
assert.deepEqual(streamingFromBaseline({ activeAttempt: { attemptId: 'a', stream: [{ chunk: { type: 'text-delta', text: 'he' } }, { chunk: { type: 'reasoning-delta', text: 'x' } }, { chunk: { type: 'text-delta', text: 'llo' } }] } }), { attemptId: 'a', text: 'hello' })

// Pending answer validation mirrors the native DSH skip result `{ selected: [] }`.
const credentials = new Map()
const ctx = {
  logger: { info() {}, warn() {} },
  get(name) {
    if (name === 'credentials') {
      return {
        async resolve(ref) { return credentials.has(ref) ? { value: credentials.get(ref) } : undefined },
        async set(ref, value) { credentials.set(ref, value) },
        async unset(ref) { credentials.delete(ref) },
      }
    }
    return undefined
  },
  fiber: undefined,
}
const { config } = resolveConfig({}, { strict: true })
const runtime = new BarkReminderRuntime(ctx, config)
runtime.relay = new RelayBridge(ctx, runtime)
const relay = runtime.relay

const approval = relay.beginApproval('s1', { toolName: 'bash', callId: 'call-1', reason: 'run command' })
assert.match(approval.id, /^approval:[0-9a-f-]{36}$/)
assert.equal(relay.pendingFor('s1')[0].callId, 'call-1')
assert.equal(relay.pendingFor('s1')[0].kind, 'approval')
assert.throws(() => relay.submitAnswer('s1', 'missing', { outcome: 'allowed-once' }), /已经处理|过期|不存在/)
relay.submitAnswer('s1', approval.id, { outcome: 'allowed-once' })
assert.equal(await approval.promise, 'allowed-once')
assert.equal(relay.hasPending('s1'), false)

const question = relay.beginQuestion('s1', {
  questions: [
    { id: 'q1', question: '选一个', options: [{ label: '甲' }, { label: '乙' }] },
    { id: 'q2', question: '补充', multiSelect: true, options: [{ label: '一' }, { label: '二' }] },
  ],
})
assert.throws(() => relay.submitAnswer('s1', question.id, { answers: [{ id: 'q1', selected: ['甲'] }] }), /所有问题/)
assert.throws(() => relay.submitAnswer('s1', question.id, { answers: [{ id: 'q1', selected: ['甲', '乙'] }, { id: 'q2', selected: [] }] }), /单选/)
assert.throws(() => relay.submitAnswer('s1', question.id, { answers: [{ id: 'q1', selected: ['不存在'] }, { id: 'q2', selected: [] }] }), /不存在/)
relay.submitAnswer('s1', question.id, { answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: ['一'], custom: ' 补充 ' }] })
assert.deepEqual(await question.promise, { answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: ['一'], custom: '补充' }] })

// A withdrawn DSH request disappears instead of leaving a stale blocking card.
const aborted = new AbortController()
const cancelledApproval = relay.beginApproval('s1', { toolName: 'bash', callId: 'call-2', reason: 'x', signal: aborted.signal })
assert.equal(relay.hasPending('s1'), true)
aborted.abort()
assert.equal(relay.hasPending('s1'), false)
assert.throws(() => relay.submitAnswer('s1', cancelledApproval.id, { outcome: 'allowed-once' }), /已经处理|过期|不存在/)

// Runtime wraps both local and remote answer paths; first valid answer wins and
// the pending entry disappears either way.
const bridgeStub = { pending: new Map(), withdrawn: [] }
bridgeStub.beginApproval = (_sessionId, request) => {
  const d = deferred()
  const id = `a-${request.callId}`
  bridgeStub.pending.set(id, d)
  return { id, promise: d.promise }
}
bridgeStub.beginQuestion = () => { const d = deferred(); return { id: 'q-remote', promise: d.promise } }
bridgeStub.withdrawPending = (_sessionId, id) => { bridgeStub.withdrawn.push(id); bridgeStub.pending.delete(id) }
runtime.relay = bridgeStub
runtime.config = { ...runtime.config, enabled: false, triggers: { ...runtime.config.triggers } }
const localApproval = deferred()
const observedApproval = runtime.onApproval({ agent: { session: { id: 'race' } }, callId: 'a1', toolName: 'bash', reason: 'x' }, () => localApproval.promise)
bridgeStub.pending.get('a-a1').resolve('rejected')
assert.equal(await observedApproval, 'rejected')
assert.ok(bridgeStub.withdrawn.includes('a-a1'))
localApproval.resolve('allowed-once')

const localQuestion = deferred()
const observedQuestion = runtime.onQuestion({ agent: { session: { id: 'race' } }, questions: [{ id: 'q', question: '?' }], wait: { callId: 'q-call' } }, () => localQuestion.promise)
localQuestion.resolve({ answers: [{ id: 'q', selected: ['local'] }] })
assert.deepEqual(await observedQuestion, { answers: [{ id: 'q', selected: ['local'] }] })

// Link selection keeps a cached stable URL while offline, and test links point
// at the relay status page only when relay pairing is enabled.
runtime.relay = new RelayBridge(ctx, runtime)
runtime.config = { ...runtime.config, relayEnabled: true, relayUrl: 'https://relay.example' }
runtime.relay.configuredInstanceId = 'inst_test'
runtime.relay.linkCache.set('s1', { url: 'https://relay.example/relay/token' })
assert.equal(await runtime.relay.linkForNotification('s1'), 'https://relay.example/relay/token')
assert.equal(runtime.relay.testUrl(), 'https://relay.example/relay/')
runtime.config.relayEnabled = false
assert.equal(runtime.relay.testUrl(), undefined)

// Configuration preserves the relay URL and defaults without exposing the
// profile-local credential namespace to the settings page.
const parsed = resolveConfig({ relayUrl: 'https://relay.example/', relayEnabled: true, relayLabel: 'Desk', relaySlot: 'ABC123' }, { strict: true })
assert.equal(parsed.errors.length, 0)
assert.equal(parsed.config.relayUrl, 'https://relay.example')
assert.equal(parsed.config.relayEnabled, true)
assert.equal(parsed.config.relaySlot, 'ABC123')

console.log('relay smoke ok')
