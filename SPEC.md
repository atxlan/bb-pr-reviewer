# bb-pr-reviewer spec

A bb plugin that reviews GitHub pull requests against a scored rubric and gates merging on the result. bb is the decider: each review is a bb thread run by a reviewer model chosen to differ from the model that wrote the PR.

First target repo: `atxlan/viber-survivors`. The plugin itself is repo-agnostic.

Status: build-order steps 0 to 7 are implemented in this repo. Steps 8 to 10 (the rubric and Codex hook in viber-survivors, the webhook wiring, and the ruleset cutover) are not done. Where the implementation differs from this text, the README is current.

## Decisions

| Area | Decision |
| --- | --- |
| Host | The plugin runs on the dedicated bb server that sits next to the GitHub Actions runners. |
| Identity | Org-owned GitHub App named `viber-reviewer`, so reviews and checks post as `viber-reviewer[bot]`, never as a person. |
| Ingress | GitHub webhooks reach the plugin through Tailscale Funnel. The plugin verifies the `X-Hub-Signature-256` HMAC on every delivery and rejects anything else. |
| Authority | Required gate. The bot's approval is enough on its own; no second human approval is needed. Humans still click merge. |
| Override | None in the bot. Repo admins use GitHub's branch-protection bypass. |
| Trigger | Immediately on push, in parallel with CI. A `/review` comment reruns it on demand. |
| Depth | A bb thread in a worktree of the PR head. It reads the diff and surrounding code and may run the engine-free tests. It never runs Unity. |
| Rubric | A scored rubric file in the target repo, read from the default branch. |
| Pass rule | Hard blockers plus per-criterion minimum (see Verdict). |
| Code home | This repo holds the plugin. Each target repo holds its own rubric. |

## Flow

1. GitHub sends a `pull_request` event (`opened`, `synchronize`, `reopened`, `ready_for_review`) to the Funnel URL.
2. The plugin verifies the signature, then ignores the event if the PR is a draft or comes from a fork.
3. It posts a pending check run named `bb-review` on the head SHA.
4. If a review for an older head of the same PR is still running, it stops that thread.
5. It picks the reviewer provider and model (see Reviewer selection).
6. It spawns a bb thread in a worktree checked out at the PR head, with a prompt built from the rubric, the rulebook, and the PR metadata.
7. The thread returns structured output: findings, per-criterion scores, and a verdict.
8. The plugin submits a PR review (Approve or Request changes) with inline comments, and completes the `bb-review` check run as success or failure on that same SHA.

A result is only ever posted for the SHA it was computed on. If the head has moved, the result is dropped.

### Re-run command

The bot does not respond to replies on its findings. To have it reconsider, someone comments `/review` on the PR. That reruns the whole review on the current head, and the prompt includes the existing review threads so disputes are taken into account.

Only the PR author, the users listed in the target repo's `CODEOWNERS`, and the users in the `reviewCommandUsers` setting may trigger it. When a `/review` does not run (the commenter is not allowed, the PR is closed or from a fork, or the head is already being reviewed), the bot replies on the PR with the reason and mentions the commenter. A `/review` in a repository missing from the `repos` setting gets no reply.

### Existing review threads

Every review, not only a `/review` rerun, sees the pull request's existing review threads, so it does not re-file a finding that already has one. The plugin fetches them with GraphQL (`pullRequest.reviewThreads`), which groups replies under their root comment and gives each thread's resolved and outdated state.

The prompt carries them in two parts, both fenced as untrusted data:

1. An index with one line per thread, numbered `T1`, `T2`, … oldest first: state (open or resolved, plus outdated), path and line, the root comment's author (or "this bot"), the reply count, and the root comment's first line. The bot's findings start with ``**[severity]** `Section / key` **title**``, so that line identifies the finding. The index always lists every thread unless it exceeds `threadIndexChars`; then the oldest resolved entries are dropped first, then the oldest open ones, and a note says how many were omitted.
2. Full text, filled up to `threadBodyChars` in priority order: open threads before resolved ones, newest first. Each thread shows a header (number, path and line, state, whether this bot started it), its root comment, then its replies in order. When a thread does not fit whole, its latest replies are kept and the earliest dropped, with a note. Each comment is clipped to `threadCommentChars`.

The prompt tells the reviewer not to file a finding that an indexed thread already covers, whether it is open, resolved, disputed or deferred, and to name the thread in the matching criterion's rationale instead. It still weighs disputes on their technical merits.

