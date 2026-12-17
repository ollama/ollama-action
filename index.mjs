import { hash } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { runPi } from './pi.mjs'
import { buildDiff, reviewConfig, parseComments } from './review.mjs'

const logo = '<img src="https://avatars.githubusercontent.com/u/151674099?v=4" alt="Ollama" width="20" height="20" align="absmiddle">'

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
  if (pr.changed_files > 100) throw new Error('Split the PR into at most 100 files per review.')

  // Distinguish reviews of the same commit without publishing the prompt.
  const config = reviewConfig(env, security)
  const key = hash('sha256', config.model + '\n' + config.prompt)
  const marker = `<!-- ollama/ollama-action:${key} -->`
  for (let page = 1; ; page++) {
    const reviews = await github(path + '/reviews?per_page=100&page=' + page)
    for (const previous of reviews) {
      if (previous.commit_id !== sha || previous.user?.login !== 'github-actions[bot]') continue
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
  const files = await github(path + '/files?per_page=100')
  if (!await current()) return 'stale'
  if (files.length !== pr.changed_files) throw new Error('GitHub returned an incomplete file list.')
  const { text, locations } = buildDiff(files)
  if (!text) return 'skipped'

  const comments = parseComments(await review({ ...config, diff: text }), locations)
  if (!await current()) return 'stale'
  const message = body => marker + '\n\n' + logo + ' ' + body
  if (comments.length) {
    await github(path + '/reviews', {
      commit_id: sha,
      event: 'COMMENT',
      body: '',
      comments: comments.map(c => ({ ...c, body: message(c.body) })),
    })
  } else if (env.COMMENT_ON_CLEAN !== 'false') {
    await github(path + '/reviews', {
      commit_id: sha,
      event: 'COMMENT',
      body: message(security ? 'No security issues found. 👍' : 'Looks good to me 👍'),
    })
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const title = security ? 'Ollama security review' : 'Ollama review'
    const count = comments.length
    const result = count ? count + (count === 1 ? ' comment' : ' comments') : 'No findings'
    await appendFile(env.GITHUB_STEP_SUMMARY,
      `**${title}** for #${number} · \`${config.model}\` · ${result}\n`)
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
