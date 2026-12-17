import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { run } from '../index.mjs'
import { buildDiff, reviewRequest, parseComments } from '../review.mjs'

const env = {
  GITHUB_REPOSITORY: 'org/repo',
  GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_TOKEN: 'github-secret',
  OLLAMA_API_KEY: 'ollama-secret',
}
const pr = {
  state: 'open', draft: false, changed_files: 1,
  head: { sha: 'abc', repo: { full_name: 'org/repo' } },
  base: { sha: 'def' }, user: { login: 'dev' },
}
const event = { number: 42, pull_request: pr }
const file = {
  filename: 'fib.py', additions: 1, deletions: 1,
  patch: '@@ -1,4 +1,4 @@\n def fib(n):\n-    if n <= 1:\n+    if n <= 0:\n         return n\n     return fib(n-1) + fib(n-2)',
}

const github = 'https://api.github.com/repos/org/repo'
const pull = github + '/pulls/42'
const finding = { id: 2, body: 'fib(1) returns -1. Restore the base case.' }
const answer = (findings = [finding]) => JSON.stringify({ findings })

function mockGitHub(t, overrides = {}) {
  const calls = []
  const routes = {
    ['GET ' + pull]: pr,
    ['GET ' + pull + '/reviews?per_page=100&page=1']: [],
    ['GET ' + pull + '/files?per_page=100']: [file],
    ['POST ' + pull + '/reviews']: {},
    ...overrides,
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = routes[options.method + ' ' + url]
    calls.push({ url, ...options, body: options.body && JSON.parse(options.body) })
    assert.ok(route, 'Unexpected request to ' + url)
    assert.equal(options.headers.Authorization, 'Bearer github-secret')
    assert.equal(options.redirect, 'error')
    assert.doesNotMatch(JSON.stringify(options), /ollama-secret/)
    return Response.json(typeof route === 'function' ? route() : route)
  })
  return calls
}

test('cloud passes only review inputs to the harness and posts one advisory review', async t => {
  const calls = mockGitHub(t)
  const status = await run({ ...env, REVIEW_PROMPT: 'Check edge cases.' }, event, input => {
    assert.equal(input.host, 'https://ollama.com')
    assert.equal(input.apiKey, 'ollama-secret')
    assert.equal(input.model, 'deepseek-v4.1-flash:1214')
    assert.match(input.prompt, /Check edge cases/)
    assert.match(input.diff, /\[2\] \+    if n <= 0/)
    assert.doesNotMatch(JSON.stringify(input), /github-secret/)
    return answer()
  })
  assert.equal(status, 'posted')
  const posts = calls.filter(c => c.method === 'POST')
  assert.equal(posts.length, 1)
  const post = posts[0].body
  assert.match(post.body, /deepseek-v4\.1-flash:1214/)
  assert.equal(post.event, 'COMMENT')
  assert.equal(post.commit_id, pr.head.sha)
  assert.deepEqual(post.comments, [{ path: 'fib.py', line: 2, side: 'RIGHT', body: finding.body }])
})

test('a custom cloud model stays quiet on a clean diff', async t => {
  const calls = mockGitHub(t)
  const status = await run({ ...env, OLLAMA_MODEL: 'inkling-2-small:cloud' }, event, input => {
    assert.equal(input.host, 'https://ollama.com')
    assert.equal(input.model, 'inkling-2-small')
    return answer([])
  })
  assert.equal(status, 'clean')
  assert.ok(!calls.some(c => c.method === 'POST'))
})

test('the cloud endpoint is fixed and requires a key and valid model name', () => {
  const req = reviewRequest({ ...env, OLLAMA_HOST: 'https://example.org' }, '')
  assert.equal(req.host, 'https://ollama.com')
  assert.throws(() => reviewRequest({}, ''), /ollama_api_key/)
  assert.throws(() => reviewRequest({ ...env, OLLAMA_MODEL: '--bad' }, ''), /Invalid model/)
})

test('automatic reviews skip drafts, forks, bots and closed requests', async t => {
  let current
  const calls = mockGitHub(t, { ['GET ' + pull]: () => current })
  for (const patch of [{ draft: true }, { head: { repo: { full_name: 'fork/repo' } } },
    { user: { type: 'Bot' } }, { state: 'closed' }]) {
    current = { ...pr, ...patch }
    assert.equal(await run(env, event, assert.fail), 'skipped')
  }
  assert.ok(calls.every(c => c.url === pull))
  await assert.rejects(run({ ...env, GITHUB_EVENT_NAME: 'pull_request_target' }, event, assert.fail), /pull_request/)
})