| Setting | Default | Budget |
| --- | --- | --- |
| `threadIndexChars` | 12,000 | The index. |
| `threadBodyChars` | 20,000 | Full thread text. |
| `threadCommentChars` | 1,500 | Any one comment in the full text. |

### Human approval

With `mirrorHumanApproval` on (the default), when a person approves a pull request the bot approves it too, so the required check goes green. Without this, a failing `bb-review` check would block a human's decision to merge.

The plugin acts on a `pull_request_review` event with action `submitted` and state `approved`, from a user who is not a bot. It only acts when all of these are true:

- the approval is for the pull request's current head commit
- the approver is not the pull request's author
- the approver has write or admin permission on the repository, which is the same bar GitHub uses to count an approval
- the bot has not already approved that commit

When they are, the plugin stops any bot review still running on the pull request, so it cannot overrule the person. It then posts an Approve review and a successful `bb-review` check on that commit, both naming the approver. No reviewer thread runs. The approval resets the round count (see Human escalation), so if `stopAtRoundLimit` had paused push reviews, they resume. A later push is reviewed as usual.

## Reviewer selection

Authorship is measured by commit count over the PR's commits, excluding merge commits. Each commit is classified by its `Co-Authored-By` trailers:

- a trailer naming Claude (`noreply@anthropic.com`): Claude
- a trailer naming Codex: Codex
- anything else: other

| PR commits | Reviewer |
| --- | --- |
| Strict majority Claude | provider `codex`, model `gpt-6.2-astra` |
| Strict majority Codex | provider `claude-code`, model `claude-opus-5-5` |
| Anything else (human, tie, other agent) | provider `claude-code`, model `claude-opus-5-5` |

Provider IDs, model IDs, and the trailer patterns are plugin settings, not constants. The IDs above are what `bb provider models` reported on the original bb server; confirm them on the reviewer server.

### Codex trailer

Claude commits in viber-survivors already carry `Co-Authored-By: Claude ... <noreply@anthropic.com>`. No commit in its history carries a Codex trailer, so without a change Codex work would be classified as "other".

The fix is a `commit-msg` hook in viber-survivors that appends a `Co-Authored-By: Codex` trailer when the commit is made inside a Codex session. How the hook detects a Codex session (which environment variable Codex sets) is not yet known and must be worked out during the build. Detection in the plugin stays purely trailer-based.

## Rubric

The rubric lives in the target repo (proposed path for viber-survivors: `.github/review-rubric.md`) and is always read from the default branch, so a PR cannot weaken its own gate.

Three criteria, each scored 0 to 3:

1. **Correctness + multiplayer.** No logic bugs; authority guards, two-player behaviour, `FixedString` writes, static resets, leaks.
2. **Test adequacy.** Changed logic has matching tests with real edge cases and no fake tests.
3. **Quality + scope.** Hot-path allocations, reinvented helpers, dead weight, over-engineering; the PR does what its description says and nothing unrelated.

Individual findings cite the target repo's existing rulebook (`.github/copilot-instructions.md` in viber-survivors) as `Section / key` and use its high / medium / low severities. The rulebook's "Do not flag" list applies.

## Verdict

- Any high-severity finding: request changes.
- Otherwise: approve only if every criterion scores at least 2.

The review body shows the three scores, the verdict, the reviewer model, and the authorship split that selected it.

## Human escalation

When `maxReviewRounds` reviews in a row (default 3) have requested changes on a pull request, the plugin requests a review from each user in the `humanReviewers` setting and says so in that review's body. An approval resets the count. It happens once per pull request, the PR author is skipped (GitHub does not allow self-review requests), and the bot keeps reviewing later pushes so the check can still pass. Reviews that error or time out are not rounds. An empty `humanReviewers` turns this off.

With `stopAtRoundLimit` on (default off), the bot stops reviewing pushes at that same limit, because agents that answer every review with another push can loop indefinitely. The review that reaches the limit says so. No check run is created for later commits, so the required check stays pending until someone comments `/review`; an approval from that review resets the count and push reviews resume.

## Gate

The target repo's ruleset requires the `bb-review` check, pinned to the App as its source. The PR review is the readable half; the check run is the enforceable half. A required check is needed because any reviewer with write access can satisfy an approvals rule.

State of the `main` ruleset in viber-survivors when this was written:

- 1 approving review required, code-owner review not required. The bot's Approve satisfies this, which is the intended outcome.
- `require_extra_approval_for_unattributed_changes` is on. Its effect on bot approvals has not been checked.
- One user is a bypass actor. That is the only override path.
- GitHub's Copilot code review rule is on.

