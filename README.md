# Ollama Action

Review pull requests with [Ollama](https://ollama.com).

## Get started

1. [Create an Ollama API key](https://ollama.com/settings/keys) and save it as a [GitHub Actions secret](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets#creating-secrets-for-a-repository) named `OLLAMA_API_KEY`.
2. Copy [ollama.yml](examples/ollama.yml) to `.github/workflows/ollama.yml` and commit it to your default branch.

> [!NOTE]
> Until `v1` is published, replace `@v1` in the examples with `@` followed by the action's full commit SHA.

<details>
<summary>Set up with the GitHub CLI</summary>

After the `v1` release, run this from the root of your repository with the [GitHub CLI](https://cli.github.com/manual/gh_secret_set) installed and signed in.

```sh
test ! -e .github/workflows/ollama.yml &&
  curl -fsSL --create-dirs -o .github/workflows/ollama.yml \
    https://raw.githubusercontent.com/ollama/ollama-action/v1/examples/ollama.yml &&
  gh secret set OLLAMA_API_KEY
```

Paste your key when prompted, then commit the workflow. If the file already exists, the command leaves it and your secret unchanged.

</details>

<details>
<summary>Already have a pull request workflow?</summary>

For automatic reviews, give your job `pull-requests: write` permission and add this step.

```yaml
- uses: ollama/ollama-action@v1
  with:
    ollama_api_key: ${{ secrets.OLLAMA_API_KEY }}
```

</details>

## How reviews work

The [starter workflow](examples/ollama.yml) reviews pull requests when you open or reopen them, mark them ready for review, or push new commits. A new push cancels the previous code review if it's still running.

Ollama leaves inline comments without blocking the merge. If it finds nothing, you'll see **No findings** in the Actions summary.

If you have write access, you can post either comment on a PR. PRs from forks are reviewed only on request.

| Comment | Action |
| --- | --- |
| `@ollama review` | Review the current PR. |
| `@ollama security` | Check the current PR for security and privacy issues. |

## Customize your reviews

Automatic reviews and `@ollama review` check for bugs and regressions by default. Use `model` to choose a [cloud model](https://ollama.com/search?c=cloud) and `prompt` to change what Ollama looks for.

`@ollama security` always uses [GLM-5.4](https://ollama.com/library/glm-5.4) with the prompt below. To run it automatically alongside the code review, add this step to the starter workflow.

```yaml
- name: Security review
  if: github.event_name == 'pull_request'
  uses: ollama/ollama-action@v1
  with:
    ollama_api_key: ${{ secrets.OLLAMA_API_KEY }}
    model: glm-5.4
    prompt: |
      Report only security and privacy issues introduced by this change.
      Check permissions, isolation between users, and private data in logs or responses.
```

If you only need one way to start reviews, use [automatic reviews only](examples/review.yml) or [reviews by comment only](examples/on-demand.yml).

## What does Ollama see?

The action sends the diff, filenames, and review instructions to [Ollama Cloud](https://docs.ollama.com/cloud). It doesn't check out or run your code.

<details>
<summary>Review limits and action status</summary>

The action skips drafts, bot-authored pull requests, binary files, and metadata-only changes. To skip automatic reviews on new commits, remove `synchronize` from [ollama.yml](examples/ollama.yml).

The step fails if GitHub returns an incomplete patch, the pull request exceeds 100 files or 60,000 bytes of annotated diff, or the model returns an invalid response.

| `status` output | Meaning |
| --- | --- |
| `posted` | Ollama left a review. |
| `clean` | Ollama found no issues to report. |
| `skipped` | The request wasn't eligible or there were no text changes to review. |
| `stale` | The PR changed before the action could post. |
| `already-reviewed` | The same model and prompt already produced comments on this commit. |

</details>

<details>
<summary>Contributing</summary>

Run the tests with Node.js 24. They simulate GitHub and Ollama, so you don't need an API key.

```sh
npm ci --ignore-scripts
npm test
```

</details>