test('only the exact PR command from a writer triggers a review', async t => {
  const command = { action: 'created', issue: { number: 42, pull_request: {} },
    comment: { user: { login: 'dev' }, body: '@ollama review' } }
  const onComment = e => run({ ...env, GITHUB_EVENT_NAME: 'issue_comment' }, e, input => {
    assert.equal(input.model, 'deepseek-v4.1-flash:1214')
    return answer()
  })
  let permission = 'read'
  const calls = mockGitHub(t, { ['GET ' + github + '/collaborators/dev/permission']: () => ({ permission }) })
  assert.equal(await onComment({ ...command, issue: {} }), 'skipped')
  assert.equal(await onComment({ ...command, comment: { body: '@ollama review this' } }), 'skipped')
  assert.equal(await onComment({ ...command, comment: { ...command.comment, user: { type: 'Bot' } } }), 'skipped')
  assert.equal(calls.length, 0)
  assert.equal(await onComment(command), 'skipped')
  assert.equal(calls.length, 1)
  permission = 'write'
  assert.equal(await onComment(command), 'posted')
})

test('only a base repository writer can request reviews on a fork', async t => {
  const fork = { ...pr, head: { sha: 'fork-sha', repo: { full_name: 'dev/repo' } } }
  let current = fork
  let permission = 'read'
  const calls = mockGitHub(t, {
    ['GET ' + pull]: () => current,
    ['GET ' + github + '/collaborators/dev/permission']: () => ({ permission }),
  })
  const request = (body, review = assert.fail) => run({ ...env, GITHUB_EVENT_NAME: 'issue_comment' }, {
    action: 'created', issue: { number: 42, pull_request: {} }, comment: { user: { login: 'dev' }, body },
  }, review)

  assert.equal(await request('@ollama review'), 'skipped')
  assert.equal(await request('@ollama security'), 'skipped')
  assert.ok(calls.every(c => c.url.endsWith('/permission')))

  permission = 'write'
  assert.equal(await request('@ollama review', () => answer()), 'posted')
  assert.equal(await request('@ollama security', () => answer()), 'posted')
  const posts = calls.filter(c => c.method === 'POST')
  assert.equal(posts.length, 2)
  assert.ok(posts.every(c => c.body.commit_id === 'fork-sha' && c.body.event === 'COMMENT'))

  current = { ...fork, head: { sha: 'fork-sha', repo: null } }
  assert.equal(await request('@ollama review'), 'skipped')
  current = fork
  assert.equal(await request('@ollama review', () => {
    current = { ...fork, head: { ...fork.head, sha: 'new' } }
    return answer()
  }), 'stale')
  assert.equal(calls.filter(c => c.method === 'POST').length, 2)
})

test('the Actions summary reports completed reviews without exposing code or findings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ollama-summary-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'summary')
  const workflow = { ...env, GITHUB_STEP_SUMMARY: file }
  const calls = mockGitHub(t)
  assert.equal(await run(workflow, { ...event, action: 'synchronize' }, () => answer([])), 'clean')
  assert.equal(calls.filter(c => c.method === 'POST').length, 0)
  assert.equal(await run({ ...workflow, REVIEW_TYPE: 'security' }, event, () => answer()), 'posted')
  assert.equal(await readFile(file, 'utf8'),
    '**Ollama code review** for #42 · `deepseek-v4.1-flash:1214` · No findings\n' +
    '**Ollama security review** for #42 · `glm-5.4` · 1 comment\n')
})

test('security reviews use GLM-5.4 and deduplicate separately from code reviews', async t => {
  const bot = { login: 'github-actions[bot]' }
  const reviews = [{ user: bot, commit_id: 'abc', body: '<!-- ollama/ollama-action -->' }]
  const calls = mockGitHub(t, { ['GET ' + pull + '/reviews?per_page=100&page=1']: reviews })
  const security = { ...env, REVIEW_TYPE: 'security' }
  const status = await run(security, event, input => {
    assert.equal(input.model, 'glm-5.4')
    assert.match(input.prompt, /only security and privacy regressions/)
    return answer()
  })
  assert.equal(status, 'posted')
  const { body } = calls.find(c => c.method === 'POST')
  assert.match(body.body, /Ollama security review.*glm-5\.4/)
  reviews.splice(0, 1, { ...body, user: bot })
  assert.equal(await run(security, event, assert.fail), 'already-reviewed')
  assert.equal(await run(env, event, () => answer()), 'posted')
})

