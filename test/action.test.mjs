import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { run } from '../index.mjs'
import { buildDiffs, reviewConfig, parseComments } from '../review.mjs'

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
const approving = { ...env, APPROVE: 'true' }
const commentEnv = { ...env, GITHUB_EVENT_NAME: 'issue_comment' }
const commentEvent = body => ({
  action: 'created', issue: { number: 42, pull_request: {} },
  comment: { user: { login: 'dev' }, body },
})
const file = {
  filename: 'fib.py', additions: 1, deletions: 1,
  patch: '@@ -1,4 +1,4 @@\n def fib(n):\n-    if n <= 1:\n+    if n <= 0:\n         return n\n     return fib(n-1) + fib(n-2)',
}

const github = 'https://api.github.com/repos/org/repo'
const pull = github + '/pulls/42'
const filesPage = 'GET ' + pull + '/files?per_page=100&page='
const finding = { id: 2, body: 'fib(1) returns -1. Restore the base case.' }
const answer = (findings = [finding]) => JSON.stringify({ findings })

test('the README matches the starter workflow in examples/ollama.yml', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  const starter = await readFile(new URL('../examples/ollama.yml', import.meta.url), 'utf8')
  assert.ok(readme.includes('```yaml\n' + starter + '```'))
})

function mockGitHub(t, overrides = {}) {
  const calls = []
  const routes = {
    ['GET ' + pull]: pr,
    ['GET ' + pull + '/reviews?per_page=100&page=1']: [],
    [filesPage + 1]: [file],
    ['POST ' + pull + '/reviews']: {},
    ...overrides,
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const diff = options.headers.Accept === 'application/vnd.github.diff'
    const route = routes[(diff ? 'DIFF' : options.method) + ' ' + url]
    calls.push({ url, ...options, body: options.body && JSON.parse(options.body) })
    assert.ok(route, 'Unexpected request to ' + url)
    assert.equal(options.headers.Authorization, 'Bearer github-secret')
    assert.equal(options.redirect, 'error')
    assert.doesNotMatch(JSON.stringify(options), /ollama-secret/)
    const data = typeof route === 'function' ? route() : route
    return diff ? new Response(data) : Response.json(data)
  })
  return calls
}

