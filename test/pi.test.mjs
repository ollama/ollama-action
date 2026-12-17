import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { runPi } from '../pi.mjs'

// Use the real pinned Pi CLI against a loopback stand-in for Ollama's /v1 API.
test('Pi sends no tools or token cap to Ollama and rejects a truncated reply', async t => {
  const calls = []
  let finish = 'stop'
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    calls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(data) })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const delta = { role: 'assistant', content: '{"findings":[]}' }
    const choices = [{ index: 0, delta, finish_reason: finish }]
    res.end('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const host = 'http://127.0.0.1:' + server.address().port
  const input = { host, model: 'deepseek-v4.1-flash:1214', apiKey: 'test-key', prompt: 'Look for bugs.', diff: 'File "fib.py"\n[1] +code' }
  assert.equal((await runPi(input)).trim(), '{"findings":[]}')
  assert.equal(calls.length, 1)
  const { path, auth, body } = calls[0]
  assert.equal(path, '/v1/chat/completions')
  assert.equal(auth, 'Bearer test-key')
  assert.equal(body.model, input.model)
  assert.match(body.messages[0].content, /Look for bugs/)
  assert.ok(JSON.stringify(body.messages[1]).includes('[1] +code'))

  finish = 'length'
  await assert.rejects(runPi({ ...input, model: 'glm-5.4' }), /incomplete review/)
  assert.equal(calls[1].body.model, 'glm-5.4')
  for (const { body } of calls) {
    assert.equal(body.tools, undefined)
    assert.equal(body.max_tokens, undefined)
    assert.equal(body.max_completion_tokens, undefined)
    assert.doesNotMatch(JSON.stringify(body), /test-key/)
  }
})