test('the security command requires write access and ignores arbitrary arguments', async t => {
  let permission = 'read'
  const calls = mockGitHub(t, { ['GET ' + github + '/collaborators/dev/permission']: () => ({ permission }) })
  const onComment = body => run({ ...env, GITHUB_EVENT_NAME: 'issue_comment' }, {
    action: 'created', issue: { number: 42, pull_request: {} }, comment: { user: { login: 'dev' }, body },
  }, input => {
    assert.equal(input.model, 'glm-5.4')
    return answer([])
  })
  assert.equal(await onComment('@ollama security --model other'), 'skipped')
  assert.equal(calls.length, 0)
  assert.equal(await onComment('@ollama security'), 'skipped')
  permission = 'admin'
  assert.equal(await onComment('@ollama security'), 'clean')
})

test('security accepts an explicit model and rejects unknown review types', async t => {
  mockGitHub(t)
  const security = { ...env, REVIEW_TYPE: 'security', OLLAMA_MODEL: 'inkling-2-small' }
  assert.equal(await run(security, event, input => {
    assert.equal(input.model, 'inkling-2-small')
    assert.match(input.prompt, /only security and privacy regressions/)
    return answer([])
  }), 'clean')
  await assert.rejects(run({ ...env, REVIEW_TYPE: 'other' }, event, assert.fail), /code or security/)
})

test('a newer push before, during, or after fetching the patch prevents stale reviews', async t => {
  let reads, changeAt
  const calls = mockGitHub(t, { ['GET ' + pull]: () =>
    ++reads >= changeAt ? { ...pr, head: { ...pr.head, sha: 'new' } } : pr })
  const review = t.mock.fn(() => answer())
  for (changeAt of [1, 2, 3]) {
    reads = 0
    assert.equal(await run(env, event, review), 'stale')
  }
  assert.equal(review.mock.callCount(), 1)
  assert.ok(!calls.some(c => c.method === 'POST'))
})

test('a prior review by the Actions bot skips inference, even on a second page', async t => {
  const prior = { user: { login: 'github-actions[bot]' }, body: '<!-- ollama/ollama-action -->', commit_id: 'abc' }
  const calls = mockGitHub(t, {
    ['GET ' + pull + '/reviews?per_page=100&page=1']: Array(100).fill({ ...prior, user: { login: 'dev' } }),
    ['GET ' + pull + '/reviews?per_page=100&page=2']: [prior],
  })
  assert.equal(await run(env, event, assert.fail), 'already-reviewed')
  assert.equal(calls.length, 3)
})

test('an invalid review never posts or echoes the raw response', async t => {
  const calls = mockGitHub(t)
  for (const reply of ['private text', '{}', answer([{ id: 99, body: 'private text' }]), answer([finding, finding])]) {
    await assert.rejects(run(env, event, () => reply), error => !error.message.includes('private text'))
  }
  assert.ok(!calls.some(c => c.method === 'POST'))
})

test('IDs track both sides across hunks, context lines and files', () => {
  const other = { filename: 'other', additions: 1, deletions: 2,
    patch: '@@ -2,2 +2 @@\n a\n-b\n@@ -8 +7 @@\n-c\n\\ No newline at end of file\n+d' }
  const { locations } = buildDiff([file, other])
  assert.deepEqual([...locations.values()].map(l => [l.path, l.line, l.side]), [
    ['fib.py', 2, 'LEFT'], ['fib.py', 2, 'RIGHT'], ['other', 3, 'LEFT'],
    ['other', 8, 'LEFT'], ['other', 7, 'RIGHT'],
  ])
})

test('binary-only changes are skipped, incomplete and oversized patches fail', () => {
  assert.equal(buildDiff([{ additions: 0, deletions: 0 }]).text, '')
  assert.throws(() => buildDiff([{ ...file, patch: undefined }]), /Missing text patch/)
  assert.throws(() => buildDiff([{ ...file, additions: 3 }]), /truncated/)
  assert.throws(() => buildDiff([{ ...file, patch: file.patch + 'x'.repeat(60_000) }]), /60,000/)
})

test('a partial GitHub file list or an oversized PR stops before inference', async t => {
  let changed_files = 2
  const calls = mockGitHub(t, { ['GET ' + pull]: () => ({ ...pr, changed_files }) })
  await assert.rejects(run(env, event, assert.fail), /incomplete file list/)
  changed_files = 101
  await assert.rejects(run(env, event, assert.fail), /100 files/)
  assert.ok(!calls.some(c => c.method === 'POST'))
})

test('neutralizes model mentions and embedded images in fenced JSON', () => {
  const response = answer([{ id: 2, body: '@team\n![foo](https://example.org) <img>' }])
  const fence = String.fromCharCode(96).repeat(3)
  const json = fence + 'json\n' + response + '\n' + fence
  const [comment] = parseComments(json, buildDiff([file]).locations)
  assert.doesNotMatch(comment.body, /@team|\n|!\[|https:\/\//)
})
