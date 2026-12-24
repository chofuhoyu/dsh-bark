/**
 * Unit-level checks for the relay bridge that do not need a running DSH or
 * relay server: normalized view construction, pending approval/question races,
 * answer validation (including native skip), and notification link selection.
 */

import assert from 'node:assert/strict'
import { resolveConfig } from '../host/config.js'
import { ViewBuilder, normalizeBlocks, streamingFromBaseline, displayReasoningText } from '../host/relay-view.js'
import { RelayBridge } from '../host/relay.js'
import { BarkRuntime } from '../host/runtime.js'
import { createRelayStats, applyStatsProjections, applyStatsChanges, relayStatsView } from '../host/relay-stats.js'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// Visible view normalization: user/assistant text, tools, and errors are kept;
// System prompts never become relay messages; reasoning travels as its own
// block so the relay page can render a collapsible thought section.
const builder = new ViewBuilder()
const event = (seq, type, data) => ({ type: 'event', event: { type, seq, time: seq, data } })
builder.applyRecords([
  event(1, 'system/message', { message: { role: 'system', content: [{ type: 'text', text: 'SECRET SYSTEM' }] } }),
  event(2, 'turn/start', { turn: 1 }),
  event(3, 'user/message', { role: 'user', content: [{ type: 'text', text: '你好' }, { type: 'image', attachment: { attachmentId: 'sha256:img', mediaType: 'image/png', width: 10, height: 10, bytes: 12, name: 'a.png' } }] }),
  event(4, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: '先看代码再回答' }, { type: 'text', text: '回答' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } }),
  event(5, 'tool/call', { callId: 'c1', name: 'bash', arguments: '{"command":"echo hi"}' }),
  event(6, 'tool/result', { callId: 'c1', message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'hi' }] } }),
  event(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
])
const view = builder.messageList()
assert.equal(view.length, 3)
assert.deepEqual(view[0].blocks[0], { type: 'text', text: '你好' })
assert.equal(view[0].blocks[1].type, 'image')
assert.equal(view[1].blocks.length, 2)
assert.equal(view[1].blocks[0].type, 'reasoning')
assert.equal(view[1].blocks[0].text, '先看代码再回答')
assert.equal(view[1].blocks[1].text, '回答')
assert.equal(view[2].name, 'bash')
assert.equal(view[2].result, 'hi')
assert.ok(!JSON.stringify(view).includes('SECRET SYSTEM'))
assert.ok(JSON.stringify(view).includes('先看代码再回答'))
assert.equal(displayReasoningText('<signature>sig</signature>\n可见思考'), '可见思考')
assert.equal(displayReasoningText('<signature>sig'), '')
assert.deepEqual(normalizeBlocks([{ type: 'reasoning', text: '<signature>abc</signature>\n可见思考' }]), [{ type: 'reasoning', text: '可见思考' }])
assert.equal(builder.running, false)
assert.deepEqual(normalizeBlocks([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), [{ type: 'text', text: 'ab' }])
assert.deepEqual(streamingFromBaseline({ activeAttempt: { attemptId: 'a', stream: [{ chunk: { type: 'text-delta', text: 'he' } }, { chunk: { type: 'reasoning-delta', text: 'x' } }, { chunk: { type: 'text-delta', text: 'llo' } }] } }), { attemptId: 'a', text: 'hello', reasoning: 'x' })

// Injected context stays distinct from human input, while queue and todo
// projections drive the live relay docks.
const rich = new ViewBuilder()
rich.applyRecords([
  event(1, 'turn/start', { turn: 1 }),
  event(2, 'user/message', { role: 'user', source: { kind: 'user', rpcId: 'human' }, content: [{ type: 'text', text: '真实用户消息' }] }),
  event(3, 'user/message', {
    role: 'user', source: { kind: 'agent-instructions', form: 'instructions', changes: [{ action: 'set', path: 'AGENTS.md' }] },
    content: [{ type: 'text', text: '<system-reminder>工作区提示</system-reminder>' }],
  }),
  event(4, 'user/message', {
    role: 'user', source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text: 'now' }] },
    content: [{ type: 'text', text: '<system-reminder>时间提示</system-reminder>' }],
  }),
  event(5, 'todo/write', { todos: [
    { content: '检查上下文', status: 'completed' },
    { content: '修复键盘', status: 'in_progress' },
    { content: '补测试', status: 'pending' },
  ] }),
  event(6, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [
    { id: 'inbox-1', role: 'user', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: '排队消息' }] },
  ] }),
  event(7, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 0, inserted: [
    { id: 'inbox-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '插队消息' }] },
    { id: 'ctx', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '隐藏上下文' }] },
  ] }),
])
const richMessages = rich.messageList()
assert.deepEqual(richMessages.map(item => item.role), ['user', 'context', 'context'])
assert.equal(richMessages[0].blocks[0].text, '真实用户消息')
assert.equal(richMessages[1].context.kind, 'agent-instructions')
assert.equal(richMessages[1].context.form, 'instructions')
assert.equal(richMessages[1].context.label, 'AGENTS.md')
assert.equal(richMessages[2].context.label, 'time-context')
assert.deepEqual(rich.todoList().map(item => item.status), ['completed', 'in_progress', 'pending'])
assert.deepEqual(rich.queueList().map(item => [item.id, item.placement]), [['inbox-1', 'queued'], ['inbox-2', 'steering']])

