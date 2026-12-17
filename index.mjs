import { appendFile, readFile } from 'node:fs/promises'
import { runPi } from './pi.mjs'
import { buildDiff, reviewRequest, parseComments } from './review.mjs'

async function request(url, token, body) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error('GitHub returned HTTP ' + response.status + '.')
  return response.json().catch(() => { throw new Error('GitHub returned invalid JSON.') })
}

export async function run(env, event, review = runPi) {
  const repo = env.GITHUB_REPOSITORY
  const token = env.GITHUB_TOKEN
  if (!token) throw new Error('Missing GITHUB_TOKEN.')
  const api = (env.GITHUB_API_URL || 'https://api.github.com') + '/repos/' + repo
  const github = (path, body) => request(api + path, token, body)

  let type = env.REVIEW_TYPE || 'code'
  if (!['code', 'security'].includes(type)) throw new Error('Set review to code or security.')
  let number
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    number = event.number
  } else if (env.GITHUB_EVENT_NAME === 'issue_comment') {
    if (!event.issue.pull_request || event.action !== 'created' || event.comment.user?.type === 'Bot') return 'skipped'
    const command = event.comment.body.trim().toLowerCase()
    if (command === '@ollama security') type = 'security'
    else if (command !== '@ollama review') return 'skipped'
    const login = encodeURIComponent(event.comment.user.login)
    const { permission } = await github('/collaborators/' + login + '/permission')
    if (!['admin', 'write'].includes(permission)) return 'skipped'
    number = event.issue.number
  } else {
    throw new Error('Use this action on pull_request or issue_comment events.')
  }

  const path = '/pulls/' + number
  const pr = await github(path)
  const eligible = p => p.state === 'open' && !p.draft && p.head.repo?.full_name === repo &&
    p.user.type !== 'Bot'
  if (!eligible(pr)) return 'skipped'
  const sha = pr.head.sha
  if (event.pull_request && event.pull_request.head.sha !== sha) return 'stale'
  if (pr.changed_files > 100) throw new Error('Split the PR into at most 100 files per review.')

  // A security review can follow a general review on the same commit.
  const marker = type === 'security' ? '<!-- ollama/ollama-action:security -->' : '<!-- ollama/ollama-action -->'
  for (let page = 1; ; page++) {
    const reviews = await github(path + '/reviews?per_page=100&page=' + page)
    if (reviews.some(r => r.commit_id === sha && r.user?.login === 'github-actions[bot]' &&
        r.body?.startsWith(marker))) return 'already-reviewed'
    if (reviews.length < 100) break
  }

  // GitHub lists files by PR number, so check that the revision stayed put.
  const current = async () => {
    const latest = await github(path)
    return eligible(latest) && latest.head.sha === sha && latest.base.sha === pr.base.sha
  }
  const files = await github(path + '/files?per_page=100')
  if (!await current()) return 'stale'
  if (files.length !== pr.changed_files) throw new Error('GitHub returned an incomplete file list.')
  const { text, locations } = buildDiff(files)
  if (!text) return 'skipped'

  const input = reviewRequest(env, text, type)
  const comments = parseComments(await review(input), locations)
  if (!await current()) return 'stale'
  if (!comments.length) return 'clean'

  const title = type === 'security' ? 'Ollama security review' : 'Ollama'
  await github(path + '/reviews', {
    commit_id: sha,
    event: 'COMMENT',
    body: marker + '\n**' + title + '** · `' + input.model + '`',
    comments,
  })
  return 'posted'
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
