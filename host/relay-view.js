/**
 * Normalize DSH Session wire events into the small, DSH-independent view the
 * relay page renders. This keeps the visible conversation, source-attributed
 * context disclosures, reasoning blocks, tool activity, pending inbox and TODO
 * projection; system prompts and internal metadata stay inside DSH.
 */

const MAX_TOOL_ARGUMENTS = 12_000
const MAX_TOOL_RESULT = 24_000
const MAX_MESSAGE_TEXT = 40_000
const MAX_CONTEXT_LABEL = 240
const MAX_TODO_ITEMS = 200
const MAX_TODO_TEXT = 500
const KNOWN_CONTEXT_FORMS = new Set(['instructions', 'catalog', 'snapshot', 'notice', 'relay', 'recall'])

function clip(value, limit) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…（已截断）`
}

/** Read a short scalar without trusting the logged source shape. */
function shortText(value, limit = MAX_CONTEXT_LABEL) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * Mirror DSH's display treatment for reasoning: provider-issued signature
 * wrappers stay hidden while the human-readable text is kept.
 */
export function displayReasoningText(value) {
  const text = typeof value === 'string' ? value : ''
  if (text[0] !== '<') return text
  if ('<signature>'.startsWith(text)) return ''
  if (!text.startsWith('<signature>')) return text
  const end = text.indexOf('</signature>', '<signature>'.length)
  if (end === -1) return ''
  let start = end + '</signature>'.length
  while (start < text.length) {
    if (text[start] === '\n') start += 1
    else if (text[start] === '\r' && text[start + 1] === '\n') start += 2
    else break
  }
  return text.slice(start)
}

/**
 * Project the durable context producer into the same small vocabulary the
 * native Chat uses. Only a whitelisted label is sent to the relay; the raw
 * source metadata and the model-facing text stay out of the compact summary.
 */
function contextInfo(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { kind: 'unknown', form: null, role: 'inject', label: '', summary: null }
  }
  const kind = shortText(source.kind, 80) || 'unknown'
  const form = typeof source.form === 'string' && KNOWN_CONTEXT_FORMS.has(source.form) ? source.form : null
  let role = 'inject'
  let label = kind
  if (kind === 'agent-instructions') {
    const names = []
    for (const change of Array.isArray(source.changes) ? source.changes : []) {
      const path = shortText(change?.path)
      if (path && !names.includes(path)) names.push(path)
    }
    label = names.length > 0 ? names.join(', ') : kind
  } else if (kind === 'skill-invocation') {
    label = shortText(source.name) || kind
  } else if (kind === 'session-reference') {
    role = 'recall'
    const names = []
    for (const reference of Array.isArray(source.references) ? source.references : []) {
      const name = shortText(reference?.label)
      if (name && !names.includes(name)) names.push(name)
    }
    label = names.length > 0 ? names.join(', ') : kind
  }
  const summary = form === 'notice' ? shortText(source.summary) || null : null
  return { kind, form, role, label: shortText(label), summary }
}

function normalizeTodos(value) {
  if (!Array.isArray(value)) return []
  const todos = []
  for (const item of value) {
    if (todos.length >= MAX_TODO_ITEMS) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const content = shortText(item.content, MAX_TODO_TEXT)
    if (!content) continue
    const status = item.status === 'completed' || item.status === 'in_progress' ? item.status : 'pending'
    todos.push({ content, status })
  }
  return todos
}

function normalizeInbox(value) {
  const queues = { 'next-turn': [], 'next-step': [] }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return queues
  for (const target of ['next-turn', 'next-step']) {
    const list = value[target]
    if (Array.isArray(list)) queues[target] = list.filter(item => item && typeof item === 'object' && !Array.isArray(item))
  }
  return queues
}

function spliceInbox(queues, data) {
  const target = data?.target
  if (target !== 'next-turn' && target !== 'next-step') return false
  const current = queues[target]
  const start = Number(data.start)
  const removed = data.removedCount === undefined ? 0 : Number(data.removedCount)
  const inserted = Array.isArray(data.inserted)
    ? data.inserted.filter(item => item && typeof item === 'object' && !Array.isArray(item))
    : []
  if (!Number.isSafeInteger(start) || start < 0 || start > current.length
    || !Number.isSafeInteger(removed) || removed < 0 || start + removed > current.length) return false
  const next = current.slice()
  next.splice(start, removed, ...inserted)
  queues[target] = next
  return true
}

export function normalizeBlocks(content) {
  if (!Array.isArray(content)) {
    if (typeof content === 'string' && content !== '') return [{ type: 'text', text: clip(content, MAX_MESSAGE_TEXT) }]
    return []
  }
  const blocks = []
  let text = ''
  const flushText = () => {
    if (text === '') return
    blocks.push({ type: 'text', text: clip(text, MAX_MESSAGE_TEXT) })
    text = ''
  }
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      text += block.text
      continue
    }
    if (block.type === 'reasoning' && typeof block.text === 'string') {
      flushText()
      const visible = displayReasoningText(block.text)
      if (visible.trim() !== '') blocks.push({ type: 'reasoning', text: clip(visible, MAX_MESSAGE_TEXT) })
      continue
    }
    if (block.type === 'image' && block.attachment && typeof block.attachment === 'object') {
      flushText()
      blocks.push({ type: 'image', attachment: normalizeAttachment(block.attachment, 'image') })
      continue
    }
    if (block.type === 'file' && block.attachment && typeof block.attachment === 'object') {
      flushText()
      blocks.push({ type: 'file', attachment: normalizeAttachment(block.attachment, 'file') })
    }
  }
  flushText()
  return blocks
}

function normalizeAttachment(attachment, type) {
  const out = {
    type,
    attachmentId: String(attachment.attachmentId ?? ''),
    name: typeof attachment.name === 'string' && attachment.name ? attachment.name : (type === 'image' ? 'image' : 'attachment'),
    bytes: Number.isFinite(attachment.bytes) ? attachment.bytes : undefined,
  }
  if (type === 'image') {
    out.mediaType = typeof attachment.mediaType === 'string' ? attachment.mediaType : 'image/png'
    if (Number.isFinite(attachment.width)) out.width = attachment.width
    if (Number.isFinite(attachment.height)) out.height = attachment.height
  }
  return out
}

export function textOfContent(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
}

function messageHasVisibleContent(blocks) {
  return blocks.some(block => block.type !== 'text' || block.text.trim() !== '')
}

export class ViewBuilder {
  constructor() {
    this.messages = []
    this.tools = new Map()
    this.toolCallSeq = new Map()
    this.seen = new Set()
    this.title = ''
    this.running = false
    this.queues = { 'next-turn': [], 'next-step': [] }
    this.todos = []
  }

  /** Replace queue/todo state with the authoritative projections of an opening snapshot. */
  applyProjections(projections) {
    const values = projections?.values
    if (!values || typeof values !== 'object' || Array.isArray(values)) return
    if (Object.hasOwn(values, 'inbox')) this.queues = normalizeInbox(values.inbox)
    if (Object.hasOwn(values, 'todos')) this.todos = normalizeTodos(values.todos)
  }

  /** Apply one durable session event. Returns true when the visible view changed. */
  applyEvent(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || typeof event.seq !== 'number') return false
    if (this.seen.has(event.seq)) return false
    this.seen.add(event.seq)
    const data = event.data ?? {}
    const base = { seq: event.seq, time: typeof event.time === 'number' ? event.time : undefined }
    switch (event.type) {
      case 'user/message': {
        const blocks = normalizeBlocks(data.content)
        if (!messageHasVisibleContent(blocks)) break
        const source = data.source && typeof data.source === 'object' && !Array.isArray(data.source) ? data.source : null
        if (source?.kind === 'user') {
          this.messages.push({ id: `m${event.seq}`, ...base, role: 'user', blocks })
        } else {
          // DSH logs every injected context as a user-role message with a
          // non-user source. Keep that distinction instead of showing a wall
          // of system-reminder text as if the human had written it.
          this.messages.push({ id: `m${event.seq}`, ...base, role: 'context', context: contextInfo(source), blocks })
        }
        return true
      }
      case 'assistant/message': {
        const blocks = normalizeBlocks(data.message?.content)
        if (messageHasVisibleContent(blocks)) {
          this.messages.push({ id: `m${event.seq}`, ...base, role: 'assistant', blocks })
        }
        return true
      }
      case 'tool/call': {
        const callId = String(data.callId ?? '')
        const message = {
          id: `t${event.seq}`, ...base, role: 'tool', callId,
          name: String(data.name ?? 'tool'), arguments: clip(data.arguments ?? '', MAX_TOOL_ARGUMENTS),
          result: null, pending: true,
        }
        this.messages.push(message)
        if (callId !== '') {
          this.tools.set(callId, message)
          this.toolCallSeq.set(callId, event.seq)
        }
        return true
      }
      case 'tool/result': {
        const callId = String(data.callId ?? data.message?.toolCallId ?? '')
        let message = this.tools.get(callId)
        if (message === undefined) {
          message = {
            id: `t${event.seq}`, ...base, role: 'tool', callId, name: 'tool',
            arguments: '', result: null, pending: true,
          }
          this.messages.push(message)
          this.tools.set(callId, message)
        }
        message.result = clip(textOfContent(data.message?.content), MAX_TOOL_RESULT)
        message.isError = data.message?.isError === true || data.error !== undefined
        message.pending = false
        message.finishedAt = typeof event.time === 'number' ? event.time : undefined
        return true
      }
      case 'turn/start':
        {
          let changed = false
          if (!this.running) {
            this.running = true
            changed = true
          }
          if (this.todos.length > 0) {
            this.todos = []
            changed = true
          }
          if (changed) return true
          break
        }
      case 'turn/end': {
        this.running = false
        const reason = data.reason ?? {}
        if (reason.kind === 'error') {
          const message = reason.error?.message ?? '本轮运行出错'
          this.messages.push({ id: `s${event.seq}`, ...base, role: 'system', kind: 'error', blocks: [{ type: 'text', text: message }] })
        } else if (reason.kind === 'aborted') {
          this.messages.push({ id: `s${event.seq}`, ...base, role: 'system', kind: 'notice', blocks: [{ type: 'text', text: '本轮已中止' }] })
        }
        return true
      }
      case 'agent/inbox/spliced':
        return spliceInbox(this.queues, data)
      case 'todo/write':
        this.todos = normalizeTodos(data.todos)
        return true
      case 'session/title':
        if (typeof data.title === 'string' && data.title !== '') {
          this.title = data.title
          return true
        }
        break
      default:
        break
    }
    return false
  }

  applyRecords(records) {
    let changed = false
    if (!Array.isArray(records)) return false
    for (const entry of records) {
      const event = entry?.type === 'event' && entry.event ? entry.event : entry?.event ?? entry
      if (this.applyEvent(event)) changed = true
    }
    return changed
  }

  messageList() {
    return this.messages.slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  }

  /** Pending next-turn inputs and human steering messages, ready for the dock. */
  queueList() {
    const out = []
    for (const [target, placement] of [['next-turn', 'queued'], ['next-step', 'steering']]) {
      for (const message of this.queues[target]) {
        if (placement === 'steering' && message.source?.kind !== 'user') continue
        const blocks = normalizeBlocks(message.content)
        if (!messageHasVisibleContent(blocks)) continue
        out.push({ id: String(message.id ?? ''), placement, blocks })
      }
    }
    return out
  }

  todoList() {
    return this.todos.map(item => ({ ...item }))
  }
}

/** Decode a title from the projection snapshot when available. */
export function titleFromProjections(projections) {
  const value = projections?.values?.title
  return typeof value === 'string' ? value : ''
}

/** Collect any in-progress assistant text and reasoning from a follow snapshot baseline. */
export function streamingFromBaseline(baseline) {
  const attempt = baseline?.activeAttempt
  if (!attempt || !Array.isArray(attempt.stream)) return null
  let text = ''
  let reasoning = ''
  for (const entry of attempt.stream) {
    const chunk = entry?.chunk
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') reasoning += chunk.text
  }
  return { attemptId: String(attempt.attemptId ?? ''), text, reasoning }
}