// Opening projections are authoritative over a partial replayed window; a
// new turn clears todos but keeps pending inbox entries.
const hydrated = new ViewBuilder()
hydrated.applyRecords([event(1, 'todo/write', { todos: [{ content: '旧记录', status: 'pending' }] })])
hydrated.applyProjections({
  asOfSeq: 10,
  values: {
    todos: [{ content: '投影任务', status: 'pending' }],
    inbox: { 'next-turn': [{ id: 'from-proj', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '投影队列' }] }], 'next-step': [] },
  },
})
assert.deepEqual(hydrated.todoList(), [{ content: '投影任务', status: 'pending' }])
assert.deepEqual(hydrated.queueList().map(item => item.id), ['from-proj'])
hydrated.applyEvent({ type: 'turn/start', seq: 11, time: 11, data: { turn: 2 } })
assert.deepEqual(hydrated.todoList(), [])
assert.deepEqual(hydrated.queueList().map(item => item.id), ['from-proj'])
hydrated.applyEvent({ type: 'agent/inbox/spliced', seq: 12, time: 12, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
assert.deepEqual(hydrated.queueList(), [])

// Whole-session statistics preserve DSH's projection values and ignore
// malformed or unrelated projection changes.
const stats = createRelayStats()
assert.equal(relayStatsView(stats).session.steps, 0)
assert.equal(applyStatsProjections(stats, {
  sessionStats: { turns: 2, steps: 9, llmMs: 5200, toolMs: 3400, ttftMs: 800, ttftSteps: 4, decodeMs: 2000, decodeTokens: 600 },
  tokenUsage: { uncachedInputTokens: 1200, outputTokens: 600, cacheReadTokens: 8800, cacheWriteTokens: 300 },
  contextPressure: { pressureTokens: 41000, projectedTokens: 43000, contextWindow: 128000 },
  contextBreakdown: { systemTokens: 8000, toolsTokens: 4000, messageTokens: 30000 },
}), true)
let statsView = relayStatsView(stats)
assert.equal(statsView.session.turns, 2)
assert.equal(statsView.session.steps, 9)
assert.equal(statsView.session.decodeTokens, 600)
assert.equal(statsView.usage.cacheReadTokens, 8800)
assert.equal(statsView.pressure.projectedTokens, 43000)
assert.equal(statsView.breakdown.messageTokens, 30000)
assert.equal(applyStatsChanges(stats, [{ key: 'title', val: 'ignored' }]), false)
assert.equal(applyStatsChanges(stats, [{ key: 'sessionStats', val: { ...statsView.session, steps: 10 } }]), true)
assert.equal(relayStatsView(stats).session.steps, 10)
assert.equal(applyStatsChanges(stats, [{ key: 'contextPressure', val: { contextWindow: 128000 } }]), true)
assert.equal(relayStatsView(stats).pressure.contextWindow, 128000)
assert.equal(relayStatsView(stats).pressure.projectedTokens, null)
assert.deepEqual(relayStatsView(stats).usage, statsView.usage)
applyStatsProjections(stats, { tokenUsage: { uncachedInputTokens: -5, outputTokens: 'bad', cacheReadTokens: 10.4, cacheWriteTokens: 0 } })
assert.deepEqual(relayStatsView(stats).usage, { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 10, cacheWriteTokens: 0 })

// Pending answer validation mirrors the native DSH skip result `{ selected: [] }`.
const credentials = new Map()
const controllerCalls = []
const permissionCalls = []
const modelCalls = []
const catalogSummaries = [
  { sessionId: 'catalog-active', updatedAt: 500, running: true, blank: false, agentAvailable: true, projections: { kind: 'cached', asOfSeq: 1, values: { title: '活跃会话' } } },
  { sessionId: 'catalog-blank', updatedAt: 400, running: false, blank: true, agentAvailable: false, projections: { kind: 'cached', asOfSeq: 2, values: { title: null } } },
  { sessionId: 'catalog-archived', updatedAt: 300, running: false, blank: false, projections: { kind: 'cached', asOfSeq: 3, values: { title: '已归档' } } },
  { sessionId: 'catalog-subagent', updatedAt: 250, origin: 'subagent', running: false, blank: false },
  { sessionId: 'catalog-side', updatedAt: 240, origin: 'side', running: false, blank: false },
  { sessionId: 'catalog-other', updatedAt: 100, running: false, blank: false, projections: { kind: 'cached', asOfSeq: 4, values: { title: '其他会话' } } },
]
const catalogWorkspaces = [
  { id: 'ws-main', title: '主工作区', path: '/work/main', sessionIds: ['catalog-blank', 'catalog-active', 'catalog-archived', 'catalog-subagent', 'catalog-side'] },
  { id: 'ws-empty', title: '空工作区', path: '/work/empty', sessionIds: [] },
]
const controllerStub = {
  async prompt(request) { controllerCalls.push({ kind: 'prompt', request }) ; return { accepted: true } },
  async updateQueue(request) { controllerCalls.push({ kind: 'updateQueue', request }); return { accepted: true } },
  async list() { controllerCalls.push({ kind: 'list' }); return { items: catalogSummaries } },
  async create(request) {
    controllerCalls.push({ kind: 'create', request })
    return { sessionId: 'catalog-created', agentPreset: 'default' }
  },
  async selectModel(request) {
    controllerCalls.push({ kind: 'selectModel', request })
    return { selected: { provider: request.provider, model: request.model, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) } }
  },
}
const permissionPresetsStub = {
  catalog() {
    return {
      options: [
        { value: 'read-only', name: 'read-only' },
        { value: 'workspace-write', name: 'workspace-write' },
        { value: 'danger-full-access', name: 'danger-full-access' },
        { value: 'auto', name: 'auto', description: 'Auto review' },
        { value: 'custom', name: 'custom' },
      ],
      defaultPreset: 'workspace-write',
    }
  },
  async setPreset(request) {
    permissionCalls.push(request)
    return { currentValue: request.preset }
  },
}
const modelControllerStub = {
  async catalog() {
    return {
      default: { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'high' },
      routableProviders: ['deepseek-account'],
      groups: [{
        id: 'deepseek-account',
        name: 'DeepSeek Account',
        models: [{
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          description: 'General model',
          badge: { text: { zh: '推荐', en: 'Recommended' }, tone: 'info' },
          reasoning: {
            defaultEffort: 'high',
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
          },
        }],
      }],
      failures: [{ id: 'broken-provider', name: 'Broken', message: 'credential missing' }],
    }
  },
}
const llmStub = {
  async resolveCallConfig(config) {
    modelCalls.push(config)
    if (config.model === 'missing-model') throw new Error('unknown model')
    return config
  },
}
const workspaceRegistryStub = {
  list: () => catalogWorkspaces,
  get: id => catalogWorkspaces.find(item => item.id === id),
  archivedSessionIds: ['catalog-archived'],
}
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
    if (name === 'sessionController') return controllerStub
    if (name === 'workspaceRegistry') return workspaceRegistryStub
    if (name === 'permissionPresets') return permissionPresetsStub
    if (name === 'modelController') return modelControllerStub
    if (name === 'llm') return llmStub
    return undefined
  },
  fiber: undefined,
}
const { config } = resolveConfig({}, { strict: true })
const runtime = new BarkRuntime(ctx, config)
runtime.relay = new RelayBridge(ctx, runtime)
const relay = runtime.relay

