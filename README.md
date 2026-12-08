# bb-pr-reviewer

A [bb](https://getbb.app) plugin that reviews GitHub pull requests against a scored rubric and gates merging on the result. Each review is a bb thread run by a model chosen to differ from the one that wrote the pull request. Reviews and checks post as a GitHub App, never as a person.

The design is in [SPEC.md](SPEC.md). Day-to-day operation is in [skills/pr-reviewer/SKILL.md](skills/pr-reviewer/SKILL.md), which bb also loads into agent threads.

## How it works

1. GitHub sends `pull_request`, `issue_comment` and `pull_request_review` webhooks to the plugin. Every delivery must carry a valid `X-Hub-Signature-256`; anything else gets a 401.
2. For a push to an open, non-draft pull request from a branch in the repository, the plugin posts an in-progress `bb-review` check on the head commit and stops any review of an older head.
3. It counts `Co-Authored-By` trailers over the pull request's commits to pick the reviewer provider and model.
4. It fetches the head commit with an App installation token, creates a detached git worktree at that commit, and starts a bb thread there. The prompt carries the rubric and rulebook from the default branch, and the pull request's existing review threads: an index of every thread, then as much full text as fits, so the reviewer does not re-file a finding that already has a thread.
5. The thread calls the `submit_pr_review` tool with scores and findings. The plugin validates them, computes the verdict, posts a pull request review with inline comments, and completes the check on the same commit.

A `/review` comment from the pull request author, a CODEOWNERS user, or a user in the `reviewCommandUsers` setting reruns the review on the current head. A `/review` that does not run gets a reply on the pull request saying why.

When a person with write access approves the current head, the bot stops any review still running, approves too, and passes the check. Turn this off with `bb plugin config pr-reviewer set mirrorHumanApproval false`.

## Requirements

- bb 0.51 or later, with the target repository's project checkout on the bb server.
- `git` on the bb server. `git-lfs` is not needed: reviewer worktrees keep LFS pointers.
- A GitHub App installed on the target repository:
  - Permissions: Pull requests (read and write), Checks (read and write), Contents (read), Metadata (read).
  - Events: Pull request, Issue comment, Pull request review.
  - Webhook URL: `https://<public host>/api/v1/plugins/pr-reviewer/http/webhook`, with a webhook secret.
- In the target repository's default branch: a rubric at `.github/review-rubric.md` (see the Rubric section of the spec). Without it every review fails.

## Install

```sh
bb plugin install git:https://github.com/atxlan/bb-pr-reviewer.git@main
bb plugin config pr-reviewer set appId <app id>
bb plugin config pr-reviewer set privateKey "$(base64 -w0 < app.pem)"
bb plugin config pr-reviewer set webhookSecret <secret>
bb plugin config pr-reviewer set repos '{"atxlan/viber-survivors": "proj_..."}'
bb pr-reviewer doctor
```

Expose only the webhook path to the internet. With Tailscale Funnel:

```sh
tailscale funnel --bg --set-path /api/v1/plugins/pr-reviewer/http/webhook \
  http://127.0.0.1:38886/api/v1/plugins/pr-reviewer/http/webhook
```

Then, in the target repository's ruleset, require the `bb-review` status check with the App as its source.

### Prompt budgets for existing review threads

| Setting | Default | Limits |
| --- | --- | --- |
| `threadIndexChars` | 12000 | The one-line-per-thread index. Every thread is listed unless it overflows; then the oldest resolved entries go first. |
| `threadBodyChars` | 20000 | Full thread text, open threads first, newest first. |
| `threadCommentChars` | 1500 | Any one comment in that full text. |

```sh
bb plugin config pr-reviewer set threadIndexChars 20000
```

## Cloning a private target repository

The App clones private repositories itself with [scripts/git-credential-github-app](scripts/git-credential-github-app), a git credential helper that mints an installation token on each call. See "Repo access" in the spec. The plugin does not use that script for its own fetches; it mints tokens in-process from its settings.

## Development

```sh
npm install
npm test            # vitest
npm run typecheck
bb plugin build     # writes dist/
```

| Path | Contents |
| --- | --- |
| `server.ts` | Plugin entry: settings, webhook route, agent tool, events, schedule, CLI. |
| `src/reviewer.ts` | The review lifecycle, with every dependency injected. |
| `src/github.ts` | App JWT, installation tokens, REST calls, review threads over GraphQL. |
| `src/webhook.ts` | Signature verification and event filtering. |
| `src/authorship.ts` | Trailer classification and reviewer selection. |
| `src/verdict.ts` | Result schema, verdict rule, review body. |
| `src/diff.ts` | Which lines accept inline comments. |
| `src/prompt.ts` | Reviewer prompt. |
| `src/git.ts` | Fetch and worktree commands. |
| `src/store.ts` | Review records in the plugin's SQLite database. |

## Limits

- The reviewer thread and the plugin run as the same OS user, so the thread's lack of GitHub credentials is a convention enforced by the prompt and the thread sandbox, not by OS isolation.
- CODEOWNERS teams (`@org/team`) are not expanded for `/review`; only individually listed users count.
- Pull requests with more than 250 commits are classified from the first 250 (a GitHub API limit).
- Fork pull requests are never reviewed, so a required `bb-review` check blocks them until an admin bypasses.
