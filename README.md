# Blasto bugs and feature requests

Welcome! Use this tracker to report a problem or suggest an improvement to any Blasto product. For guides and examples, visit the [Blasto docs](https://blasto.dev).

[Report a bug](https://github.com/blastoinc/bugs/issues/new?template=bug_report.yml) |
[Request a feature](https://github.com/blastoinc/bugs/issues/new?template=feature_request.yml)

Before opening an issue, [search existing reports](https://github.com/blastoinc/bugs/issues?q=is%3Aissue). If someone has reported the same thing, add any new details to their issue.

**Everything you post here is public.** Remove passwords, tokens, personal information, and private project details from text, screenshots, and logs.

## Report a bug

Choose the affected product and severity. If you are unsure which repository to pick, select **Other** and tell us where you saw the problem.

1. Give the report a short, specific title, such as "Saving a draft clears the title".
2. List the steps we can follow to reproduce it.
3. Explain what you expected and what actually happened.

The app version, operating system, browser, a screenshot, or a short log can help us reproduce the issue. You can drag images into the form or paste links.

## Request a feature

Choose the product you want to improve. Describe the problem in plain English and tell us what you want to be able to do. Include a few checks that would show the change works. For example, "After I refresh the page, my draft still has its title and text."

You can also upload a mockup, paste a screenshot, or link to a useful example.

## What happens next

The forms add the initial labels. Maintainers review the issue and may ask for more details in a comment. You can follow the conversation on your issue.

| Label | Meaning |
| --- | --- |
| `triage` | The issue is waiting for an initial review. |
| `bug` | The report describes something that went wrong. |
| `feature-request` | The issue proposes an improvement. |
| `confirmed` | A maintainer has reviewed the report and marked it ready for follow-up. |
| `build-pr` | A maintainer has requested a pull request for the feature. |

Filing an issue does not automatically start work. Confirmation does not guarantee a release date.

## Run an agent in your own repository

The standalone runner uses the open-source Blasto language and the compiled WASI program in this repository. It has no Blasto Core dependency. Node 22 handles files and commands. You only need the Blasto compiler to rebuild the program or run Blasto checks.

Clone this repository alongside your project, then run the CLI from your project directory. Use a POSIX shell and install and authenticate your chosen agent first. For GitHub lookups, install and authenticate `gh` too.

```sh
git clone https://github.com/blastoinc/bugs.git ../bugs
runner=../bugs/scripts/oss_runner.mjs
node "$runner" --help
node "$runner" --issue 42 --repo owner/project --dry-run
```

You can also use a local file, a GitHub issues event, or JSON from `gh issue view --json number,title,body,state,url,labels`. The default input is `GITHUB_EVENT_PATH`. To try a local report, save this as `../draft.json`.

```json
{
  "kind": "bug",
  "title": "Saving a draft clears the title",
  "severity": "High",
  "steps": ["Enter a title", "Save and reload"],
  "expected": "The title remains",
  "actual": "The title is empty"
}
```

```sh
node "$runner" --input ../draft.json --dry-run
```

A local preview displays the prompt, branch, PR text and planned steps. Keep reports free of credentials. Command strings and child output are suppressed. A preview with `--issue` still reads the issue via `gh`.

Choose one command for a live run. The agent reads the brief on stdin unless the command includes the unquoted placeholder `{prompt_file}`. Replace the verification command with your project's tests.

```sh
# Codex CLI
node "$runner" --input ../draft.json --agent-cmd 'codex exec --sandbox workspace-write -' --verify-cmd 'npm test'

# Claude Code
node "$runner" --input ../draft.json --agent-cmd 'claude -p --allowedTools "Read,Edit,Write"' --verify-cmd 'npm test'

# Custom CLI using a temporary file and environment configuration
BLASTO_AGENT_CMD='my-agent --brief {prompt_file}' BLASTO_VERIFY_CMD='make test' \
  node "$runner" --issue 42 --workdir . --open-pr
```

- GitHub issues need a current `confirmed` or `build-pr` label. Local reports can use `kind` or a label of `bug` or `feature-request`. For a numbered or linked local report, set `kind` to distinguish it from a GitHub issue. Local reports can also include `summary`, Markdown `body`, `labels`, `state`, `url` and `number`.
- A supplied state must be open. The labels `wontfix`, `duplicate`, `invalid` and `spam` block work. `--force` overrides these checks, including state. Valid JSON and a nonblank title are always required.
- `--open-pr` needs a clean checkout, git identity, push access to `origin` and authenticated `gh`. It switches to the proposed branch before work. After successful commands it stages all changes, commits, pushes and creates a PR. Have the agent leave changes uncommitted. Failure stops subsequent steps and leaves local work for review.
- Use trusted command configuration and an isolated checkout with minimal credentials. Issue text is untrusted input to a coding agent. Review reports before approval and review generated changes before merging.

## Drop-in GitHub Action

Save this as `.github/workflows/reports.yml` in the target repository. Start with a preview. Only the caller selects issue triggers. The reusable workflow in this repository runs exclusively via `workflow_call`.

```yaml
name: Preview approved reports
on:
  issues:
    types: [labeled]
permissions:
  contents: read
jobs:
  report:
    if: github.event.label.name == 'confirmed' || github.event.label.name == 'build-pr'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: blastoinc/bugs@main
        with:
          dry-run: "true"
```

Actions logs show the decision and step names only. For live runs install your agent before the action, pass its credentials through step environment secrets, remove `dry-run` and set `agent-cmd` and optionally `verify-cmd`. For example, with a trusted repository script that reads stdin, replace the final step with the following.

```yaml
      - uses: blastoinc/bugs@main
        env:
          AGENT_TOKEN: ${{ secrets.AGENT_TOKEN }}
        with:
          agent-cmd: ./scripts/run-agent
          verify-cmd: npm test
          open-pr: "true"
```

For PR creation grant `contents: write` and `pull-requests: write` and enable Actions PR creation in repository settings. The action uses `GH_TOKEN` or the job token. Pin the action to a reviewed commit for privileged workflows.

The action sets up Node 22 and installs Blasto on Linux x64 after checking the release archive against SHA256SUMS. Set `install-blasto: "false"` to use the bundled WASM without installing the compiler. The default `blasto-version` is `0.8.0`. Override `event-path` (default GitHub event file) or `working-directory` (default `.`) as needed. Paths are relative to the workspace. `force`, `open-pr` and `dry-run` default to `"false"`.

To reuse the whole job, replace the job's `runs-on` and `steps` with `uses: blastoinc/bugs/.github/workflows/oss-runner.yml@main` and pass the same inputs under `with` using YAML booleans. The optional workflow secret `agent-token` is available to your command as `AGENT_TOKEN`.

## Tracker intake bridge

This tracker's existing intake workflow separately forwards approved label events when configured with `BLASTO_INTAKE_TOKEN` and `BLASTO_CORE_URL` or optional `BLASTO_CORE_DEV_URL`. Set `BLASTO_CORE_TARGET` to `prod`, `dev` or `both` when both bases are present. It skips delivery when the token is missing or neither Core URL is set. The standalone runner and action require neither setting.