// The relay can read the workspace/session catalog and create a blank session through DSH.
const catalog = await relay.handleServerRequest('catalog.list', {})
assert.deepEqual(catalog.workspaces.map(item => item.id), ['ws-main', 'ws-empty'])
assert.deepEqual(catalog.workspaces[0].sessions.map(item => item.sessionId), ['catalog-active', 'catalog-blank'])
assert.equal(catalog.workspaces[0].sessions[0].title, '活跃会话')
assert.equal(catalog.workspaces[0].sessions[0].running, true)
assert.equal(catalog.workspaces[0].sessions[1].blank, true)
assert.deepEqual(catalog.otherSessions.map(item => item.sessionId), ['catalog-other'])
assert.equal(catalog.otherSessions[0].title, '其他会话')
assert.ok(!JSON.stringify(catalog).includes('catalog-archived'))
assert.ok(!JSON.stringify(catalog).includes('catalog-subagent'))
assert.deepEqual(catalog.createOptions.permission, {
  options: [
    { value: 'read-only', name: 'read-only' },
    { value: 'workspace-write', name: 'workspace-write' },
    { value: 'danger-full-access', name: 'danger-full-access' },
    { value: 'auto', name: 'auto', description: 'Auto review' },
  ],
  defaultPreset: 'workspace-write',
})
assert.deepEqual(catalog.createOptions.models, {
  default: { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'high' },
  groups: [{
    id: 'deepseek-account',
    name: 'DeepSeek Account',
    models: [{
      id: 'deepseek-chat',
      name: 'DeepSeek Chat',
      description: 'General model',
      badge: { text: '推荐', tone: 'info' },
      reasoning: {
        efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        defaultEffort: 'high',
      },
    }],
  }],
  failures: [{ id: 'broken-provider', name: 'Broken', message: 'credential missing' }],
})
const createdCatalogSession = await relay.handleServerRequest('session.create', { workspaceId: 'ws-empty' })
assert.deepEqual(createdCatalogSession, { sessionId: 'catalog-created', title: '', agentPreset: 'default' })
let createCall = controllerCalls.findLast(call => call.kind === 'create')
assert.deepEqual(createCall.request, { workspaceId: 'ws-empty' })
assert.equal(permissionCalls.length, 0)
assert.equal(controllerCalls.filter(call => call.kind === 'selectModel').length, 0)

