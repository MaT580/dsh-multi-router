/**
 * Harness message vocabulary -> OpenAI Chat Completions wire shape.
 * Used only by the plugin's own OpenAI-compatible adapter (custom endpoints).
 */

export function blocksOf(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  if (!Array.isArray(content)) return []
  return content.filter(block => block && typeof block === 'object')
}

export function textOf(blocks) {
  return blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function toolResultBlocks(message) {
  const out = []
  if (message?.role === 'tool') {
    out.push({
      callId: String(message.toolCallId ?? message.source?.callId ?? ''),
      content: blocksOf(message.content),
      isError: message.isError === true,
    })
    return out
  }
  for (const block of blocksOf(message?.content)) {
    if (block.type === 'tool-result') {
      out.push({
        callId: String(block.toolCallId ?? block.callId ?? block.id ?? ''),
        content: blocksOf(block.content),
        isError: block.isError === true,
      })
    }
  }
  return out
}

/**
 * Drop tool calls that never received a result and results that answer no kept
 * call. OpenAI-compatible servers reject either shape with HTTP 400, and an
 * interrupted turn otherwise poisons every later request in the session.
 */
export function repairToolPairing(messages) {
  const list = Array.isArray(messages) ? messages : []
  const answered = new Set()
  for (const message of list) {
    for (const result of toolResultBlocks(message)) {
      if (result.callId) answered.add(result.callId)
    }
  }
  const keptCalls = new Set()
  const out = []
  for (const message of list) {
    const blocks = blocksOf(message?.content)
    const calls = blocks.filter(block => block.type === 'tool-call')
    if (message?.role === 'assistant' && calls.length > 0) {
      // Keep at most one call per id: duplicated ids would produce an invalid
      // OpenAI tool sequence (two calls answered by a single result).
      const seenIds = new Set()
      const kept = []
      for (const call of calls) {
        const callId = String(call.id ?? '')
        if (!answered.has(callId) || String(call.name ?? '') === '' || seenIds.has(callId)) continue
        seenIds.add(callId)
        kept.push(call)
      }
      for (const call of kept) keptCalls.add(String(call.id ?? ''))
      if (kept.length === 0) {
        const text = textOf(blocks.filter(block => block.type !== 'tool-call'))
        if (text) out.push({ ...message, content: blocks.filter(block => block.type !== 'tool-call') })
        continue
      }
      if (kept.length !== calls.length) {
        out.push({ ...message, content: blocks.filter(block => block.type !== 'tool-call' || kept.includes(block)) })
      } else out.push(message)
      continue
    }
    if (message?.role === 'tool') {
      const callId = String(message.toolCallId ?? message.source?.callId ?? '')
      if (keptCalls.size > 0 && !keptCalls.has(callId)) continue
      // When the history starts with a result or no call was kept, drop it.
      if (!keptCalls.has(callId)) continue
      out.push(message)
      continue
    }
    if (blocks.some(block => block.type === 'tool-result')) {
      const filtered = blocks.filter(block => block.type !== 'tool-result')
      if (filtered.length > 0) out.push({ ...message, content: filtered })
      continue
    }
    out.push(message)
  }
  return out
}

function imageUrlOf(block) {
  const candidates = [
    block?.url,
    block?.attachment?.url,
    block?.source?.url,
    typeof block?.attachment?.dataUrl === 'string' ? block.attachment.dataUrl : null,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && (value.startsWith('http://') || value.startsWith('https://') || value.startsWith('data:'))) return value
  }
  const data = typeof block?.data === 'string' ? block.data : (typeof block?.source?.data === 'string' ? block.source.data : null)
  if (data) {
    const mime = block?.mimeType || block?.mediaType || block?.source?.mediaType || block?.source?.mimeType || 'image/png'
    return `data:${mime};base64,${data}`
  }
  return null
}

/**
 * Project harness messages onto the OpenAI Chat Completions message list.
 * `options.passthroughReasoning` re-attaches reasoning blocks as
 * `reasoning_content` on assistant turns (required by DeepSeek thinking mode
 * when a tool-call loop is continued).
 */
export function toChatMessages(messages, warnings, options = {}) {
  const out = []
  const followUp = []
  const passthroughReasoning = options.passthroughReasoning === true
  const flushFollowUp = () => {
    if (followUp.length > 0) out.push({ role: 'user', content: followUp.splice(0) })
  }
  for (const message of messages || []) {
    const results = toolResultBlocks(message)
    if (results.length === 0) flushFollowUp()
    if (results.length > 0) {
      for (const result of results) {
        const images = []
        for (const block of result.content) {
          if (block.type !== 'image') continue
          const url = imageUrlOf(block)
          if (url) images.push({ type: 'image_url', image_url: { url } })
          else if (warnings) warnings.push('image-dropped')
        }
        const text = textOf(result.content)
        out.push({
          role: 'tool',
          tool_call_id: result.callId,
          content: text || (images.length > 0 ? '(see attached image)' : '(no output)'),
        })
        if (images.length > 0) {
          followUp.push({ type: 'text', text: `The result of tool call ${result.callId} is ${images.length} image(s), attached below.` }, ...images)
        }
      }
    }
    if (message.role === 'tool') continue
    const blocks = blocksOf(message.content).filter(block => block.type !== 'tool-result')
    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = textOf(blocks)
        if (text) out.push({ role: 'system', content: text })
        break
      }
      case 'user': {
        const parts = []
        for (const block of blocks) {
          if (block.type === 'text' && block.text) parts.push({ type: 'text', text: block.text })
          else if (block.type === 'image') {
            const url = imageUrlOf(block)
            if (url) parts.push({ type: 'image_url', image_url: { url } })
            else if (warnings) warnings.push('image-dropped')
          }
        }
        if (parts.length === 0) break
        if (results.length > 0) followUp.push(...parts)
        else if (parts.length === 1 && parts[0].type === 'text') out.push({ role: 'user', content: parts[0].text })
        else out.push({ role: 'user', content: parts })
        break
      }
      case 'assistant': {
        const text = textOf(blocks)
        const calls = []
        const seenCallIds = new Set()
        for (const block of blocks) {
          if (block.type !== 'tool-call') continue
          const callId = String(block.id ?? '')
          if (callId && seenCallIds.has(callId)) continue
          if (callId) seenCallIds.add(callId)
          calls.push({
            id: callId,
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
            },
          })
        }
        if (!text && calls.length === 0) break
        const entry = { role: 'assistant', content: text || null }
        if (calls.length > 0) entry.tool_calls = calls
        if (passthroughReasoning) {
          const reasoning = blocks
            .filter(block => block.type === 'reasoning' && typeof block.text === 'string')
            .map(block => block.text)
            .join('')
          if (reasoning) entry.reasoning_content = reasoning
        }
        out.push(entry)
        break
      }
      default:
        break
    }
  }
  flushFollowUp()
  return out
}

/** Harness flat tool schemas -> OpenAI function tools. */
export function toToolDefs(tools) {
  const list = []
  for (const tool of tools || []) {
    const source = tool && typeof tool.function === 'object' && tool.function !== null && !Array.isArray(tool.function)
      ? tool.function
      : tool
    const name = String(source?.name ?? '').trim()
    if (!name) continue
    const parameters = source.parameters && typeof source.parameters === 'object' && !Array.isArray(source.parameters)
      ? source.parameters
      : { type: 'object', properties: {} }
    list.push({
      type: 'function',
      function: {
        name: name.slice(0, 64),
        description: typeof source.description === 'string' ? source.description : '',
        parameters,
      },
    })
  }
  return list
}