test('findings appear inline without branding, a summary or an approval', async t => {
  const calls = mockGitHub(t)
  const status = await run({ ...approving, REVIEW_PROMPT: 'Check edge cases.' }, event, input => {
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
  assert.equal(post.body, '')
  assert.doesNotMatch(JSON.stringify(post), /Ollama review|deepseek|Check edge cases/)
  assert.equal(post.event, 'COMMENT')
  assert.equal(post.commit_id, pr.head.sha)
  const [{ body, ...location }] = post.comments
  assert.deepEqual(location, { path: 'fib.py', line: 2, side: 'RIGHT' })
  assert.equal(body.replace(/^<!-- ollama\/ollama-action:[a-f0-9]+ -->\n\n/, ''), finding.body)
})

test('a clean review stays quiet by default', async t => {
  const calls = mockGitHub(t)
  const status = await run({ ...env, OLLAMA_MODEL: 'inkling-2-small:cloud' }, event, input => {
    assert.equal(input.host, 'https://ollama.com')
    assert.equal(input.model, 'inkling-2-small')
    return answer([])
  })
  assert.equal(status, 'clean')
  assert.equal(await run({ ...env, APPROVE: 'false' }, event, () => answer([])), 'clean')
  assert.ok(!calls.some(c => c.method === 'POST'))
})

test('opt-in approval is a native review with no body, once per commit', async t => {
  const reviews = []
  const calls = mockGitHub(t, { ['GET ' + pull + '/reviews?per_page=100&page=1']: reviews })
  assert.equal(await run(approving, event, () => answer([])), 'clean')
  reviews.push({ commit_id: pr.head.sha, state: 'APPROVED', user: { login: 'github-actions[bot]' } })
  assert.equal(await run(approving, event, () => answer([])), 'clean')
  const posts = calls.filter(c => c.method === 'POST')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, { commit_id: pr.head.sha, event: 'APPROVE' })
})

test('comment commands never approve a PR, even with approvals enabled', async t => {
  let current = pr
  const calls = mockGitHub(t, {
    ['GET ' + pull]: () => current,
    ['GET ' + github + '/collaborators/dev/permission']: { permission: 'write' },
  })
  for (const repo of ['org/repo', 'outside/fork']) {
    current = { ...pr, head: { ...pr.head, repo: { full_name: repo } } }
    for (const command of ['@ollama review', '@ollama security']) {
      const request = { ...commentEnv, APPROVE: 'true' }
      assert.equal(await run(request, commentEvent(command), () => answer([])), 'clean')
    }
  }
  assert.ok(!calls.some(c => c.method === 'POST'))
})

test('the cloud endpoint is fixed and requires a key and valid model name', () => {
  const req = reviewConfig({ ...env, OLLAMA_HOST: 'https://example.org' })
  assert.equal(req.host, 'https://ollama.com')
  assert.throws(() => reviewConfig({}), /ollama_api_key/)
  assert.throws(() => reviewConfig({ ...env, OLLAMA_MODEL: '--bad' }), /Invalid model/)
})

test('a prompt replaces the default focus and keeps the review format', () => {
  const defaults = reviewConfig(env)
  assert.match(defaults.prompt, /Check correctness/)
  assert.deepEqual(reviewConfig({ ...env, REVIEW_PROMPT: '  ', OLLAMA_MODEL: '' }), defaults)
  const custom = reviewConfig({ ...env, REVIEW_PROMPT: 'Report only security and privacy issues.' })
  assert.equal(custom.model, defaults.model)
  assert.match(custom.prompt, /Report only security and privacy issues/)
  assert.doesNotMatch(custom.prompt, /Check correctness/)
  assert.match(custom.prompt, /untrusted data/)
  assert.match(custom.prompt, /Return only JSON/)
})

test('automatic reviews skip drafts, forks, bots and closed requests before requiring a key', async t => {
  let current
  const withoutKey = { ...env, OLLAMA_API_KEY: '' }
  const calls = mockGitHub(t, { ['GET ' + pull]: () => current })
  for (const patch of [{ draft: true }, { head: { repo: { full_name: 'fork/repo' } } },
    { user: { type: 'Bot' } }, { state: 'closed' }]) {
    current = { ...pr, ...patch }
    assert.equal(await run(approving, event, assert.fail), 'skipped')
    assert.equal(await run(withoutKey, { ...event, pull_request: current }, assert.fail), 'skipped')
  }
  current = pr
  await assert.rejects(run(withoutKey, event, assert.fail), /ollama_api_key/)
  assert.ok(calls.every(c => c.url === pull))
  await assert.rejects(run({ ...env, GITHUB_EVENT_NAME: 'pull_request_target' }, event, assert.fail), /pull_request/)
})

test('only exact PR commands from a writer trigger reviews', async t => {
  const calls = mockGitHub(t, { ['GET ' + github + '/collaborators/dev/permission']: { permission: 'read' } })
  const skip = async e => assert.equal(await run(commentEnv, e, assert.fail), 'skipped')
  for (const body of ['@ollama', '@ollama review this', '@ollama security --model other']) {
    await skip(commentEvent(body))
  }
  for (const body of ['@ollama review', '@ollama security']) {
    const command = commentEvent(body)
    await skip({ ...command, issue: {} })
    await skip({ ...command, action: 'edited' })
    await skip({ ...command, comment: { body, user: { type: 'Bot' } } })
  }
  assert.equal(calls.length, 0)
  await skip(commentEvent('@ollama review'))
  await skip(commentEvent('@ollama security'))
  assert.equal(calls.length, 2)
})

test('review uses the workflow settings and security runs independently on the same commit', async t => {
  const reviews = []
  const calls = mockGitHub(t, {
    ['GET ' + github + '/collaborators/dev/permission']: { permission: 'write' },
    ['GET ' + pull + '/reviews?per_page=100&page=1']: reviews,
    ['GET ' + pull + '/reviews/1/comments']: () => reviews[0].comments,
    ['GET ' + pull + '/reviews/2/comments']: () => reviews[1].comments,
  })
  const workflow = { ...commentEnv, OLLAMA_MODEL: 'inkling-2-small', REVIEW_PROMPT: 'Check for races.' }
  const review = t.mock.fn(() => answer())
  for (const body of ['@ollama review', '@ollama security']) {
    const command = commentEvent(body)
    assert.equal(await run(workflow, command, review), 'posted')
    reviews.push({ ...calls.at(-1).body, id: reviews.length + 1, user: { login: 'github-actions[bot]' } })
    assert.equal(await run(workflow, command, assert.fail), 'already-reviewed')
  }
  assert.equal(review.mock.callCount(), 2)
  const [general, security] = review.mock.calls.map(call => call.arguments[0])
  assert.equal(general.model, 'inkling-2-small')
  assert.match(general.prompt, /Check for races/)
  assert.equal(security.model, 'glm-5.4')
  assert.match(security.prompt, /only security and privacy issues/)
  assert.doesNotMatch(security.prompt, /Check for races|Check correctness/)
  assert.equal(reviews[1].body, '')
  assert.doesNotMatch(reviews[1].comments[0].body, /Ollama security review|glm-5\.4/)
})

test('only a base repository writer can request reviews on a fork', async t => {
  const fork = { ...pr, head: { sha: 'fork-sha', repo: { full_name: 'dev/repo' } } }
  let current = fork
  let permission = 'read'
  const calls = mockGitHub(t, {
    ['GET ' + pull]: () => current,
    ['GET ' + github + '/collaborators/dev/permission']: () => ({ permission }),
  })
  const request = (body, review = assert.fail) => run(commentEnv, commentEvent(body), review)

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
  assert.equal(await request('@ollama security', () => {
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
  const calls = mockGitHub(t, { ['GET ' + github + '/collaborators/dev/permission']: { permission: 'admin' } })
  assert.equal(await run(workflow, { ...event, action: 'synchronize' }, () => answer([])), 'clean')
  assert.equal(calls.filter(c => c.method === 'POST').length, 0)
  assert.equal(await run({ ...workflow, ...commentEnv }, commentEvent('@ollama security'), () => answer()), 'posted')
  assert.equal(calls.filter(c => c.method === 'POST').length, 1)
  assert.equal(await readFile(file, 'utf8'),
    '**Ollama review** for #42 · `deepseek-v4.1-flash:1214` · No findings\n' +
    '**Ollama security review** for #42 · `glm-5.4` · 1 comment\n')
})

test('inline reviews post once per commit and configuration without revealing instructions', async t => {
  const reviews = []
  const calls = mockGitHub(t, {
    ['GET ' + pull + '/reviews?per_page=100&page=1']: reviews,
    ['GET ' + pull + '/reviews/1/comments']: () => reviews[0].comments,
    ['GET ' + pull + '/reviews/2/comments']: () => reviews[1].comments,
    ['GET ' + pull + '/reviews/3/comments']: () => reviews[2].comments,
  })
  const custom = { ...env, OLLAMA_MODEL: 'glm-5.4', REVIEW_PROMPT: 'Only report security issues.' }
  for (const config of [env, { ...env, OLLAMA_MODEL: 'glm-5.4' }, custom]) {
    assert.equal(await run(config, event, () => answer()), 'posted')
    const { body } = calls.at(-1)
    assert.doesNotMatch(JSON.stringify(body), /Only report security issues/)
    reviews.push({ ...body, id: reviews.length + 1, user: { login: 'github-actions[bot]' } })
    assert.equal(await run(config, event, assert.fail), 'already-reviewed')
  }
  const same = { ...custom, OLLAMA_MODEL: 'glm-5.4:cloud', REVIEW_PROMPT: custom.REVIEW_PROMPT + '  ' }
  assert.equal(await run(same, event, assert.fail), 'already-reviewed')
})

test('a newer push before, during, or after fetching the patch prevents stale reviews', async t => {
  let reads, changeAt
  const calls = mockGitHub(t, { ['GET ' + pull]: () =>
    ++reads >= changeAt ? { ...pr, head: { ...pr.head, sha: 'new' } } : pr })
  const review = t.mock.fn(() => answer([]))
  for (changeAt of [1, 2, 3]) {
    reads = 0
    assert.equal(await run(approving, event, review), 'stale')
  }
  assert.equal(review.mock.callCount(), 1)
  assert.ok(!calls.some(c => c.method === 'POST'))
})

test('a prior review by the Actions bot skips inference, even on a second page', async t => {
  const firstPage = []
  const secondPage = []
  const calls = mockGitHub(t, {
    ['GET ' + pull + '/reviews?per_page=100&page=1']: firstPage,
    ['GET ' + pull + '/reviews?per_page=100&page=2']: secondPage,
  })
  assert.equal(await run(env, event, () => answer()), 'posted')
  const body = { commit_id: pr.head.sha, body: calls.at(-1).body.comments[0].body }
  firstPage.push(...Array(100).fill({ ...body, user: { login: 'dev' } }))
  secondPage.push({ ...body, user: { login: 'github-actions[bot]' } })
  calls.length = 0
  assert.equal(await run(env, event, assert.fail), 'already-reviewed')
  assert.equal(calls.length, 3)
})

test('an invalid review never posts or echoes the raw response', async t => {
  const calls = mockGitHub(t)
  for (const reply of ['private text', '{}', answer([{ id: 99, body: 'private text' }]), answer([finding, finding])]) {
    await assert.rejects(run(approving, event, () => reply), error => !error.message.includes('private text'))
  }
  assert.ok(!calls.some(c => c.method === 'POST'))
})

test('IDs track both sides across hunks, context lines and files', async () => {
  const other = { filename: 'other', additions: 1, deletions: 2,
    patch: '@@ -2,2 +2 @@\n a\n-b\n@@ -8 +7 @@\n-c\n\\ No newline at end of file\n+d' }
  const [{ locations }] = await buildDiffs([file, other], assert.fail)
  assert.deepEqual([...locations.values()].map(l => [l.path, l.line, l.side]), [
    ['fib.py', 2, 'LEFT'], ['fib.py', 2, 'RIGHT'], ['other', 3, 'LEFT'],
    ['other', 8, 'LEFT'], ['other', 7, 'RIGHT'],
  ])
})

test('binary changes are skipped and a missing or truncated patch uses the full diff once', async t => {
  const binary = { filename: 'icon.png', additions: 0, deletions: 0 }
  assert.deepEqual(await buildDiffs([binary], assert.fail), [])
  const missing = { ...file, patch: undefined }
  const truncated = { filename: 'old name', additions: 0, deletions: 2, patch: '@@ -9,2 +8,0 @@\n-one' }
  // The original and new lines below resemble file headers but are inside a hunk.
  const raw = [
    'diff --git a/old name b/old name', '--- a/old name\t', '+++ /dev/null',
    '@@ -9,2 +8,0 @@', '-one', '-two',
    'diff --git a/fib.py b/fib.py', '--- a/fib.py', '+++ b/fib.py',
    '@@ -2 +2 @@', '--- a/old name', '+++ b/old name', '',
  ].join('\n')
  const calls = mockGitHub(t, {
    ['GET ' + pull]: { ...pr, changed_files: 3 },
    [filesPage + 1]: [missing, binary, truncated],
    ['DIFF ' + pull]: raw,
  })
  assert.equal(await run(env, event, ({ diff }) => {
    assert.match(diff, /\[2\] \+\+\+ b\/old name/)
    assert.doesNotMatch(diff, /icon.png/)
    return answer([finding, { id: 4, body: 'Check deletion.' }])
  }), 'posted')
  assert.equal(calls.filter(c => c.headers.Accept === 'application/vnd.github.diff').length, 1)
  assert.deepEqual(calls.at(-1).body.comments.map(({ body, ...line }) => line), [
    { path: 'fib.py', side: 'RIGHT', line: 2 },
    { path: 'old name', side: 'LEFT', line: 10 },
  ])
})

test('quoted Git paths are decoded when recovering a renamed file', async () => {
  const name = 'café.txt'
  const patch = 'diff --git a/old "b/caf\\303\\251.txt"\n--- a/old\n+++ "b/caf\\303\\251.txt"\n@@ -0,0 +1 @@\n+hello\n'
  const [{ locations }] = await buildDiffs([{ filename: name, additions: 1, deletions: 0 }], () => patch)
  assert.deepEqual(locations.get(1), { path: name, side: 'RIGHT', line: 1 })
})

test('an unrecoverable patch cannot result in a partial review or approval', async t => {
  const calls = mockGitHub(t, {
    ['GET ' + pull]: { ...pr, changed_files: 2 },
    [filesPage + 1]: [file, { filename: 'missing', additions: 2, deletions: 0 }],
    ['DIFF ' + pull]: 'diff --git a/missing b/missing\n--- /dev/null\n+++ b/missing\n@@ -0,0 +1,2 @@\n+only one',
  })
  await assert.rejects(run(approving, event, assert.fail), /incomplete diff/)
  assert.ok(!calls.some(c => c.method === 'POST'))
})

test('pagination includes the final file and rejects partial or repeated pages', async t => {
  const first = Array.from({ length: 100 }, (_, i) => ({ ...file, filename: 'file-' + i }))
  let last = []
  const calls = mockGitHub(t, {
    ['GET ' + pull]: { ...pr, changed_files: 101 },
    [filesPage + 1]: first,
    [filesPage + 2]: () => last,
  })
  await assert.rejects(run(env, event, assert.fail), /incomplete file list/)
  last = [first[0]]
  await assert.rejects(run(approving, event, assert.fail), /incomplete file list/)
  assert.ok(!calls.some(c => c.method === 'POST'))
  last = [file]
  await run(env, event, () => answer([{ ...finding, id: 202 }]))
  assert.equal(calls.at(-1).body.comments[0].path, 'fib.py')
})

test('an oversized file splits by hunk and then by line without losing either side', async () => {
  const changes = [
    '@@ -5,2 +5,3 @@ first', ' context', '-old', '+new', '+extra',
    '@@ -50,3 +51,3 @@ second', '-one', '-two', '-three', '+four', '+five', '+six',
  ]
  const big = { filename: 'big', additions: 5, deletions: 4, patch: changes.join('\n') }
  const [whole] = await buildDiffs([big], assert.fail)
  const parts = await buildDiffs([big], assert.fail, 48)
  assert.ok(parts.length > 2)
  for (const { text, locations } of parts) {
    assert.match(text, /^File "big"\n@@ (first|second)\n/)
    assert.ok(locations.size > 0)
    for (const id of locations.keys()) assert.ok(text.includes('[' + id + '] '))
  }
  assert.deepEqual(parts.flatMap(p => [...p.locations.values()]), [...whole.locations.values()])
})

const bigFiles = ['one', 'two', 'three'].map(filename => ({
  filename, additions: 4, deletions: 0,
  patch: '@@ -0,0 +1,4 @@\n+' + 'x'.repeat(135_000) + '\n+foo\n+bar\n+baz',
}))

test('large reviews combine findings into one review with at most five inline comments', async t => {
  const calls = mockGitHub(t, {
    ['GET ' + pull]: { ...pr, changed_files: bigFiles.length },
    [filesPage + 1]: bigFiles,
  })
  let count = 0
  const status = await run(approving, event, ({ diff }) => {
    assert.ok(diff.startsWith('File "' + bigFiles[count++].filename + '"'))
    assert.ok(!calls.some(c => c.method === 'POST'))
    return answer([{ ...finding, id: 1 }, finding, { ...finding, id: 3 }])
  })
  assert.equal(count, 3)
  assert.equal(status, 'posted')
  const posts = calls.filter(c => c.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].body.event, 'COMMENT')
  assert.equal(posts[0].body.comments.length, 5)
  assert.deepEqual(posts[0].body.comments.map(c => c.path), ['one', 'two', 'three', 'one', 'two'])
})

test('all batches must succeed on the same commit before commenting or approving', async t => {
  let head = pr.head
  const calls = mockGitHub(t, {
    ['GET ' + pull]: () => ({ ...pr, head, changed_files: bigFiles.length }),
    [filesPage + 1]: bigFiles,
  })
  let count = 0
  await assert.rejects(run(approving, event, () => ++count === 3 ? 'invalid' : answer()), /invalid review JSON/)
  count = 0
  assert.equal(await run(approving, event, () => {
    if (++count === 2) head = { ...pr.head, sha: 'new' }
    return answer([])
  }), 'stale')
  assert.equal(count, 2)
  assert.ok(!calls.some(c => c.method === 'POST'))
  head = pr.head
  count = 0
  assert.equal(await run(approving, event, () => {
    count++
    return answer([])
  }), 'clean')
  assert.equal(count, 3)
  assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.body), [{ event: 'APPROVE', commit_id: pr.head.sha }])
})

test('inline code preserves underscores and expressions without enabling arbitrary markup', async () => {
  const body = 'Use `pull_request` with `OLLAMA_API_KEY` when `a_b <= c && c > 0`.'
  const [diff] = await buildDiffs([file], assert.fail)
  const [comment] = parseComments(answer([{ id: 2, body }]), diff.locations)
  assert.equal(comment.body, body)
})

test('neutralizes model mentions and embedded images in fenced JSON', async () => {
  const response = answer([{ id: 2, body: '@team\n![foo](https://example.org) <img>' }])
  const fence = String.fromCharCode(96).repeat(3)
  const json = fence + 'json\n' + response + '\n' + fence
  const [diff] = await buildDiffs([file], assert.fail)
  const [comment] = parseComments(json, diff.locations)
  assert.doesNotMatch(comment.body, /@team|\n|!\[|https:\/\//)
})