// New relay clients can choose a permission preset and model while creating;
// both are validated before any session is made and then applied through DSH.
const configuredCatalogSession = await relay.handleServerRequest('session.create', {
  workspaceId: 'ws-main',
  permissionPreset: 'auto',
  model: { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'high' },
})
assert.deepEqual(configuredCatalogSession, {
  sessionId: 'catalog-created',
  title: '',
  agentPreset: 'default',
  permissionPreset: 'auto',
  model: { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'high' },
})
createCall = controllerCalls.findLast(call => call.kind === 'create')
assert.deepEqual(createCall.request, { workspaceId: 'ws-main' })
assert.deepEqual(permissionCalls, [{ sessionId: 'catalog-created', preset: 'auto' }])
assert.deepEqual(controllerCalls.findLast(call => call.kind === 'selectModel').request, {
  sessionId: 'catalog-created',
  provider: 'deepseek-account',
  model: 'deepseek-chat',
  reasoningEffort: 'high',
})
assert.deepEqual(modelCalls.at(-1), { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'high' })
const createsBeforeInvalid = controllerCalls.filter(call => call.kind === 'create').length
await assert.rejects(
  () => relay.handleServerRequest('session.create', { workspaceId: 'ws-main', permissionPreset: 'auto-missing' }),
  /审查模式不可用/,
)
await assert.rejects(
  () => relay.handleServerRequest('session.create', {
    workspaceId: 'ws-main',
    model: { provider: 'deepseek-account', model: 'missing-model' },
  }),
  /模型不可用/,
)
assert.equal(controllerCalls.filter(call => call.kind === 'create').length, createsBeforeInvalid)
await assert.rejects(() => relay.handleServerRequest('session.create', { workspaceId: 'ws-missing' }), /工作区不存在/)
await assert.rejects(() => relay.handleServerRequest('session.create', {}), /缺少工作区 ID/)

