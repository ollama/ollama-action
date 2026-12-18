import { hash } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { runPi } from './pi.mjs'
import { buildDiffs, reviewConfig, parseComments } from './review.mjs'

async function request(url, token, { json, accept = 'application/vnd.github+json' } = {}) {
  const response = await fetch(url, {
    method: json ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, Accept: accept, 'Content-Type': 'application/json' },
    body: JSON.stringify(json),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error('GitHub returned HTTP ' + response.status + '.')
  if (accept === 'application/vnd.github.diff') return response.text()
  return response.json().catch(() => { throw new Error('GitHub returned invalid JSON.') })
}

export async function run(env, event, review = runPi) {
  const repo = env.GITHUB_REPOSITORY
  const token = env.GITHUB_TOKEN
  if (!token) throw new Error('Missing GITHUB_TOKEN.')
  const api = (env.GITHUB_API_URL || 'https://api.github.com') + '/repos/' + repo
  const github = (path, options) => request(api + path, token, options)

  let number
  let allowFork = false
  let security = false
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    number = event.number
  } else if (env.GITHUB_EVENT_NAME === 'issue_comment') {
    if (!event.issue.pull_request || event.action !== 'created' || event.comment.user?.type === 'Bot') return 'skipped'
    const command = event.comment.body.trim().toLowerCase()
    if (command === '@ollama security') security = true
    else if (command !== '@ollama review') return 'skipped'
    const login = encodeURIComponent(event.comment.user.login)
    const { permission } = await github('/collaborators/' + login + '/permission')
    if (!['admin', 'write'].includes(permission)) return 'skipped'
    // Only a writer on the base repository can request a fork's diff.
    allowFork = true
    number = event.issue.number
  } else {
    throw new Error('Use this action on pull_request or issue_comment events.')
  }

  const path = '/pulls/' + number
  const pr = await github(path)
  const eligible = p => p.state === 'open' && !p.draft && p.user.type !== 'Bot' &&
    p.head.repo?.full_name && (allowFork || p.head.repo.full_name === repo)
  if (!eligible(pr)) return 'skipped'
  const sha = pr.head.sha
  if (event.pull_request && event.pull_request.head.sha !== sha) return 'stale'

  // Distinguish reviews of the same commit without publishing the prompt.
  const config = reviewConfig(env, security)
  const key = hash('sha256', config.model + '\n' + config.prompt)
  const marker = `<!-- ollama/ollama-action:${key} -->`
  let approved = false
  for (let page = 1; ; page++) {
    const reviews = await github(path + '/reviews?per_page=100&page=' + page)
    for (const previous of reviews) {
      if (previous.commit_id !== sha || previous.user?.login !== 'github-actions[bot]') continue
      if (previous.state === 'APPROVED') {
        approved = true
        continue
      }
      if (previous.body?.startsWith(marker)) return 'already-reviewed'
      // Inline-only reviews carry the marker in their comments, without a summary card.
      if (!previous.body) {
        const notes = await github(path + '/reviews/' + previous.id + '/comments')
        if (notes.some(note => note.body?.startsWith(marker))) return 'already-reviewed'
      }
    }
    if (reviews.length < 100) break
  }

  // GitHub lists files by PR number, so check that the revision stayed put.
  const current = async () => {
    const latest = await github(path)
    return eligible(latest) && latest.head.sha === sha && latest.base.sha === pr.base.sha
  }
  const files = []
  for (let page = 1; files.length < pr.changed_files; page++) {
    const next = await github(path + '/files?per_page=100&page=' + page)
    files.push(...next)
    if (next.length < 100) break
  }
  if (files.length !== pr.changed_files || new Set(files.map(f => f.filename)).size !== files.length) {
    if (!await current()) return 'stale'
    throw new Error('GitHub returned an incomplete file list.')
  }
  const batches = await buildDiffs(files, () => github(path, { accept: 'application/vnd.github.diff' }))
  if (!await current()) return 'stale'
  if (!batches.length) return 'skipped'

  // Validate every batch before posting a single review or approving the commit.
  const ranked = []
  for (const [index, { text, locations }] of batches.entries()) {
    if (batches.length > 1) console.log(`Reviewing batch ${index + 1} of ${batches.length}`)
    const findings = parseComments(await review({ ...config, diff: text }), locations)
    if (!await current()) return 'stale'
    // Take each batch's top finding before taking any second findings.
    for (const [rank, finding] of findings.entries()) (ranked[rank] ??= []).push(finding)
  }
  const comments = ranked.flat().slice(0, 5)
  if (comments.length) {
    await github(path + '/reviews', {
      json: {
        commit_id: sha,
        event: 'COMMENT',
        body: '',
        comments: comments.map(c => ({ ...c, body: marker + '\n\n' + c.body })),
      },
    })
  } else if (env.APPROVE === 'true' && env.GITHUB_EVENT_NAME === 'pull_request' && !approved) {
    await github(path + '/reviews', { json: { commit_id: sha, event: 'APPROVE' } })
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const title = security ? 'Ollama security review' : 'Ollama review'
    const count = comments.length
    const result = count ? count + (count === 1 ? ' comment' : ' comments') : 'No findings'
    const coverage = batches.length > 1 ? ` · ${batches.length} batches` : ''
    await appendFile(env.GITHUB_STEP_SUMMARY,
      `**${title}** for #${number} · \`${config.model}\` · ${result}${coverage}\n`)
  }
  return comments.length ? 'posted' : 'clean'
}

if (import.meta.main) {
  try {
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'))
    const status = await run(process.env, event)
    console.log('Ollama review ' + status)
    await appendFile(process.env.GITHUB_OUTPUT, 'status=' + status + '\n')
  } catch (error) {
    console.error('Ollama review failed. ' + error.message)
    process.exitCode = 1
  }
}
