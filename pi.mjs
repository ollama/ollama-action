import childProcess from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The harness receives a review prompt and a patch, and returns the final text.
// It has no GitHub credentials, checkout, tools, or persistent session.
export async function runPi({ host, model, apiKey, prompt, diff }) {
  const dir = await mkdtemp(join(tmpdir(), 'ollama-review-'))
  try {
    const ollama = {
      baseUrl: host + '/v1',
      api: 'openai-completions',
      apiKey: '$OLLAMA_API_KEY',
      compat: { supportsStore: false },
      models: [{ id: model }],
    }
    await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { ollama } }))
    await writeFile(join(dir, 'settings.json'), JSON.stringify({
      // Let GitHub limit the job duration. A batch can keep streaming while it makes progress.
      httpIdleTimeoutMs: 15 * 60_000,
      retry: { enabled: false }, compaction: { enabled: false },
    }))

    const args = [
      '--print', '--provider', 'ollama', '--model', model, '--system-prompt', prompt,
      '--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-prompt-templates',
      '--extension', join(import.meta.dirname, 'ollama-request.mjs'),
      '--no-context-files', '--no-approve', '--offline',
    ]
    const options = {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, OLLAMA_API_KEY: apiKey },
    }
    return await new Promise((resolve, reject) => {
      const child = childProcess.execFile(join(import.meta.dirname, 'node_modules/.bin/pi'), args, options,
        (error, stdout, stderr) => {
          // Pi errors can include source text. Only report known failure categories.
          if (!error) return resolve(stdout)
          if (/request timed out|UND_ERR_(HEADERS|BODY)_TIMEOUT/i.test(stderr)) {
            return reject(new Error('Timed out waiting for data from Ollama. No review posted.'))
          }
          if (/truncated/i.test(stderr)) return reject(new Error('Ollama returned an incomplete review. No comments posted.'))
          reject(new Error('Pi could not finish the review. Check Ollama connectivity, model, and credentials.'))
        })
      child.stdin.on('error', () => reject(new Error('Could not pass the diff to Pi.')))
      child.stdin.end(diff)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
