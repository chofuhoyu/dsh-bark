/**
 * DSH-side relay bridge: enrolls this profile as a unique instance, keeps an
 * outbound authenticated WebSocket to the relay, exposes session links to the
 * notification runtime, and translates relay actions into DSH service calls.
 */

import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { ViewBuilder, titleFromProjections, streamingFromBaseline } from './relay-view.js'
import { createRelayStats, applyStatsProjections, applyStatsChanges, relayStatsView } from './relay-stats.js'

const PROTOCOL = 1
const RECONNECT_DELAYS = [800, 1500, 3000, 5000, 10_000, 20_000]
const MAX_MESSAGE_TEXT = 100_000
const MAX_PENDING_QUESTIONS = 30

function slotName() {
  return randomBytes(6).toString('hex').toUpperCase()
}

function normalizeRelayUrl(value) {
  let url
  try { url = new URL(String(value ?? '').trim()) } catch { throw Object.assign(new Error('中继地址不是有效的 URL'), { code: 'bad_url' }) }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw Object.assign(new Error('中继地址只支持 https 或 http'), { code: 'bad_url' })
  if (url.search || url.hash) throw Object.assign(new Error('中继地址不能包含查询串或片段'), { code: 'bad_url' })
  return url.toString().replace(/\/+$/, '')
}