// Auto-review-feedback snapshots travel with pending approvals, update live,
// and expose the staged note and delivery state without duplicating its logic.
const reviewListeners = new Set()
const submittedFeedback = []
const reviewSnapshot = {
  protocol: 1,
  kind: 'review',
  sessionId: 's-review',
  callId: 'call-review',
  toolName: 'bash',
  reason: { raw: 'Auto review denied tool "bash": x', reviewer: 'x' },
  command: 'rm -rf build/',
  translation: { status: 'ok', text: '删除构建目录', targetLanguage: 'zh-CN' },
  annotations: { status: 'skipped', targetLanguage: 'zh-CN' },
  config: { protocol: 1, noteEnabled: true },
}
const reviewService = {
  protocol: 1,
  describe: (sessionId, callId) => (sessionId === 's-review' && callId === 'call-review' ? reviewSnapshot : undefined),
  submit: async (input) => {
    submittedFeedback.push(input)
    return input.note === 'too long' ? { ok: false, code: 'note-too-long', message: 'note exceeds 2000 characters' } : { ok: true }
  },
  delivery: () => 'delivered',
  annotations: async (sessionId, callId, locale) => ({
    status: 'ok',
    annotations: [{ start: 0, end: 12, quote: 'rm -rf build/', title: '删除目录', note: '说明' }],
    targetLanguage: locale ?? 'zh-CN',
  }),
  subscribe: (listener) => {
    reviewListeners.add(listener)
    return () => { reviewListeners.delete(listener) }
  },
  cardAsset: async () => ({
    source: 'window.__ModuleLoader__.load({ id: "dsh-auto-review-feedback", factory: () => ({}) })',
    hash: 'a'.repeat(64),
  }),
}
const detachReview = runtime.attachReviewService(reviewService)
assert.equal(runtime.reviewSnapshot('s-review', 'call-review').translation.text, '删除构建目录')
const firstReviewPending = relay.beginApproval('s-review', {
  toolName: 'bash', callId: 'call-review', reason: 'Auto review denied tool "bash": x',
}, runtime.reviewSnapshot('s-review', 'call-review'))
assert.equal(relay.pendingFor('s-review')[0].review.translation.text, '删除构建目录')
const finalSnapshot = {
  ...reviewSnapshot,
  translation: { status: 'ok', text: '最终译文', targetLanguage: 'zh-CN' },
  annotations: { status: 'ok', annotations: [{ start: 0, end: 12, quote: 'rm -rf build/', title: '删除目录', note: '说明' }], targetLanguage: 'zh-CN' },
}
for (const listener of reviewListeners) listener({ type: 'updated', snapshot: finalSnapshot })
assert.equal(relay.pendingFor('s-review')[0].review.translation.text, '最终译文')
assert.equal(relay.pendingFor('s-review')[0].review.annotations.annotations[0].title, '删除目录')
assert.deepEqual(
  await relay.handleServerRequest('session.review.note', {
    sessionId: 's-review', callId: 'call-review', note: '不要删 build/', forward: true, locale: 'zh-CN',
  }),
  { ok: true },
)
assert.deepEqual(submittedFeedback.at(-1), {
  sessionId: 's-review', callId: 'call-review', note: '不要删 build/', forward: true, locale: 'zh-CN',
})
assert.deepEqual(
  await relay.handleServerRequest('session.review.delivery', { sessionId: 's-review', callId: 'call-review' }),
  { state: 'delivered' },
)
assert.deepEqual(
  await relay.handleServerRequest('session.review.annotations', {
    sessionId: 's-review', callId: 'call-review', locale: 'zh-CN',
  }),
  {
    view: {
      status: 'ok',
      annotations: [{ start: 0, end: 12, quote: 'rm -rf build/', title: '删除目录', note: '说明' }],
      targetLanguage: 'zh-CN',
    },
  },
)
await assert.rejects(
  () => relay.handleServerRequest('session.review.note', {
    sessionId: 's-review', callId: 'call-review', note: 'too long', forward: false,
  }),
  /note exceeds/,
)
for (const listener of reviewListeners) listener({ type: 'removed', sessionId: 's-review', callId: 'call-review' })
assert.equal(relay.pendingFor('s-review')[0].review, undefined)
relay.submitAnswer('s-review', firstReviewPending.id, { outcome: 'allowed-once' })
assert.equal(await firstReviewPending.promise, 'allowed-once')
detachReview()
assert.equal(reviewListeners.size, 0)