Changes at cutover: add `bb-review` as a required status check, and remove the Copilot code review rule so there is one reviewer voice.

## GitHub App

Permissions: Pull requests (read and write), Checks (read and write), Contents (read), Metadata (read).
Events: Pull request, Issue comment (for `/review`), Pull request review (for `mirrorHumanApproval`).
Webhook URL: the Funnel URL of the plugin endpoint. Webhook secret and the App private key are stored as plugin secrets.

## Repo access

The App clones private target repos itself, using its Contents read permission. No personal credentials or deploy keys go on the bb server.

How it authenticates:

1. Sign a JWT with the App ID and the App's `.pem` private key.
2. Exchange it at `POST /app/installations/{installation_id}/access_tokens` for an installation token, valid for one hour.
3. Give git that token over HTTPS with the username `x-access-token`.

Because the token expires, git gets it from a credential helper that mints a fresh one on each call. The token is never written into a remote URL or `.git/config`. The helper is [scripts/git-credential-github-app](scripts/git-credential-github-app); it needs `bash`, `openssl` and `curl`, and reads `GH_APP_ID`, `GH_APP_INSTALLATION_ID` and `GH_APP_KEY` (path to the `.pem`) from the environment. It has cloned viber-survivors on the reviewer server.

The installation ID is the number at the end of the URL of the App's installation page in the org settings, or `GET /repos/{owner}/{repo}/installation` with the JWT.

### Bootstrap on the reviewer server

Prerequisites: `git`, `git-lfs`, `openssl`, `curl`, and the `.pem` stored outside any repo with mode 600 (for example `~/.config/viber-reviewer/app.pem`).

```sh
git clone https://github.com/atxlan/bb-pr-reviewer.git ~/src/bb-pr-reviewer

export GH_APP_ID=<app id>
export GH_APP_INSTALLATION_ID=<installation id>
export GH_APP_KEY=~/.config/viber-reviewer/app.pem

git clone \
  -c credential.https://github.com.helper= \
  -c credential.https://github.com.helper="$HOME/src/bb-pr-reviewer/scripts/git-credential-github-app" \
  https://github.com/atxlan/viber-survivors.git ~/src/viber-survivors

bb project create --name bb-pr-reviewer --root ~/src/bb-pr-reviewer
bb project create --name viber-survivors --root ~/src/viber-survivors
```

The empty `helper=` line clears any other credential helper for github.com, so only the App's is used. `git clone -c` saves both settings in the clone's config, so later fetches use the helper too, as long as the three variables are set in the environment that runs git. The plugin sets them for its own git calls from its settings and secrets.

### Git LFS

viber-survivors tracks 254 files in LFS. The installation token works for LFS as well. Reviewer worktrees should skip LFS downloads (`GIT_LFS_SKIP_SMUDGE=1`) to keep checkouts fast, provided the engine-free tests need no LFS files; that has not been confirmed.

## Safety

- The reviewer thread runs PR code (engine-free tests) on the bb host, so only PRs from branches in the repo are reviewed. Fork PRs are ignored.
- The reviewer thread gets no GitHub write credentials. Only the plugin talks to GitHub.
- The Funnel exposes one path. Unsigned or badly signed requests get a 401 and no work is done.
- PR titles, descriptions, and code are untrusted input to the reviewer prompt. The verdict must come from structured output the plugin validates, not from free text.

## Open questions

1. Which environment signal identifies a Codex session for the `commit-msg` hook?
2. Does `require_extra_approval_for_unattributed_changes` interfere with a bot-only approval?
3. Does the Issue comment event need the Issues permission, or is Pull requests enough?
4. Do the engine-free tests need any LFS files, or can reviewer worktrees skip LFS?

## Build order

0. Bootstrap the reviewer server (see Repo access).
1. Scaffold the bb plugin (see the `bb-plugin-authoring` skill on the server).
2. Webhook endpoint with signature verification and event filtering.
3. GitHub App auth (JWT to installation token) and the check-run lifecycle.
4. Authorship classifier and reviewer selection, with unit tests.
5. Thread spawn in a PR-head worktree, structured output schema, cancel-on-new-push.
6. Review and inline-comment posting.
7. `/review` command with the author and code-owner check.
8. In viber-survivors: write `.github/review-rubric.md` and add the Codex `commit-msg` hook.
9. Create the App, wire Funnel, run against a test PR.
10. Cutover: make `bb-review` required and remove the Copilot rule.
