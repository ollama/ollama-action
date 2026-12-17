# Ollama Action

Review pull requests for bugs and regressions with [Ollama](https://ollama.com).

## Get started

[Create an Ollama API key](https://ollama.com/settings/keys) for this repository and save it as a [GitHub Actions secret](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets#creating-secrets-for-a-repository) named `OLLAMA_API_KEY`.

With the [GitHub CLI](https://cli.github.com/manual/gh_secret_set), run this in your repository and paste the key when prompted.

```sh
gh secret set OLLAMA_API_KEY
```

In an existing `pull_request` workflow, add this step to a dedicated job with `pull-requests: write` permission. Keep the job separate from steps that run PR code.

```yaml
- uses: ollama/ollama-action@6b81f22d17f1c97ea774f0e5936443237da04510
  with:
    ollama_api_key: ${{ secrets.OLLAMA_API_KEY }}
```

### Full workflow

For automatic reviews and both comment commands, save [this workflow](examples/ollama.yml) as `.github/workflows/ollama.yml` on your default branch.

```yaml
name: Ollama review

on:
  pull_request:
    types: [opened, reopened, ready_for_review, synchronize]
  issue_comment:
    types: [created]

permissions:
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: ollama/ollama-action@6b81f22d17f1c97ea774f0e5936443237da04510
        with:
          ollama_api_key: ${{ secrets.OLLAMA_API_KEY }}
```

## How reviews work

The starter workflow runs one code review when you open or reopen a PR, mark it ready for review, or push new commits.

Ollama comments directly on the lines it flags. If it finds no issues, it leaves a friendly “Looks good to me 👍” comment. This doesn't count as a GitHub approval.

Anyone with write access can request a review in a PR comment. Security reviews and reviews of PRs from forks run only on request.

| Comment | Action |
| --- | --- |
| `@ollama review` | Review the current PR. |
| `@ollama security` | Check for security and privacy issues with [GLM-5.4](https://ollama.com/library/glm-5.4). |

GitHub starts a job for every new issue or PR comment. Ollama ignores unrelated comments. To use just one trigger, choose [automatic reviews only](examples/review.yml) or [reviews by comment only](examples/on-demand.yml).

## Customize reviews

Set [`model`](https://ollama.com/search?c=cloud) or `prompt` under `with` to customize automatic reviews and `@ollama review`. Set `comment_on_clean: false` to stay quiet when there are no findings.

<details>
<summary>Run security reviews automatically</summary>

Replace the original step with this one to use the same model and prompt as `@ollama security`.

```yaml
- uses: ollama/ollama-action@6b81f22d17f1c97ea774f0e5936443237da04510
  with:
    ollama_api_key: ${{ secrets.OLLAMA_API_KEY }}
    model: glm-5.4
    prompt: |
      Report only security and privacy issues introduced by this change.
      Check permissions, isolation between users, and private data in logs or responses.
```

To run [both reviews](examples/review-and-security.yml), use the combined workflow. It posts one thumbs-up when both reviews are clean.

</details>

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
| `already-reviewed` | The same model and prompt already posted a review on this commit. |

</details>

<details>
<summary>Contributing</summary>

Run the tests with Node.js 24. They simulate GitHub and Ollama, so you don't need an API key.

```sh
npm ci --ignore-scripts
npm test
```

</details>