const approval = relay.beginApproval('s1', { toolName: 'bash', callId: 'call-1', reason: 'run command' })
assert.match(approval.id, /^approval:[0-9a-f-]{36}$/)
assert.equal(relay.pendingFor('s1')[0].callId, 'call-1')
assert.equal(relay.pendingFor('s1')[0].kind, 'approval')
assert.throws(() => relay.submitAnswer('s1', 'missing', { outcome: 'allowed-once' }), /已经处理|过期|不存在/)
relay.submitAnswer('s1', approval.id, { outcome: 'allowed-once' })
assert.equal(await approval.promise, 'allowed-once')
assert.equal(relay.hasPending('s1'), false)

// Message delivery passes the selected mode through, and queued-item steering
// uses DSH's own updateQueue action.
await relay.sendMessage('s1', { text: '默认排队', requestId: 'req-queue' })
assert.equal(controllerCalls.at(-1).request.mode, 'queue')
await relay.sendMessage('s1', { text: '立即插队', requestId: 'req-steer', mode: 'steer' })
assert.equal(controllerCalls.at(-1).request.mode, 'steer')
await assert.rejects(() => relay.sendMessage('s1', { text: 'x', requestId: 'req-bad', mode: 'interrupt' }), /发送方式无效/)
await relay.handleServerRequest('session.queue.steer', { sessionId: 's1', itemId: 'inbox-1' })
assert.deepEqual(controllerCalls.at(-1), { kind: 'updateQueue', request: { sessionId: 's1', itemId: 'inbox-1', action: { kind: 'steer' } } })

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

// A remote answer withdraws the downstream (DSH Web) answerer through a
// private signal, without aborting the tool/turn's original signal.
const originalApproval = new AbortController()
const downstreamApproval = deferred()
let downstreamApprovalSignal
let downstreamAborted = false
const signalRequest = { agent: { session: { id: 'race' } }, callId: 'remote-signal', toolName: 'bash', reason: 'x', signal: originalApproval.signal }
const observedRemoteSignal = runtime.onApproval(signalRequest, () => {
  downstreamApprovalSignal = signalRequest.signal
  downstreamApprovalSignal.addEventListener('abort', () => { downstreamAborted = true }, { once: true })
  return downstreamApproval.promise
})
assert.notEqual(downstreamApprovalSignal, originalApproval.signal)
bridgeStub.pending.get('a-remote-signal').resolve('allowed-once')
assert.equal(await observedRemoteSignal, 'allowed-once')
assert.equal(downstreamAborted, true)
assert.equal(originalApproval.signal.aborted, false)
assert.equal(signalRequest.signal, originalApproval.signal)
downstreamApproval.reject(new Error('withdrawn locally for test cleanup'))

// When the local answer wins, the browser-side remote request is withdrawn
// too and the original signal is restored untouched.
const originalQuestion = new AbortController()
const localAnswer = deferred()
let localQuestionSignal
const localSignalRequest = {
  agent: { session: { id: 'race' } }, signal: originalQuestion.signal,
  questions: [{ id: 'q', question: '?' }], wait: { callId: 'local-signal' },
}
const observedLocalSignal = runtime.onQuestion(localSignalRequest, () => {
  localQuestionSignal = localSignalRequest.signal
  return localAnswer.promise
})
assert.notEqual(localQuestionSignal, originalQuestion.signal)
localAnswer.resolve({ answers: [{ id: 'q', selected: ['local'] }] })
assert.deepEqual(await observedLocalSignal, { answers: [{ id: 'q', selected: ['local'] }] })
assert.equal(localQuestionSignal.aborted, true)
assert.equal(originalQuestion.signal.aborted, false)
assert.equal(localSignalRequest.signal, originalQuestion.signal)

