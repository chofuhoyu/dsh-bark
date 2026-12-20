/**
 * Normalize DSH Session wire events into the small, DSH-independent view the
 * relay page renders. This intentionally keeps the visible conversation plus
 * tool activity; system prompts, reasoning blocks and internal metadata stay
 * inside DSH.
 */

const MAX_TOOL_ARGUMENTS = 12_000
const MAX_TOOL_RESULT = 24_000
const MAX_MESSAGE_TEXT = 40_000

function clip(value, limit) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…（已截断）`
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
        this.messages.push({ id: `m${event.seq}`, ...base, role: 'user', blocks })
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
        if (!this.running) {
          this.running = true
          return true
        }
        break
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
}

/** Decode a title from the projection snapshot when available. */
export function titleFromProjections(projections) {
  const value = projections?.values?.title
  return typeof value === 'string' ? value : ''
}

/** Collect any in-progress assistant text from a follow snapshot baseline. */
export function streamingFromBaseline(baseline) {
  const attempt = baseline?.activeAttempt
  if (!attempt || !Array.isArray(attempt.stream)) return null
  let text = ''
  for (const entry of attempt.stream) {
    const chunk = entry?.chunk
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
  }
  return { attemptId: String(attempt.attemptId ?? ''), text }
}
