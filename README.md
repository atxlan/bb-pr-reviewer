# bb-pr-reviewer

A [bb](https://getbb.app) plugin that reviews GitHub pull requests against a scored rubric and gates merging on the result. Each review is a bb thread run by a model chosen to differ from the one that wrote the pull request. Reviews and checks post as a GitHub App, never as a person.

The design is in [SPEC.md](SPEC.md). Day-to-day operation is in [skills/pr-reviewer/SKILL.md](skills/pr-reviewer/SKILL.md), which bb also loads into agent threads.

## How it works

1. GitHub sends `pull_request`, `issue_comment` and `pull_request_review` webhooks to the plugin. Every delivery must carry a valid `X-Hub-Signature-256`; anything else gets a 401.
2. For a push to an open, non-draft pull request from a branch in the repository, the plugin posts an in-progress `bb-review` check on the head commit and stops any review of an older head.
3. It counts `Co-Authored-By` trailers over the pull request's commits to pick the reviewer provider and model.
4. It fetches the head commit with an App installation token, creates a detached git worktree at that commit, and starts a bb thread there. The prompt carries the rubric and rulebook from the default branch and the pull request's findings ledger.
5. The thread calls the `submit_pr_review` tool. The plugin validates the result, updates the ledger, computes the verdict, posts a pull request review with inline comments for new findings, and completes the check on the same commit.

### Converging review

The bot reviews a pull request once, then only verifies that review:

- **Full review** on `opened`, `reopened`, `ready_for_review`, an authorized `/review`, or `bb pr-reviewer review`. The reviewer also sees the existing review threads (an index of every thread, then as much full text as fits). It also gets the titles of other recent pull requests (newest 50 open, newest 50 merged at or after 7 days before this one opened), so a rulebook can ask it to flag duplicated work without giving it GitHub access. Its findings go through a **skeptic pass** in the same thread (`submit_skeptic_pass`): each one is dropped only if it is on the rulebook's "Do not flag" list, about code the PR does not change, a misread, or a duplicate, and one with an unlikely trigger or a small impact can be downgraded to low, which never blocks. The survivors are posted with stable ids (`R1`, `R2`, …) and saved in the **ledger** with the reviewed commit.
- **Verify-only round** on each later push. The reviewer gets the ledger and `git diff <reviewed-sha>..HEAD`, marks each open item fixed or still open, and rules on disputes. A new finding (including a regression of a fixed item, with `sameAs`) is kept only if it is high or medium and on a line the push added that the PR itself adds; it goes through the skeptic pass first. A high or medium item also counts as fixed when its fix leaves only something that would be low on its own. A force-push or rebase that drops the reviewed commit gets a full review instead.
- **Existing PRs:** the first ledger-backed review must carry each of the bot's open pre-ledger findings into the ledger (`carriedFrom`) or say why it no longer applies.
- **Verdict:** request changes only while a high or medium item is open. Lows are comments and never block. The rubric scores are shown for information. The prompt states this rule itself and says it overrides the rubric, so an older rubric cannot change it.
- **Disputes:** the author, a CODEOWNERS user, a `reviewCommandUsers` user, or a bot listed in `disputeBots` (e.g. the agent that opens the pull requests; it can dispute but not run `/review`) replies on a finding's thread with a line starting `dispute:` and the reason; an unlikely trigger or a small impact is a valid one. Other replies are discussion only; the review body explains the syntax while items block. The next review rules on it once: upheld (stays open), dropped (closed and never raised again), or a tie (high and medium stay, low goes).
- **Resolving threads:** when a review marks an item fixed or drops it on a dispute, the bot resolves that finding's thread.
- **Round limit:** after `maxReviewRounds` change requests in a row (default 3: the full review plus two verify rounds), the bot labels the PR `needs-human`, requests `humanReviewers`, and stops reviewing pushes. An authorized `/review` or a human approval resets it and removes the label.

The ledger lives in the plugin's SQLite database, so it survives restarts. See "Converging review" in the spec.

A `/review` comment from the pull request author, a CODEOWNERS user, or a user in the `reviewCommandUsers` setting runs a full review of the current head. A `/review` that does not run gets a reply on the pull request saying why.

When a person with write access approves the current head, the bot stops any review still running, approves too, and passes the check. Turn this off with `bb plugin config pr-reviewer set mirrorHumanApproval false`.

## Requirements

- bb 0.51 or later, with the target repository's project checkout on the bb server.
- `git` on the bb server. `git-lfs` is not needed: reviewer worktrees keep LFS pointers.
- A GitHub App installed on the target repository:
  - Permissions: Pull requests (read and write), Checks (read and write), Contents (read), Metadata (read). Pull requests (write) also covers adding, removing and creating the `needs-human` label; Issues (write) is not needed.
  - Events: Pull request, Issue comment, Pull request review.
  - Webhook URL: `https://<public host>/api/v1/plugins/pr-reviewer/http/webhook`, with a webhook secret.
- In the target repository's default branch: a rubric at `.github/review-rubric.md` (see the Rubric section of the spec). Without it every review fails. It should say that the bot requests changes only while a high or medium finding is open and that lows never block, matching the verdict rule.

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
| `src/verdict.ts` | Result and skeptic schemas, verdict rule, review body. |
| `src/ledger.ts` | Findings ledger: mode choice, disputes, applying a review's result. |
| `src/diff.ts` | Which lines accept inline comments. |
| `src/prompt.ts` | Reviewer prompt. |
| `src/git.ts` | Fetch and worktree commands. |
| `src/store.ts` | Review records and ledgers in the plugin's SQLite database. |

## Limits

- The reviewer thread and the plugin run as the same OS user, so the thread's lack of GitHub credentials is a convention enforced by the prompt and the thread sandbox, not by OS isolation.
- CODEOWNERS teams (`@org/team`) are not expanded for `/review`; only individually listed users count.
- Pull requests with more than 250 commits are classified from the first 250 (a GitHub API limit).
- Fork pull requests are never reviewed, so a required `bb-review` check blocks them until an admin bypasses.
- Findings that cannot be attached to a diff line appear only in the review body, so they have no thread to dispute on.
- A disputed item is ruled on at the next review, which needs a push or a `/review`; replying alone does not start one.
