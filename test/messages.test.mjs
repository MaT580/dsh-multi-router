import test from 'node:test'
import assert from 'node:assert/strict'
import { blocksOf, repairToolPairing, textOf, toChatMessages, toToolDefs } from '../lib/messages.js'

const userMsg = (text, extra = []) => ({ role: 'user', content: [{ type: 'text', text }, ...extra] })
const assistantToolMsg = (calls, text) => ({
  role: 'assistant',
  content: [
    ...(text ? [{ type: 'text', text }] : []),
    ...calls.map(call => ({ type: 'tool-call', id: call.id, name: call.name, arguments: JSON.stringify(call.arguments || {}) })),
  ],
})
const toolMsg = (callId, text, isError = false) => ({
  role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text }],
})

test('toChatMessages maps user, assistant tool calls and tool results', () => {
  const warnings = []
  const messages = [
    userMsg('修一下这个'),
    assistantToolMsg([{ id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }], '我先看看'),
    toolMsg('c1', 'file contents'),
    userMsg('继续'),
  ]
  const out = toChatMessages(messages, warnings)
  assert.deepEqual(out[0], { role: 'user', content: '修一下这个' })
  assert.equal(out[1].role, 'assistant')
  assert.equal(out[1].content, '我先看看')
  assert.deepEqual(out[1].tool_calls, [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }])
  assert.equal(out[2].role, 'tool')
  assert.equal(out[2].tool_call_id, 'c1')
  assert.equal(out[2].content, 'file contents')
  assert.deepEqual(out[3], { role: 'user', content: '继续' })
  assert.deepEqual(warnings, [])
})

test('toChatMessages supports images as URL and base64 data and reports dropped images', () => {
  const warnings = []
  const messages = [
    userMsg('看图', [
      { type: 'image', url: 'https://example.test/cat.png' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'image', source: { url: 'https://example.test/dog.jpg' } },
      { type: 'image' },
    ]),
  ]
  const out = toChatMessages(messages, warnings)
  assert.equal(out[0].content.length, 4)
  assert.equal(out[0].content[1].image_url.url, 'https://example.test/cat.png')
  assert.equal(out[0].content[2].image_url.url, 'data:image/png;base64,AAAA')
  assert.equal(out[0].content[3].image_url.url, 'https://example.test/dog.jpg')
  assert.deepEqual(warnings, ['image-dropped'])
})

test('toChatMessages handles tool-result content blocks and converts tool-role messages', () => {
  const messages = [
    assistantToolMsg([{ id: 'c1', name: 'screenshot', arguments: {} }]),
    {
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }, { type: 'image', url: 'https://example.test/s.png' }] }],
    },
  ]
  const out = toChatMessages(messages)
  assert.equal(out[0].tool_calls.length, 1)
  assert.equal(out[1].role, 'tool')
  assert.equal(out[1].tool_call_id, 'c1')
  assert.equal(out[1].content, 'done')
  // Image results are attached in a follow-up user message rather than the tool message.
  assert.equal(out[2].role, 'user')
  assert.ok(out[2].content.some(part => part.type === 'image_url'))
})

test('toChatMessages can re-attach reasoning_content for DeepSeek thinking tool loops', () => {
  const messages = [
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'thinking about it' },
        { type: 'text', text: 'ok' },
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
      ],
    },
    toolMsg('c1', 'done'),
    userMsg('next'),
  ]
  const without = toChatMessages(messages)
  assert.equal(without[0].reasoning_content, undefined)
  const withReasoning = toChatMessages(messages, [], { passthroughReasoning: true })
  assert.equal(withReasoning[0].reasoning_content, 'thinking about it')
  assert.equal(withReasoning[0].content, 'ok')
})

test('toChatMessages maps system/developer and compact adjacent images', () => {
  const out = toChatMessages([
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'developer', content: [{ type: 'text', text: 'dev' }] },
    assistantToolMsg([{ id: 'c1', name: 'f', arguments: {} }]),
    { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', url: 'https://example.test/x.png' }] },
  ])
  assert.equal(out[0].role, 'system')
  assert.equal(out[1].role, 'system')
  assert.equal(out[2].tool_calls[0].id, 'c1')
  const last = out[out.length - 1]
  assert.equal(last.role, 'user')
  assert.equal(last.content.length, 2)
})

test('repairToolPairing drops orphan results and unanswered calls, and dedupes ids', () => {
  // Duplicate call id + one result -> keep only the first call.
  const dup = repairToolPairing([
    { role: 'assistant', content: [
      { type: 'tool-call', id: 'c1', name: 'a', arguments: '{}' },
      { type: 'tool-call', id: 'c1', name: 'a', arguments: '{}' },
    ] },
    toolMsg('c1', 'ok'),
  ])
  assert.equal(dup[0].content.filter(b => b.type === 'tool-call').length, 1)

  // Unanswered call with text -> drop the call, keep the text.
  const unanswered = repairToolPairing([
    { role: 'assistant', content: [{ type: 'text', text: 'thinking' }, { type: 'tool-call', id: 'c2', name: 'a', arguments: '{}' }] },
    userMsg('next'),
  ])
  assert.equal(unanswered.length, 2)
  assert.deepEqual(unanswered[0].content, [{ type: 'text', text: 'thinking' }])

  // Orphan result is dropped.
  const orphan = repairToolPairing([userMsg('hi'), toolMsg('c9', 'orphan')])
  assert.equal(orphan.length, 1)
  assert.equal(orphan[0].role, 'user')

  // Unanswered call with no text disappears entirely.
  const empty = repairToolPairing([
    assistantToolMsg([{ id: 'c3', name: 'a', arguments: {} }]),
    userMsg('hi'),
  ])
  assert.equal(empty.length, 1)
  assert.equal(empty[0].role, 'user')
})

test('toToolDefs accepts harness flat tools and OpenAI-shaped tools', () => {
  const out = toToolDefs([
    { name: 'bash', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
    { type: 'function', function: { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } } },
    { name: '' },
    { name: 'no_params' },
  ])
  assert.equal(out.length, 3)
  assert.equal(out[0].type, 'function')
  assert.equal(out[0].function.name, 'bash')
  assert.equal(out[1].function.name, 'read_file')
  assert.deepEqual(out[2].function.parameters, { type: 'object', properties: {} })
})

test('blocksOf and textOf handle string and array content', () => {
  assert.deepEqual(blocksOf('hi'), [{ type: 'text', text: 'hi' }])
  assert.deepEqual(blocksOf(null), [])
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'tool-call' }, { type: 'text', text: 'b' }]), 'a\nb')
})