// Original cancellation still reaches the downstream answerer.
const cancellation = new AbortController()
const cancellationRequest = { agent: { session: { id: 'race' } }, callId: 'cancel-signal', toolName: 'bash', reason: 'x', signal: cancellation.signal }
const observedCancellation = runtime.onApproval(cancellationRequest, () => new Promise((_, reject) => {
  cancellationRequest.signal.addEventListener('abort', () => reject(new Error('downstream withdrawn')), { once: true })
}))
cancellation.abort(new Error('turn stopped'))
await assert.rejects(observedCancellation, /downstream withdrawn/)
assert.equal(cancellationRequest.signal, cancellation.signal)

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

// The name belongs to the connection key: pairing sends no name, adopts the
// label returned by the relay, and follows admin renames on the live socket.
{
  const pairConfig = resolveConfig({}, { strict: true }).config
  const pairRuntime = new BarkRuntime(ctx, pairConfig)
  let enrollBody
  const pairRelay = new RelayBridge(ctx, pairRuntime, {
    fetch: async (_url, options) => {
      enrollBody = JSON.parse(String(options.body))
      return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'inst_pair', label: '办公室主机', protocol: 1 }) }
    },
  })
  pairRelay.connect = () => {}
  await pairRelay.pair('dshk_test', 'https://relay.example')
  assert.equal(enrollBody.label, undefined)
  assert.equal(pairRuntime.config.relayLabel, '办公室主机')
  assert.equal((await pairRelay.status()).label, '办公室主机')
  await pairRelay.handleMessage({}, JSON.stringify({ type: 'notify', method: 'instance.updated', params: { label: '新名字' } }))
  assert.equal(pairRuntime.config.relayLabel, '新名字')
  assert.equal((await pairRelay.status()).label, '新名字')
  assert.equal(pairRelay.updateServerLabel('  '), false)
  assert.equal(pairRuntime.config.relayLabel, '新名字')
  pairRelay.dispose()
}

// A relay request timeout means the socket stopped serving traffic even while
// it still looked open. The bridge must leave "connected", fail the other
// pending requests, and schedule a reconnect instead of leaving the panel
// showing a green dot beside a request error.
{
  let closed
  const ws = {
    readyState: 1,
    send() {},
    close(code, reason) { closed = { code, reason }; this.readyState = 3 },
  }
  const timeoutRuntime = new BarkRuntime(ctx, {
    ...runtime.config, relayEnabled: true, relaySlot: 'ABC123', relayUrl: 'https://relay.example',
  })
  const timeoutRelay = new RelayBridge(ctx, timeoutRuntime)
  timeoutRelay.configuredInstanceId = 'inst_timeout'
  timeoutRelay.state = 'connected'
  timeoutRelay.ws = ws
  const keepAlive = setTimeout(() => {}, 5_000)
  const first = timeoutRelay.requestServer('link.ensure', { sessionId: 's-timeout' }, 20)
  const second = timeoutRelay.requestServer('session.attach', { sessionId: 's-timeout' }, 1_000)
  await assert.rejects(first, error => error.code === 'timeout' && /中继请求超时/.test(error.message))
  await assert.rejects(second, error => error.code === 'offline' && /中继连接已断开/.test(error.message))
  clearTimeout(keepAlive)
  assert.equal(timeoutRelay.ws, null)
  assert.deepEqual(closed, { code: 4000, reason: 'request timeout' })
  assert.equal(timeoutRelay.state, 'reconnecting')
  assert.equal(timeoutRelay.lastError, '中继请求超时')
  assert.equal(timeoutRelay.serverRequests.size, 0)
  assert.ok(timeoutRelay.reconnectTimer, 'the timeout must schedule a reconnect')
  const status = await timeoutRelay.status()
  assert.equal(status.connected, false)
  assert.equal(status.state, 'reconnecting')
  timeoutRelay.dispose()
}

console.log('relay smoke ok')