function wsUrlFor(base) {
  const url = new URL(base)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/relay/_plugin/ws`
  return url.toString()
}

function keyRefs(slot) {
  return {
    privateKey: `BARK_RELAY_${slot}_PRIVATE_KEY`,
    instanceId: `BARK_RELAY_${slot}_INSTANCE_ID`,
  }
}

function pluginVersion() {
  try {
    const file = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof file.version === 'string' ? file.version : ''
  } catch { return '' }
}

function errorOf(error) {
  return { code: error?.code ?? 'error', message: error instanceof Error ? error.message : String(error) }
}

function paramsValidLinkChange(value) {
  return value !== null && typeof value === 'object' && typeof value.sessionId === 'string' && value.sessionId !== ''
}

function requestId() {
  return randomUUID()
}

function trimmedText(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function localizedLabel(value, max = 80) {
  if (typeof value === 'string') return value.trim().slice(0, max)
  if (!value || typeof value !== 'object') return ''
  for (const key of ['zh', 'en']) {
    if (typeof value[key] === 'string' && value[key].trim() !== '') return value[key].trim().slice(0, max)
  }
  for (const item of Object.values(value)) {
    if (typeof item === 'string' && item.trim() !== '') return item.trim().slice(0, max)
  }
  return ''
}

function normalizePermissionCatalog(catalog) {
  const options = []
  for (const option of Array.isArray(catalog?.options) ? catalog.options : []) {
    if (options.length >= 20) break
    const value = trimmedText(option?.value ?? option?.id, 80)
    if (!value || value === 'custom' || options.some(item => item.value === value)) continue
    const name = trimmedText(option?.name, 120) || value
    const description = trimmedText(option?.description, 500)
    options.push({ value, name, ...(description ? { description } : {}) })
  }
  const rawDefault = trimmedText(catalog?.defaultPreset, 80)
  return {
    options,
    defaultPreset: options.some(item => item.value === rawDefault) ? rawDefault : (options[0]?.value ?? ''),
  }
}

function modelSelection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const provider = trimmedText(value.provider, 160)
  const model = trimmedText(value.model, 200)
  if (!provider || !model) return null
  const reasoningEffort = trimmedText(value.reasoningEffort, 80)
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

function normalizeModelCatalog(catalog) {
  const groups = []
  const failures = []
  let modelCount = 0
  for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
    if (groups.length >= 30 || modelCount >= 400) break
    const id = trimmedText(group?.id, 160)
    if (!id) continue
    const models = []
    for (const model of Array.isArray(group?.models) ? group.models : []) {
      if (models.length >= 200 || modelCount >= 400) break
      const modelId = trimmedText(model?.id, 200)
      if (!modelId || models.some(item => item.id === modelId)) continue
      const item = { id: modelId, name: trimmedText(model?.name, 200) || modelId }
      const description = trimmedText(model?.description, 500)
      if (description) item.description = description
      const badgeText = localizedLabel(model?.badge?.text)
      if (badgeText) {
        const badgeTone = ['neutral', 'info', 'success', 'warning'].includes(model?.badge?.tone) ? model.badge.tone : 'neutral'
        item.badge = { text: badgeText, tone: badgeTone }
      }
      const reasoning = model?.reasoning
      if (reasoning && Array.isArray(reasoning.efforts)) {
        const efforts = []
        const seen = new Set()
        for (const effort of reasoning.efforts) {
          if (efforts.length >= 20) break
          const effortId = trimmedText(effort?.id, 80)
          if (!effortId || seen.has(effortId)) continue
          seen.add(effortId)
          const effortName = trimmedText(effort?.name, 120) || effortId
          const effortDescription = trimmedText(effort?.description, 300)
          efforts.push({ id: effortId, name: effortName, ...(effortDescription ? { description: effortDescription } : {}) })
        }
        if (efforts.length > 0) {
          const defaultEffort = trimmedText(reasoning.defaultEffort, 80)
          item.reasoning = {
            efforts,
            ...(efforts.some(effort => effort.id === defaultEffort) ? { defaultEffort } : {}),
          }
        }
      }
      models.push(item)
      modelCount += 1
    }
    if (models.length > 0) groups.push({ id, name: trimmedText(group?.name, 160) || id, models })
  }
  for (const failure of Array.isArray(catalog?.failures) ? catalog.failures : []) {
    if (failures.length >= 20) break
    const id = trimmedText(failure?.id, 160)
    if (!id) continue
    failures.push({
      id,
      name: trimmedText(failure?.name, 160) || id,
      message: trimmedText(failure?.message, 500),
    })
  }
  const selected = modelSelection(catalog?.default)
  return { ...(selected ? { default: selected } : {}), groups, failures }
}

function requestedModelSelection(value) {
  if (value === undefined || value === null || value === '') return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('模型选择格式不正确'), { code: 'bad_request' })
  }
  const selected = modelSelection(value)
  if (!selected) throw Object.assign(new Error('请选择完整的模型'), { code: 'bad_request' })
  if (value.reasoningEffort !== undefined && value.reasoningEffort !== null && typeof value.reasoningEffort !== 'string') {
    throw Object.assign(new Error('推理强度格式不正确'), { code: 'bad_request' })
  }
  return selected
}

function cleanPublicQuestions(questions) {
  return questions.slice(0, MAX_PENDING_QUESTIONS).map((question) => ({
    id: String(question.id),
    question: String(question.question ?? ''),
    ...(typeof question.detail === 'string' && question.detail !== '' ? { detail: question.detail } : {}),
    ...(typeof question.header === 'string' && question.header !== '' ? { header: question.header } : {}),
    ...(Array.isArray(question.options) && question.options.length > 0
      ? { options: question.options.map(option => ({ label: String(option.label ?? ''), ...(typeof option.description === 'string' && option.description ? { description: option.description } : {}) })) }
      : {}),
    ...(question.multiSelect === true ? { multiSelect: true } : {}),
    ...(question.intent && typeof question.intent === 'object' ? { intent: question.intent } : {}),
  }))
}

function validateAnswers(questions, answers) {
  if (!Array.isArray(answers)) throw Object.assign(new Error('回答格式不正确'), { code: 'bad_answer' })
  const byId = new Map(questions.map(question => [String(question.id), question]))
  const seen = new Set()
  const normalized = []
  for (const answer of answers) {
    if (!answer || typeof answer !== 'object') throw Object.assign(new Error('回答项格式不正确'), { code: 'bad_answer' })
    const id = String(answer.id ?? '')
    const question = byId.get(id)
    if (!question || seen.has(id)) throw Object.assign(new Error('回答的问题不存在或重复'), { code: 'bad_answer' })
    seen.add(id)
    if (!Array.isArray(answer.selected) || answer.selected.some(value => typeof value !== 'string')) {
      throw Object.assign(new Error('选项格式不正确'), { code: 'bad_answer' })
    }
    let selected = answer.selected.slice()
    if (question.multiSelect !== true && selected.length > 1) {
      throw Object.assign(new Error('单选题只能选择一个选项'), { code: 'bad_answer' })
    }
    if (Array.isArray(question.options) && question.options.length > 0) {
      const valid = new Set(question.options.map(option => String(option.label)))
      if (selected.some(label => !valid.has(label))) throw Object.assign(new Error('所选选项不存在'), { code: 'bad_answer' })
    } else {
      selected = []
    }
    const custom = typeof answer.custom === 'string' ? answer.custom.trim() : ''
    if (question.multiSelect !== true && custom !== '') selected = []
    normalized.push({ id, selected, ...(custom === '' ? {} : { custom: custom.slice(0, 8000) }) })
  }
  if (seen.size !== byId.size) throw Object.assign(new Error('请回答所有问题，或明确跳过'), { code: 'bad_answer' })
  return { answers: normalized }
}

class RelaySession {
  constructor(bridge, sessionId) {
    this.bridge = bridge
    this.ctx = bridge.ctx
    this.sessionId = sessionId
    this.builder = new ViewBuilder()
    this.revision = 0
    this.streamingText = ''
    this.streamingReasoningText = ''
    this.streamingAttemptId = ''
    this.oldestSeq = null
    this.hasMore = false
    this.started = false
    this.disposed = false
    this.abort = new AbortController()
    this.iterator = undefined
    this.startPromise = undefined
    this.streamTimer = undefined
    this.lastSeq = -1
    this.knownAttachments = new Map()
    this.stats = createRelayStats()
    this.statsSeq = -1
    this.projectionIterator = undefined
  }

  async start() {
    if (this.disposed) throw Object.assign(new Error('会话订阅已经关闭'), { code: 'disposed' })
    if (this.started) return
    if (this.startPromise) return this.startPromise
    this.startPromise = (async () => {
      const controller = this.ctx.get('sessionController')
      if (!controller || typeof controller.follow !== 'function') throw Object.assign(new Error('DSH 当前没有可用的会话控制器'), { code: 'unavailable' })
      const stream = controller.follow({
        address: { kind: 'session', sessionId: this.sessionId },
        activate: true, assistantStream: true, maxMessages: 200,
      }, this.abort.signal)
      this.iterator = stream[Symbol.asyncIterator]()
      const first = await this.iterator.next()
      if (first.done) throw Object.assign(new Error('会话不存在或无法读取'), { code: 'not_found' })
      const snapshot = first.value
      this.applySnapshot(snapshot)
      // A follow opening is a bounded tail window and may start after the
      // current turn's `turn/start`. Ask the passive state endpoint for the
      // authoritative running flag, otherwise the composer hides steering
      // controls until the next turn even though the agent is still working.
      if (typeof controller.state === 'function') {
        try {
          const current = await controller.state({ sessionId: this.sessionId }, AbortSignal.timeout(5000))
          if (typeof current?.running === 'boolean') this.builder.running = current.running
        } catch (error) {
          this.bridge.ctx.logger.warn(`bark: could not read relay session state: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      this.started = true
      this.pushView()
      void this.consume()
      void this.watchProjections(controller)
    })()
    try { await this.startPromise } catch (error) { this.startPromise = undefined; this.disposed = true; throw error }
  }

  applySnapshot(snapshot) {
    this.builder.applyRecords(snapshot.records)
    this.builder.applyProjections(snapshot.projections)
    const asOfSeq = Number(snapshot.projections?.asOfSeq)
    if (Number.isFinite(asOfSeq)) this.statsSeq = asOfSeq
    applyStatsProjections(this.stats, snapshot.projections?.values)
    const projectedTitle = titleFromProjections(snapshot.projections)
    if (projectedTitle) this.builder.title = projectedTitle
    if (!this.builder.title) this.builder.title = this.bridge.liveTitle(this.sessionId)
    this.oldestSeq = Array.isArray(snapshot.records) && snapshot.records.length > 0 ? snapshot.records[0]?.event?.seq ?? snapshot.records[0]?.seq ?? null : null
    this.hasMore = snapshot.hasMore === true
    const stream = streamingFromBaseline(snapshot.assistantStream)
    if (stream) {
      this.streamingAttemptId = stream.attemptId
      this.streamingText = stream.text
      this.streamingReasoningText = stream.reasoning || ''
      if (this.streamingText || this.streamingReasoningText) this.builder.running = true
    }
  }

  async consume() {
    try {
      while (!this.disposed) {
        const next = await this.iterator.next()
        if (next.done) break
        const frame = next.value
        if (frame?.type === 'event' && frame.event) {
          if (this.builder.applyEvent(frame.event)) {
            if (frame.event.type === 'assistant/message' || frame.event.type === 'turn/end' || frame.event.type === 'session/title') this.clearStreaming()
            this.revision += 1
            this.pushView()
          }
        } else if (frame?.type === 'assistant-stream' && frame.frame) {
          this.handleAssistantFrame(frame.frame)
        }
      }
    } catch (error) {
      if (!this.disposed && !this.abort.signal.aborted) {
        this.bridge.ctx.logger.warn(`bark: relay session stream failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      if (!this.disposed) {
        this.disposed = true
        this.abort.abort()
        if (this.bridge.sessions.get(this.sessionId) === this) this.bridge.sessions.delete(this.sessionId)
        this.bridge.notify('session.history_error', { sessionId: this.sessionId, message: '会话实时订阅已结束，请重新打开链接或刷新页面' })
      }
    }
  }

  /**
   * Follow DSH's wire projections for whole-session counters and token usage.
   * The opening snapshot is a bounded message window, while these statistics
   * must come from the whole-log projections rather than from visible messages.
   */
  async watchProjections(controller) {
    if (typeof controller.observeProjections !== 'function') return
    try {
      const stream = controller.observeProjections({ sessionId: this.sessionId }, this.abort.signal)
      const iterator = stream[Symbol.asyncIterator]()
      this.projectionIterator = iterator
      const first = await iterator.next()
      if (first.done || first.value?.type !== 'ready') return
      // Close the small gap between the follow snapshot and listener readiness
      // with an exact baseline; buffered frames at or below it are skipped.
      if (typeof controller.projections === 'function') {
        try {
          const baseline = await controller.projections({ sessionId: this.sessionId }, AbortSignal.timeout(5000))
          if (baseline?.kind === 'sequenced' && baseline.values) {
            const seq = Number(baseline.asOfSeq)
            if (Number.isFinite(seq)) this.statsSeq = Math.max(this.statsSeq, seq)
            if (applyStatsProjections(this.stats, baseline.values) && this.started && !this.disposed) {
              this.revision += 1
              this.pushView()
            }
          }
        } catch (error) {
          if (!this.disposed) this.bridge.ctx.logger.warn(`bark: could not read relay stats baseline: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      while (!this.disposed) {
        const next = await iterator.next()
        if (next.done) break
        const frame = next.value
        if (frame?.type !== 'projection') continue
        const seq = Number(frame.seq)
        if (Number.isFinite(seq) && seq <= this.statsSeq) continue
        if (Number.isFinite(seq)) this.statsSeq = seq
        if (applyStatsChanges(this.stats, frame.changes) && this.started && !this.disposed) {
          this.revision += 1
          this.pushView()
        }
      }
    } catch (error) {
      if (!this.disposed && !this.abort.signal.aborted) {
        this.bridge.ctx.logger.warn(`bark: relay stats stream failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  handleAssistantFrame(frame) {
    if (frame.type === 'start') {
      this.streamingAttemptId = String(frame.attemptId ?? '')
      this.streamingText = ''
      this.streamingReasoningText = ''
      this.scheduleStreaming()
    } else if (frame.type === 'chunk') {
      if (frame.attemptId !== undefined && this.streamingAttemptId && String(frame.attemptId) !== this.streamingAttemptId) return
      const chunk = frame.chunk
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        this.streamingText += chunk.text
        if (this.streamingText.length > MAX_MESSAGE_TEXT) this.streamingText = this.streamingText.slice(-MAX_MESSAGE_TEXT)
        this.builder.running = true
        this.scheduleStreaming()
      } else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        this.streamingReasoningText += chunk.text
        if (this.streamingReasoningText.length > MAX_MESSAGE_TEXT) this.streamingReasoningText = this.streamingReasoningText.slice(-MAX_MESSAGE_TEXT)
        this.builder.running = true
        this.scheduleStreaming()
      }
    } else if (frame.type === 'end') {
      this.scheduleStreaming()
    }
  }

  scheduleStreaming() {
    if (this.streamTimer || this.disposed) return
    this.streamTimer = setTimeout(() => {
      this.streamTimer = undefined
      if (!this.disposed) this.bridge.notify('session.streaming', {
        sessionId: this.sessionId,
        streaming: this.streamingText === '' && this.streamingReasoningText === ''
          ? null
          : { attemptId: this.streamingAttemptId, text: this.streamingText, reasoning: this.streamingReasoningText },
      })
    }, 55)
    this.streamTimer.unref?.()
  }

  clearStreaming() {
    this.streamingText = ''
    this.streamingReasoningText = ''
    this.streamingAttemptId = ''
    if (this.streamTimer) { clearTimeout(this.streamTimer); this.streamTimer = undefined }
    this.bridge.notify('session.streaming', { sessionId: this.sessionId, streaming: null })
  }

  view() {
    return {
      sessionId: this.sessionId,
      title: this.builder.title || 'DSH 会话',
      revision: this.revision,
      running: this.builder.running,
      streamingText: this.streamingText,
      streamingReasoningText: this.streamingReasoningText,
      messages: this.builder.messageList(),
      queue: this.builder.queueList(),
      todos: this.builder.todoList(),
      stats: relayStatsView(this.stats),
      pending: this.bridge.pendingFor(this.sessionId),
      hasMore: this.hasMore,
      oldestSeq: this.oldestSeq,
    }
  }

  pushView() {
    if (this.disposed) return
    this.bridge.notify('session.view', { sessionId: this.sessionId, view: this.view() })
  }

  async history(beforeSeq, limit = 60) {
    const controller = this.ctx.get('sessionController')
    if (!controller || typeof controller.events !== 'function') throw Object.assign(new Error('DSH 当前无法读取历史'), { code: 'unavailable' })
    const request = { address: { kind: 'session', sessionId: this.sessionId }, maxMessages: Math.max(1, Math.min(200, Number(limit) || 60)) }
    if (Number.isSafeInteger(Number(beforeSeq)) && Number(beforeSeq) >= 0) request.beforeSeq = Number(beforeSeq)
    const page = await controller.events(request, AbortSignal.timeout(30_000))
    const builder = new ViewBuilder()
    builder.title = this.builder.title
    builder.applyRecords(page.records)
    const messages = builder.messageList()
    for (const message of messages) {
      for (const block of message.blocks ?? []) {
        if ((block.type === 'image' || block.type === 'file') && block.attachment?.attachmentId) {
          this.knownAttachments.set(block.attachment.attachmentId, { type: block.type, attachment: block.attachment })
        }
      }
    }
    for (const message of this.builder.messageList()) {
      for (const block of message.blocks ?? []) {
        if ((block.type === 'image' || block.type === 'file') && block.attachment?.attachmentId) {
          this.knownAttachments.set(block.attachment.attachmentId, { type: block.type, attachment: block.attachment })
        }
      }
    }
    return {
      messages,
      hasMore: page.hasMore === true,
      oldestSeq: messages[0]?.seq ?? (Number.isSafeInteger(Number(beforeSeq)) ? Number(beforeSeq) : null),
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.streamTimer) clearTimeout(this.streamTimer)
    this.abort.abort()
    try { this.iterator?.return?.().catch(() => {}) } catch {}
    try { this.projectionIterator?.return?.().catch(() => {}) } catch {}
  }
}

export class RelayBridge {
  constructor(ctx, runtime, options = {}) {
    this.ctx = ctx
    this.runtime = runtime
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.WebSocketImpl = options.WebSocket ?? globalThis.WebSocket
    this.version = pluginVersion()
    this.sessions = new Map()
    this.pending = new Map()
    this.joint = new Map()
    this.linkCache = new Map()
    this.uploads = new Map()
    this.attachmentStreams = new Map()
    this.serverRequests = new Map()
    this.ws = null
    this.stopped = false
    this.reconnectAttempt = 0
    this.reconnectTimer = undefined
    this.identityRetryTimer = undefined
    this.state = 'unpaired'
    this.lastConnectedAt = null
    this.lastError = null
    this.configuredInstanceId = ''
    this.configuredLabel = ''
  }

  async install() {
    await this.loadIdentity()
    if (this.runtime.config.relayEnabled && this.configuredInstanceId) this.connect()
    else if (this.runtime.config.relayEnabled) this.scheduleIdentityRetry()
  }

  dispose() {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.identityRetryTimer) clearTimeout(this.identityRetryTimer)
    this.closeSocket('disposed')
    for (const session of this.sessions.values()) session.dispose()
    this.sessions.clear()
    for (const waiter of this.serverRequests.values()) { clearTimeout(waiter.timer); waiter.reject(Object.assign(new Error('中继已关闭'), { code: 'offline' })) }
    this.serverRequests.clear()
    this.uploads.clear()
    this.clearAttachmentStreams()
    this.joint.clear()
  }

  clearAttachmentStreams() {
    for (const stream of this.attachmentStreams.values()) clearTimeout(stream.timer)
    this.attachmentStreams.clear()
  }

  get credentials() { return this.ctx.get('credentials') }

  async loadIdentity() {
    const config = this.runtime.config
    this.configuredLabel = config.relayLabel || config.relaySlot || ''
    if (!config.relayEnabled || !config.relaySlot) {
      this.state = 'unpaired'
      this.configuredInstanceId = ''
      return
    }
    const refs = keyRefs(config.relaySlot)
    const creds = this.credentials
    if (!creds) {
      // During profile startup the credentials service may be composed a tick
      // after this plugin. Keep retrying instead of permanently failing.
      this.state = 'reconnecting'
      this.lastError = null
      this.scheduleIdentityRetry()
      return
    }
    try {
      const [key, instance] = await Promise.all([creds.resolve(refs.privateKey), creds.resolve(refs.instanceId)])
      if (typeof key?.value === 'string' && key.value !== '' && typeof instance?.value === 'string' && instance.value !== '') {
        this.configuredInstanceId = instance.value
        this.lastError = null
      } else {
        this.state = 'unpaired'
        this.configuredInstanceId = ''
      }
    } catch (error) {
      this.state = 'error'
      this.lastError = `无法读取中继身份：${error instanceof Error ? error.message : String(error)}`
    }
  }

  scheduleIdentityRetry() {
    if (this.stopped || this.identityRetryTimer) return
    this.identityRetryTimer = setTimeout(() => {
      this.identityRetryTimer = undefined
      if (this.stopped || !this.runtime.config.relayEnabled) return
      if (!this.credentials) { this.scheduleIdentityRetry(); return }
      void this.loadIdentity().then(() => {
        if (this.configuredInstanceId && !this.ws) this.connect()
        else if (!this.configuredInstanceId && this.runtime.config.relayEnabled) this.scheduleIdentityRetry()
      }).catch(() => this.scheduleIdentityRetry())
    }, 400)
    this.identityRetryTimer.unref?.()
  }

  async status() {
    return {
      state: this.stopped ? 'disposed' : this.state,
      connected: this.state === 'connected',
      relayUrl: this.runtime.config.relayUrl,
      label: this.runtime.config.relayLabel || '',
      instanceId: this.configuredInstanceId || '',
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
      publicRelayUrl: this.runtime.config.relayUrl,
    }
  }

  emit() {
    // Status is polled by the native DSH UI; nothing else is needed here.
  }

  /** Adopt the name the relay owns for this instance (enrollment label or admin rename). */
  updateServerLabel(label) {
    if (typeof label !== 'string') return false
    const clean = label.trim().slice(0, 120)
    if (!clean || clean === this.runtime.config.relayLabel) return false
    this.runtime.config.relayLabel = clean
    this.configuredLabel = clean
    this.runtime.persistConfig?.()
    return true
  }

  async pair(code, relayUrl) {
    const normalizedCode = String(code ?? '').trim()
    if (!normalizedCode) throw Object.assign(new Error('请输入管理员生成的连接密钥'), { code: 'bad_code' })
    const url = normalizeRelayUrl(relayUrl ?? this.runtime.config.relayUrl)
    const creds = this.credentials
    if (!creds || typeof creds.set !== 'function') throw Object.assign(new Error('DSH 没有可用的凭据存储，无法安全保存实例私钥'), { code: 'no_credentials' })
    const previousSlot = this.runtime.config.relaySlot
    if (this.configuredInstanceId && previousSlot) {
      if (this.state === 'connected') {
        try { await this.requestServer('instance.unpairSelf', {}, 5000) } catch (error) {
          throw Object.assign(new Error(`无法撤销旧的实例身份，尚未生成新配对：${error instanceof Error ? error.message : String(error)}`), { code: 'old_identity_revoke_failed' })
        }
      } else if (this.state !== 'unauthorized' && this.state !== 'revoked') {
        throw Object.assign(new Error('旧实例仍可能有效，请先连接并解除旧配对后再重新配对'), { code: 'old_identity_active' })
      }
      const oldRefs = keyRefs(previousSlot)
      await creds.unset(oldRefs.privateKey).catch(() => {})
      await creds.unset(oldRefs.instanceId).catch(() => {})
      this.closeSocket('repair')
      this.disposeSessions()
    }
    this.lastError = null
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicDer = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    let response
    try {
      response = await this.fetchImpl(`${url}/relay/_api/enroll`, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ code: normalizedCode, publicKey: publicDer, pluginVersion: this.version }),
        signal: AbortSignal.timeout(20_000),
      })
    } catch (error) {
      throw Object.assign(new Error(`无法连接中继：${error instanceof Error ? error.message : String(error)}`), { code: 'network' })
    }
    let payload
    try { payload = await response.json() } catch { payload = {} }
    if (!response.ok || payload.ok !== true || typeof payload.instanceId !== 'string') {
      throw Object.assign(new Error(payload.message ?? `配对失败（HTTP ${response.status}）`), { code: payload.code ?? 'enroll_failed' })
    }
    const slot = slotName()
    const refs = keyRefs(slot)
    const privateDer = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')
    try {
      await creds.set(refs.privateKey, privateDer)
      await creds.set(refs.instanceId, payload.instanceId)
    } catch (error) {
      await creds.unset(refs.privateKey).catch(() => {})
      await creds.unset(refs.instanceId).catch(() => {})
      throw Object.assign(new Error(`无法保存实例私钥：${error instanceof Error ? error.message : String(error)}`), { code: 'credential_write_failed' })
    }
    this.disposeSessions()
    this.closeSocket('repair')
    this.clearIdentityCache()
    const serverLabel = typeof payload.label === 'string' && payload.label.trim() !== ''
      ? payload.label.trim().slice(0, 120)
      : (this.runtime.config.relayLabel || '')
    Object.assign(this.runtime.config, { relayUrl: url, relayEnabled: true, relayLabel: serverLabel, relaySlot: slot })
    this.configuredInstanceId = payload.instanceId
    this.configuredLabel = serverLabel
    this.state = 'connecting'
    this.lastError = null
    this.reconnectAttempt = 0
    this.runtime.persistConfig?.()
    this.connect()
    return this.status()
  }

  async unpair() {
    this.lastError = null
    if (this.state === 'connected') {
      try { await this.requestServer('instance.unpairSelf', {}, 5000) } catch (error) {
        throw Object.assign(new Error(`无法向中继确认解除配对，本机凭据未删除：${error instanceof Error ? error.message : String(error)}`), { code: 'unpair_failed' })
      }
    } else if (this.runtime.config.relayEnabled && this.state !== 'unauthorized' && this.state !== 'revoked' && this.state !== 'unpaired') {
      throw Object.assign(new Error('中继当前离线。请先恢复连接再解除配对，以免服务器端身份和链接仍然有效'), { code: 'offline' })
    }
    const slot = this.runtime.config.relaySlot
    const creds = this.credentials
    if (slot && creds) {
      const refs = keyRefs(slot)
      await creds.unset(refs.privateKey).catch(() => {})
      await creds.unset(refs.instanceId).catch(() => {})
    }
    this.closeSocket('unpaired')
    this.clearIdentityCache()
    Object.assign(this.runtime.config, { relayEnabled: false, relaySlot: '', relayLabel: '' })
    this.configuredInstanceId = ''
    this.configuredLabel = ''
    this.state = 'unpaired'
    this.clearIdentityCache()
    this.runtime.persistConfig?.()
    return this.status()
  }

  reconnect() {
    if (this.state === 'connected' || this.state === 'connecting') return this.status()
    this.reconnectAttempt = 0
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    this.connect()
    return this.status()
  }

  clearIdentityCache() {
    this.linkCache.clear()
    this.disposeSessions()
  }

  disposeSessions() {
    for (const session of this.sessions.values()) session.dispose()
    this.sessions.clear()
    this.pending.clear()
    this.clearAttachmentStreams()
    this.uploads.clear()
  }

  closeSocket(reason = '') {
    const ws = this.ws
    this.ws = null
    if (!ws) return
    try { ws.close(1000, reason.slice(0, 100)) } catch {}
    for (const waiter of this.serverRequests.values()) { clearTimeout(waiter.timer); waiter.reject(Object.assign(new Error('中继连接已断开'), { code: 'offline' })) }
    this.serverRequests.clear()
    this.uploads.clear()
    this.clearAttachmentStreams()
  }

  async connect() {
    if (this.stopped) return
    if (!this.runtime.config.relayEnabled || !this.runtime.config.relaySlot) { this.state = 'unpaired'; return }
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return
    if (!this.WebSocketImpl) { this.state = 'error'; this.lastError = '当前 Node 运行时不支持 WebSocket'; return }
    let ws
    try { ws = new this.WebSocketImpl(wsUrlFor(this.runtime.config.relayUrl)) } catch (error) {
      this.state = 'error'; this.lastError = error instanceof Error ? error.message : String(error); this.scheduleReconnect(); return
    }
    this.ws = ws
    this.state = this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting'
    ws.addEventListener('message', event => { if (this.ws === ws) void this.handleMessage(ws, event.data) })
    ws.addEventListener('close', event => { if (this.ws === ws) this.handleClose(ws, event) })
    ws.addEventListener('error', () => { if (this.ws === ws && !this.lastError) this.lastError = '无法连接中继服务器' })
  }

  scheduleReconnect() {
    if (this.stopped) return
    if (this.reconnectTimer) return
    const delay = RECONNECT_DELAYS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS.length - 1)]
    this.reconnectAttempt += 1
    this.state = 'reconnecting'
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.connect()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  handleClose(ws, event) {
    if (this.ws !== ws) return
    this.ws = null
    for (const waiter of this.serverRequests.values()) { clearTimeout(waiter.timer); waiter.reject(Object.assign(new Error('中继连接已断开'), { code: 'offline' })) }
    this.serverRequests.clear()
    this.uploads.clear()
    this.clearAttachmentStreams()
    const code = event?.code ?? 1006
    if (this.stopped) return
    if (code === 4003 || code === 4005) {
      this.state = 'unauthorized'
      this.lastError = code === 4005 ? '此实例已被中继撤销或解除配对' : '中继拒绝了此实例的身份凭据'
      this.emit()
      return
    }
    this.lastError = this.lastError || '与中继的连接已中断，正在重连'
    this.emit()
    this.scheduleReconnect()
  }

  /**
   * A request timeout means the socket stopped serving relay traffic even
   * though it still looks open. Drop it so "connected" cannot outlive the
   * failure, and let the normal reconnect loop build a fresh socket.
   */
  dropUnresponsiveConnection(ws) {
    if (this.ws !== ws) return
    this.ws = null
    this.state = 'reconnecting'
    this.lastError = '中继请求超时'
    try { ws.close(4000, 'request timeout') } catch {}
    for (const waiter of this.serverRequests.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(Object.assign(new Error('中继连接已断开'), { code: 'offline' }))
    }
    this.serverRequests.clear()
    this.uploads.clear()
    this.clearAttachmentStreams()
    this.scheduleReconnect()
  }

  async handleMessage(ws, raw) {
    let message
    try { message = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')) } catch { return }
    if (message.type === 'challenge') {
      try {
        const slot = this.runtime.config.relaySlot
        const creds = this.credentials
        const [key, instance] = await Promise.all([creds.resolve(keyRefs(slot).privateKey), creds.resolve(keyRefs(slot).instanceId)])
        if (!key?.value || !instance?.value) throw new Error('缺少实例凭据')
        const payload = `dsh-bark-relay:${PROTOCOL}:${message.challenge}`
        const signature = sign(null, Buffer.from(payload), (await import('node:crypto')).createPrivateKey({ key: Buffer.from(key.value, 'base64url'), type: 'pkcs8', format: 'der' })).toString('base64url')
        ws.send(JSON.stringify({ type: 'auth', instanceId: instance.value, signature, pluginVersion: this.version, dshVersion: '' }))
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error)
        ws.close(4003, 'credential failure')
      }
      return
    }
    if (message.type === 'ready') {
      this.updateServerLabel(message.label)
      this.state = 'connected'
      this.lastError = null
      this.lastConnectedAt = Date.now()
      this.reconnectAttempt = 0
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
      this.emit()
      this.runtime.reviewCardHash = ''
      void this.runtime.publishReviewCard?.()
      return
    }
    if (message.type === 'notify') {
      if (message.method === 'link.changed' && paramsValidLinkChange(message.params)) {
        const change = message.params
        if (change.disabled) this.linkCache.delete(change.sessionId)
        else if (typeof change.url === 'string') this.linkCache.set(change.sessionId, change)
      }
      if (message.method === 'instance.updated' && message.params && typeof message.params.label === 'string') {
        this.updateServerLabel(message.params.label)
      }
      return
    }
    if (message.type === 'response') {
      const waiter = this.serverRequests.get(message.id)
      if (!waiter) return
      this.serverRequests.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.ok) waiter.resolve(message.result)
      else waiter.reject(Object.assign(new Error(message.error?.message ?? '中继请求失败'), { code: message.error?.code ?? 'relay_error' }))
      return
    }
    if (message.type === 'request') {
      try {
        const result = await this.handleServerRequest(message.method, message.params ?? {})
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'response', id: message.id, ok: true, result }))
      } catch (error) {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'response', id: message.id, ok: false, error: errorOf(error) }))
      }
    }
  }

  requestServer(method, params, timeoutMs = 15_000) {
    const ws = this.ws
    if (!ws || ws.readyState !== 1 || this.state !== 'connected') return Promise.reject(Object.assign(new Error('中继当前未连接'), { code: 'offline' }))
    const id = requestId()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.serverRequests.delete(id)
        reject(Object.assign(new Error('中继请求超时'), { code: 'timeout' }))
        this.dropUnresponsiveConnection(ws)
      }, timeoutMs)
      timer.unref?.()
      this.serverRequests.set(id, { resolve, reject, timer })
      try { ws.send(JSON.stringify({ type: 'request', id, method, params })) } catch (error) { clearTimeout(timer); this.serverRequests.delete(id); reject(error) }
    })
  }

  notify(method, params) {
    const ws = this.ws
    if (!ws || ws.readyState !== 1 || this.state !== 'connected') return
    try { ws.send(JSON.stringify({ type: 'notify', method, params })) } catch {}
  }

  async ensureLink(sessionId, title) {
    const sid = String(sessionId ?? '')
    if (!sid) throw Object.assign(new Error('缺少会话 ID'), { code: 'bad_request' })
    const session = this.sessions.get(sid)
    const resolvedTitle = title ?? session?.builder.title ?? this.liveTitle(sid)
    const result = await this.requestServer('link.ensure', { sessionId: sid, title: resolvedTitle })
    if (result?.url) this.linkCache.set(sid, result)
    return result
  }

  async resetLink(sessionId) {
    const sid = String(sessionId ?? '')
    if (!sid) throw Object.assign(new Error('缺少会话 ID'), { code: 'bad_request' })
    const result = await this.requestServer('link.rotate', { sessionId: sid, title: this.sessions.get(sid)?.builder.title ?? this.liveTitle(sid) })
    if (result?.url) this.linkCache.set(sid, result)
    return result
  }

  async linkForNotification(sessionId) {
    if (!this.runtime.config.relayEnabled || !this.configuredInstanceId) return undefined
    const cached = this.linkCache.get(sessionId)
    if (this.state === 'connected') {
      try { const link = await this.ensureLink(sessionId); if (link?.url) return link.url } catch {}
    }
    return cached?.url
  }

  testUrl() {
    if (!this.runtime.config.relayEnabled) return undefined
    return `${this.runtime.config.relayUrl}/relay/`
  }

  liveTitle(sessionId) {
    try {
      const agent = this.ctx.get('agents')?.get?.(sessionId)
      const title = this.ctx.get('sessionTitle')?.get?.(agent?.session)?.title
      if (typeof title === 'string' && title) return title
    } catch {}
    const cwd = this.ctx.get('sessions')?.get?.(sessionId)?.header?.cwd
    if (typeof cwd === 'string' && cwd) return basename(cwd)
    return ''
  }

  pendingOf(sessionId) {
    let map = this.pending.get(sessionId)
    if (map === undefined) { map = new Map(); this.pending.set(sessionId, map) }
    return map
  }

  pendingFor(sessionId) {
    const map = this.pending.get(sessionId)
    if (!map) return []
    return Array.from(map.values()).map(entry => ({ ...entry.public, ...(entry.public.kind === 'question' ? { questions: entry.public.questions.map(item => ({ ...item })) } : {}) }))
  }

  emitPending(sessionId) {
    const session = this.sessions.get(sessionId)
    if (session && session.started && !session.disposed) session.pushView()
  }

  beginApproval(sessionId, request, review) {
    const callId = request.callId === undefined ? '' : String(request.callId)
    const id = `approval:${randomUUID()}`
    const display = request.displayReason && typeof request.displayReason === 'object'
      ? (request.displayReason.zh ?? request.displayReason.en ?? '') : ''
    const reason = String(display || request.reason || '')
    const deferred = Promise.withResolvers()
    const entry = {
      kind: 'approval', id, sessionId, request, resolve: deferred.resolve,
      public: {
        id, kind: 'approval', toolName: String(request.toolName ?? 'tool'), reason,
        ...(callId ? { callId } : {}),
        ...(review !== undefined ? { review } : {}),
        createdAt: Date.now(),
      },
    }
    this.attachPendingAbort(sessionId, entry)
    this.pendingOf(sessionId).set(id, entry)
    this.emitPending(sessionId)
    return { id, promise: deferred.promise }
  }

  /** Attach or clear the current review snapshot on an exposed approval. */
  updateApprovalReview(sessionId, callId, review) {
    const map = this.pending.get(sessionId)
    if (!map) return
    const target = String(callId ?? '')
    if (target === '') return
    let changed = false
    for (const entry of map.values()) {
      if (entry.kind !== 'approval' || String(entry.public.callId ?? '') !== target) continue
      if (review === undefined) delete entry.public.review
      else entry.public.review = review
      changed = true
    }
    if (changed) this.emitPending(sessionId)
  }

  beginQuestion(sessionId, request) {
    const questions = cleanPublicQuestions(Array.isArray(request.questions) ? request.questions : [])
    const callId = request.wait?.callId === undefined ? '' : String(request.wait.callId)
    const id = `question:${randomUUID()}`
    const deferred = Promise.withResolvers()
    const entry = {
      kind: 'question', id, sessionId, request, resolve: deferred.resolve,
      public: { id, kind: 'question', questions, ...(callId ? { callId } : {}), createdAt: Date.now() },
    }
    this.attachPendingAbort(sessionId, entry)
    this.pendingOf(sessionId).set(id, entry)
    this.emitPending(sessionId)
    return { id, promise: deferred.promise }
  }

  withdrawPending(sessionId, pendingId) {
    const map = this.pending.get(sessionId)
    if (!map || !pendingId) return
    const entry = map.get(pendingId)
    if (entry && map.delete(pendingId)) {
      this.detachPendingAbort(entry)
      if (map.size === 0) this.pending.delete(sessionId)
      this.emitPending(sessionId)
    }
  }

  attachPendingAbort(sessionId, entry) {
    const signal = entry.request?.signal
    if (!signal || typeof signal.addEventListener !== 'function') return
    entry.abortHandler = () => { this.withdrawPending(sessionId, entry.id) }
    if (signal.aborted) queueMicrotask(entry.abortHandler)
    else signal.addEventListener('abort', entry.abortHandler, { once: true })
  }

  detachPendingAbort(entry) {
    if (entry?.abortHandler && entry.request?.signal?.removeEventListener) {
      try { entry.request.signal.removeEventListener('abort', entry.abortHandler) } catch {}
    }
    if (entry) entry.abortHandler = undefined
  }

  hasPending(sessionId) {
    return (this.pending.get(sessionId)?.size ?? 0) > 0
  }

  submitAnswer(sessionId, pendingId, payload) {
    const map = this.pending.get(sessionId)
    const entry = map?.get(pendingId)
    if (!entry) throw Object.assign(new Error('这个请求已经处理、过期或不存在'), { code: 'stale' })
    if (entry.kind === 'approval') {
      const outcome = payload?.outcome ?? payload?.value
      if (outcome !== 'allowed-once' && outcome !== 'rejected') throw Object.assign(new Error('审批结果无效'), { code: 'bad_answer' })
      map.delete(pendingId)
      this.detachPendingAbort(entry)
      if (map.size === 0) this.pending.delete(sessionId)
      this.emitPending(sessionId)
      entry.resolve(outcome)
      return { ok: true, outcome }
    }
    const normalized = validateAnswers(entry.public.questions, payload?.answers)
    const originalQuestions = Array.isArray(entry.request.questions) ? entry.request.questions : []
    if (normalized.answers.length !== originalQuestions.length) throw Object.assign(new Error('问题数量不一致'), { code: 'bad_answer' })
    map.delete(pendingId)
    this.detachPendingAbort(entry)
    if (map.size === 0) this.pending.delete(sessionId)
    this.emitPending(sessionId)
    entry.resolve(normalized)
    return { ok: true, answer: normalized }
  }

  async ensureActiveSession(sessionId) {
    let session = this.sessions.get(sessionId)
    if (session && !session.disposed) return session
    session = new RelaySession(this, sessionId)
    this.sessions.set(sessionId, session)
    try { await session.start() } catch (error) { this.sessions.delete(sessionId); session.dispose(); throw error }
    return session
  }

  async handleServerRequest(method, params) {
    const sessionId = String(params.sessionId ?? '')
    switch (method) {
      case 'catalog.list':
        return await this.catalog()
      case 'session.create':
        return await this.createSession(params)
      case 'session.attach': {
        if (!sessionId) throw Object.assign(new Error('缺少会话 ID'), { code: 'bad_request' })
        const session = await this.ensureActiveSession(sessionId)
        return { view: session.view() }
      }
      case 'session.history': {
        const session = await this.ensureActiveSession(sessionId)
        return await session.history(params.beforeSeq, params.limit)
      }
      case 'session.answer':
        return this.submitAnswer(sessionId, String(params.pendingId ?? ''), params.payload ?? {})
      case 'session.review.note': {
        if (!sessionId) throw Object.assign(new Error('缺少会话 ID'), { code: 'bad_request' })
        const callId = String(params.callId ?? '')
        if (callId === '') throw Object.assign(new Error('缺少工具调用 ID'), { code: 'bad_request' })
        return await this.runtime.submitReviewFeedback(sessionId, callId, {
          note: typeof params.note === 'string' ? params.note : '',
          forward: params.forward === true,
          ...(typeof params.locale === 'string' ? { locale: params.locale } : {}),
        })
      }
      case 'session.review.delivery': {
        if (!sessionId) throw Object.assign(new Error('缺少会话 ID'), { code: 'bad_request' })
        const callId = String(params.callId ?? '')
        if (callId === '') throw Object.assign(new Error('缺少工具调用 ID'), { code: 'bad_request' })
        const state = this.runtime.reviewDelivery(sessionId, callId)
        if (state === undefined) throw Object.assign(new Error('没有这条审批的转交记录'), { code: 'not_found' })
        return { state }
      }
      case 'session.review.annotations': {
        if (!sessionId) throw Object.assign(new Error('缺少会话 ID'), { code: 'bad_request' })
        const callId = String(params.callId ?? '')
        if (callId === '') throw Object.assign(new Error('缺少工具调用 ID'), { code: 'bad_request' })
        return {
          view: await this.runtime.reviewAnnotations(sessionId, callId, typeof params.locale === 'string' ? params.locale : undefined),
        }
      }
      case 'session.queue.steer':
        return await this.steerQueued(sessionId, String(params.itemId ?? ''))
      case 'session.message':
        return await this.sendMessage(sessionId, params)
      case 'upload.begin': {
        const uploadId = String(params.uploadId ?? '')
        if (!/^[a-f0-9-]{36}$/.test(uploadId)) throw Object.assign(new Error('上传编号无效'), { code: 'bad_request' })
        if (this.uploads.has(uploadId)) throw Object.assign(new Error('上传编号已存在'), { code: 'invalid_state' })
        const size = Number(params.size)
        if (!Number.isSafeInteger(size) || size < 0 || size > 128 * 1024 * 1024) throw Object.assign(new Error('附件大小超出范围'), { code: 'invalid_size' })
        const active = [...this.uploads.values()].filter(item => !item.consumed)
        if (active.length >= 30 || active.reduce((sum, item) => sum + item.size, 0) + size > 256 * 1024 * 1024) {
          throw Object.assign(new Error('待处理附件过多或总量过大'), { code: 'too_large' })
        }
        this.uploads.set(uploadId, {
          sessionId, kind: params.kind === 'image' ? 'image' : 'file', name: String(params.name ?? 'attachment').slice(0, 180),
          mediaType: String(params.mediaType ?? 'application/octet-stream'), size, chunks: [], bytes: 0, createdAt: Date.now(),
          consumed: false, finishing: false,
        })
        return { ok: true }
      }
      case 'upload.chunk': {
        const upload = this.uploads.get(String(params.uploadId ?? ''))
        if (!upload || upload.sessionId !== sessionId) throw Object.assign(new Error('上传不存在'), { code: 'not_found' })
        if (upload.finishing || upload.consumed) throw Object.assign(new Error('上传已结束或正在完成'), { code: 'invalid_state' })
        const chunk = Buffer.from(String(params.data ?? ''), 'base64')
        if (upload.bytes + chunk.length > upload.size) throw Object.assign(new Error('上传超出声明大小'), { code: 'too_large' })
        upload.chunks.push(chunk)
        upload.bytes += chunk.length
        return { received: upload.bytes }
      }
      case 'upload.finish': {
        const uploadId = String(params.uploadId ?? '')
        const upload = this.uploads.get(uploadId)
        if (!upload || upload.sessionId !== sessionId) throw Object.assign(new Error('上传不存在'), { code: 'not_found' })
        if (upload.finishing || upload.consumed) throw Object.assign(new Error('上传已结束或正在完成'), { code: 'invalid_state' })
        if (upload.bytes !== upload.size) throw Object.assign(new Error('上传尚未完成'), { code: 'incomplete' })
        const fileUploads = this.ctx.get('fileUploads')
        if (!fileUploads) throw Object.assign(new Error('DSH 附件服务不可用'), { code: 'unavailable' })
        upload.finishing = true
        const data = (async function* () { for (const chunk of upload.chunks) yield new Uint8Array(chunk) })()
        try {
          let stored
          if (upload.kind === 'image') {
            stored = await fileUploads.uploadImageStream({ sessionId, data, mediaType: upload.mediaType, name: upload.name, signal: AbortSignal.timeout(120_000) })
            upload.receiptId = stored.receiptId
            upload.chunks = []
            upload.finishing = false
            return { receiptId: stored.receiptId, attachment: stored.image, kind: 'image', name: upload.name, mediaType: upload.mediaType }
          }
          stored = await fileUploads.uploadStream({ sessionId, data, name: upload.name, signal: AbortSignal.timeout(120_000) })
          upload.receiptId = stored.receiptId
          upload.chunks = []
          upload.finishing = false
          return { receiptId: stored.receiptId, attachment: stored.file, kind: 'file', name: stored.file.name ?? upload.name, mediaType: upload.mediaType }
        } catch (error) {
          upload.finishing = false
          throw error
        }
      }
      case 'upload.cancel': {
        const upload = this.uploads.get(String(params.uploadId ?? ''))
        if (upload?.finishing) throw Object.assign(new Error('上传正在完成，无法取消'), { code: 'invalid_state' })
        this.uploads.delete(String(params.uploadId ?? ''))
        return { ok: true }
      }
      case 'attachment.open':
        return await this.openAttachment(sessionId, String(params.attachmentId ?? ''), params.kind === 'image' ? 'image' : 'file')
      case 'attachment.read':
        return this.readAttachmentChunk(String(params.streamId ?? ''), Number(params.offset ?? 0))
      case 'attachment.close': {
        const stream = this.attachmentStreams.get(String(params.streamId ?? ''))
        if (stream) clearTimeout(stream.timer)
        this.attachmentStreams.delete(String(params.streamId ?? ''))
        return { ok: true }
      }
      default:
        throw Object.assign(new Error(`未知方法：${method}`), { code: 'unknown_method' })
    }
  }

  catalogSession(sessionId, summary) {
    const sid = String(sessionId)
    const projected = summary?.projections?.values?.title
    const title = typeof projected === 'string' && projected.trim() !== ''
      ? projected
      : this.liveTitle(sid)
    return {
      sessionId: sid,
      title: typeof title === 'string' ? title.slice(0, 300) : '',
      updatedAt: Number.isFinite(Number(summary?.updatedAt)) ? Number(summary.updatedAt) : 0,
      running: summary?.running === true,
      blank: summary?.blank === true,
      agentAvailable: summary?.agentAvailable === true,
    }
  }

  async catalog() {
    const controller = this.ctx.get('sessionController')
    const registry = this.ctx.get('workspaceRegistry')
    if (!controller || typeof controller.list !== 'function') {
      throw Object.assign(new Error('DSH 当前不支持读取会话列表'), { code: 'unavailable' })
    }
    if (!registry || typeof registry.list !== 'function') {
      throw Object.assign(new Error('DSH 当前不支持读取工作区'), { code: 'unavailable' })
    }
    const listing = await controller.list({}, AbortSignal.timeout(20_000))
    const summaries = new Map((Array.isArray(listing?.items) ? listing.items : []).map(item => [String(item.sessionId), item]))
    const archived = new Set(Array.from(registry.archivedSessionIds ?? [], String))
    const seen = new Set()
    const workspaces = []
    for (const workspace of registry.list()) {
      const sessions = []
      for (const rawId of Array.from(workspace.sessionIds ?? [])) {
        const sid = String(rawId)
        if (seen.has(sid) || archived.has(sid)) continue
        const summary = summaries.get(sid)
        if (summary?.origin === 'subagent' || summary?.origin === 'side') continue
        seen.add(sid)
        sessions.push(this.catalogSession(sid, summary))
      }
      sessions.sort((left, right) => right.updatedAt - left.updatedAt)
      workspaces.push({
        id: String(workspace.id),
        title: String(workspace.title ?? ''),
        path: String(workspace.path ?? ''),
        sessions,
      })
    }
    const otherSessions = []
    for (const summary of summaries.values()) {
      const sid = String(summary.sessionId)
      if (seen.has(sid) || archived.has(sid)) continue
      if (summary.origin === 'subagent' || summary.origin === 'side') continue
      seen.add(sid)
      otherSessions.push(this.catalogSession(sid, summary))
    }
    otherSessions.sort((left, right) => right.updatedAt - left.updatedAt)
    return {
      workspaces,
      otherSessions: otherSessions.slice(0, 200),
      createOptions: await this.createOptions(),
    }
  }

  async createOptions() {
    const result = {}
    const permissions = this.ctx.get('permissionPresets')
    if (permissions && typeof permissions.catalog === 'function') {
      try {
        result.permission = normalizePermissionCatalog(permissions.catalog())
      } catch (error) {
        this.ctx.logger.warn(`bark: could not read permission presets: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const models = this.ctx.get('modelController')
    if (models && typeof models.catalog === 'function') {
      try {
        result.models = normalizeModelCatalog(await models.catalog())
      } catch (error) {
        this.ctx.logger.warn(`bark: could not read model catalog: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return result
  }

  async createSession(params) {
    const workspaceId = String(params.workspaceId ?? '')
    if (!workspaceId) throw Object.assign(new Error('缺少工作区 ID'), { code: 'bad_request' })
    const controller = this.ctx.get('sessionController')
    if (!controller || typeof controller.create !== 'function') {
      throw Object.assign(new Error('DSH 当前不支持创建会话'), { code: 'unavailable' })
    }
    const registry = this.ctx.get('workspaceRegistry')
    if (registry && typeof registry.get === 'function' && !registry.get(workspaceId)) {
      throw Object.assign(new Error('工作区不存在'), { code: 'not_found' })
    }
    const permissionPreset = trimmedText(params.permissionPreset, 80)
    let permissions
    if (permissionPreset) {
      permissions = this.ctx.get('permissionPresets')
      if (!permissions || typeof permissions.catalog !== 'function' || typeof permissions.setPreset !== 'function') {
        throw Object.assign(new Error('DSH 当前不支持选择审查模式'), { code: 'unavailable' })
      }
      const available = normalizePermissionCatalog(permissions.catalog())
      if (!available.options.some(option => option.value === permissionPreset)) {
        throw Object.assign(new Error(`审查模式不可用：${permissionPreset}`), { code: 'bad_request' })
      }
    }
    const model = requestedModelSelection(params.model)
    if (model) {
      if (typeof controller.selectModel !== 'function') {
        throw Object.assign(new Error('DSH 当前不支持选择模型'), { code: 'unavailable' })
      }
      const llm = this.ctx.get('llm')
      if (llm && typeof llm.resolveCallConfig === 'function') {
        try {
          await llm.resolveCallConfig(model)
        } catch (error) {
          throw Object.assign(new Error(`模型不可用：${error instanceof Error ? error.message : String(error)}`), { code: 'bad_request' })
        }
      }
    }
    const created = await controller.create({ workspaceId })
    const sessionId = String(created?.sessionId ?? '')
    if (!sessionId) throw Object.assign(new Error('DSH 没有返回新会话的 ID'), { code: 'bad_response' })
    if (permissionPreset) {
      try {
        await permissions.setPreset({ sessionId, preset: permissionPreset })
      } catch (error) {
        throw Object.assign(new Error(`会话已创建，但审查模式设置失败：${error instanceof Error ? error.message : String(error)}`), { code: 'apply_failed' })
      }
    }
    if (model) {
      try {
        await controller.selectModel({ sessionId, ...model })
      } catch (error) {
        throw Object.assign(new Error(`会话已创建，但模型设置失败：${error instanceof Error ? error.message : String(error)}`), { code: 'apply_failed' })
      }
    }
    return {
      sessionId,
      title: this.liveTitle(sessionId),
      ...(typeof created?.agentPreset === 'string' && created.agentPreset !== '' ? { agentPreset: created.agentPreset } : {}),
      ...(permissionPreset ? { permissionPreset } : {}),
      ...(model ? { model } : {}),
    }
  }

  async sendMessage(sessionId, params) {
    if (!sessionId) throw Object.assign(new Error('缺少会话 ID'), { code: 'bad_request' })
    if (this.hasPending(sessionId)) throw Object.assign(new Error('请先处理当前的待确认操作或问题'), { code: 'pending' })
    const text = typeof params.text === 'string' ? params.text : ''
    if (text.length > MAX_MESSAGE_TEXT) throw Object.assign(new Error('消息过长'), { code: 'too_long' })
    const mode = params.mode === undefined || params.mode === null ? 'queue' : params.mode
    if (mode !== 'queue' && mode !== 'steer') throw Object.assign(new Error('发送方式无效'), { code: 'bad_mode' })
    const attachments = Array.isArray(params.attachments) ? params.attachments : []
    const content = []
    if (text.trim() !== '') content.push({ type: 'text', text })
    const usedUploads = []
    for (const attachment of attachments) {
      // The relay sends receiptId (not uploadId); find the matching staged record.
      const entry = [...this.uploads.values()].find(item => item.receiptId === attachment.receiptId && !item.consumed)
      if (!entry || entry.consumed) throw Object.assign(new Error('附件尚未准备完成或已被使用'), { code: 'invalid_attachment' })
      content.push({ type: 'file', receiptId: entry.receiptId })
      usedUploads.push(entry)
    }
    if (content.length === 0) throw Object.assign(new Error('消息不能为空'), { code: 'empty' })
    const controller = this.ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') throw Object.assign(new Error('DSH 会话控制器不可用'), { code: 'unavailable' })
    await controller.prompt({
      requestId: String(params.requestId ?? requestId()), sessionId, mode, content,
    }, AbortSignal.timeout(60_000))
    for (const [id, entry] of this.uploads.entries()) {
      if (usedUploads.includes(entry)) this.uploads.delete(id)
    }
    return { accepted: true }
  }

  /** Promote one still-pending queued message into the running turn. */
  async steerQueued(sessionId, itemId) {
    if (!sessionId) throw Object.assign(new Error('缺少会话 ID'), { code: 'bad_request' })
    if (!itemId) throw Object.assign(new Error('缺少排队消息 ID'), { code: 'bad_request' })
    const controller = this.ctx.get('sessionController')
    if (!controller || typeof controller.updateQueue !== 'function') {
      throw Object.assign(new Error('DSH 会话控制器不支持队列操作'), { code: 'unavailable' })
    }
    await controller.updateQueue({ sessionId, itemId, action: { kind: 'steer' } })
    return { ok: true }
  }

  async openAttachment(sessionId, attachmentId, kind) {
    const session = await this.ensureActiveSession(sessionId)
    let ref
    for (const message of session.builder.messageList()) {
      for (const block of message.blocks ?? []) {
        if ((block.type === 'image' || block.type === 'file') && block.attachment?.attachmentId === attachmentId) {
          ref = block.attachment
          kind = block.type
          break
        }
      }
      if (ref) break
    }
    if (!ref) {
      for (const item of session.builder.queueList()) {
        for (const block of item.blocks ?? []) {
          if ((block.type === 'image' || block.type === 'file') && block.attachment?.attachmentId === attachmentId) {
            ref = block.attachment
            break
          }
        }
        if (ref) break
      }
    }
    if (!ref) {
      const known = session.knownAttachments.get(attachmentId)
      if (known) {
        ref = known.attachment
        kind = known.type
      }
    }
    if (!ref) throw Object.assign(new Error('会话中没有这个附件'), { code: 'not_found' })
    const attachments = this.ctx.get('attachments')
    if (!attachments) throw Object.assign(new Error('DSH 附件服务不可用'), { code: 'unavailable' })
    let data
    let mediaType = 'application/octet-stream'
    let name = ref.name ?? 'attachment'
    const MAX_ATTACHMENT_BYTES = 128 * 1024 * 1024
    if (kind === 'image') {
      const stored = await attachments.readImage(ref, AbortSignal.timeout(60_000))
      data = Buffer.from(stored.data)
      mediaType = stored.ref.mediaType
      name = stored.ref.name ?? ref.name ?? 'image'
    } else {
      const chunks = []
      let bytes = 0
      for await (const chunk of attachments.readFileStream(ref, AbortSignal.timeout(120_000))) {
        const buffer = Buffer.from(chunk)
        bytes += buffer.length
        if (bytes > MAX_ATTACHMENT_BYTES) throw Object.assign(new Error('附件过大，无法在中继页面下载'), { code: 'too_large' })
        chunks.push(buffer)
      }
      data = Buffer.concat(chunks)
    }
    if (data.length > MAX_ATTACHMENT_BYTES) throw Object.assign(new Error('附件过大，无法在中继页面下载'), { code: 'too_large' })
    const streamId = randomUUID()
    const timer = setTimeout(() => this.attachmentStreams.delete(streamId), 120_000)
    timer.unref?.()
    this.attachmentStreams.set(streamId, { data, kind, mediaType, name, timer })
    return { streamId, totalBytes: data.length, kind, mediaType, name, chunkSize: 256 * 1024 }
  }

  readAttachmentChunk(streamId, offset) {
    const stream = this.attachmentStreams.get(streamId)
    if (!stream) throw Object.assign(new Error('附件流已过期，请重新下载'), { code: 'not_found' })
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > stream.data.length) {
      throw Object.assign(new Error('附件读取偏移无效'), { code: 'bad_request' })
    }
    const end = Math.min(stream.data.length, offset + 256 * 1024)
    const chunk = stream.data.subarray(offset, end)
    return {
      dataBase64: chunk.toString('base64'), nextOffset: end, done: end >= stream.data.length,
      totalBytes: stream.data.length, kind: stream.kind, mediaType: stream.mediaType, name: stream.name,
    }
  }
}
