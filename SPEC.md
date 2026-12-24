# bb-pr-reviewer spec

A bb plugin that reviews GitHub pull requests against a scored rubric and gates merging on the result. bb is the decider: each review is a bb thread run by a reviewer model chosen to differ from the model that wrote the PR.

First target repo: `atxlan/viber-survivors`. The plugin itself is repo-agnostic.

Status: build-order steps 0 to 7 are implemented in this repo, plus the converging review (ledger, verify-only rounds, skeptic pass, disputes, round limit). Steps 8 to 10 (the rubric and Codex hook in viber-survivors, the webhook wiring, and the ruleset cutover) are not done. Where the implementation differs from this text, the README is current.

## Decisions

| Area | Decision |
| --- | --- |
| Host | The plugin runs on the dedicated bb server that sits next to the GitHub Actions runners. |
| Identity | Org-owned GitHub App named `viber-reviewer`, so reviews and checks post as `viber-reviewer[bot]`, never as a person. |
| Ingress | GitHub webhooks reach the plugin through Tailscale Funnel. The plugin verifies the `X-Hub-Signature-256` HMAC on every delivery and rejects anything else. |
| Authority | Required gate. The bot's approval is enough on its own; no second human approval is needed. Humans still click merge. |
| Override | None in the bot. Repo admins use GitHub's branch-protection bypass. |
| Trigger | Immediately on push, in parallel with CI. Opening a PR (or marking it ready) gets a full review; later pushes get verify-only rounds (see Converging review). A `/review` comment runs a full review on demand. |
| Depth | A bb thread in a worktree of the PR head. It reads the diff and surrounding code and may run the engine-free tests. It never runs Unity. |
| Rubric | A scored rubric file in the target repo, read from the default branch. |
| Pass rule | Request changes only while a high or medium finding is open in the ledger (see Verdict). |
| Code home | This repo holds the plugin. Each target repo holds its own rubric. |

## Flow

1. GitHub sends a `pull_request` event (`opened`, `synchronize`, `reopened`, `ready_for_review`) to the Funnel URL.
2. The plugin verifies the signature, then ignores the event if the PR is a draft or comes from a fork.
3. It posts a pending check run named `bb-review` on the head SHA.
4. If a review for an older head of the same PR is still running, it stops that thread.
5. It picks the reviewer provider and model (see Reviewer selection), and the mode: a full review or a verify-only round (see Converging review).
6. It spawns a bb thread in a worktree checked out at the PR head, with a prompt built from the rubric, the rulebook, the PR metadata and the PR's findings ledger. A full review's prompt also lists other pull requests, titles only and fenced as untrusted data: the newest 50 open, and the newest 50 merged in the 7 days before this one was opened or since, found among the 100 most recently updated closed pull requests (so a burst of closes or comments on old pull requests can hide some). The rulebook can use them for checks such as duplicated work; the reviewer still has no GitHub access. If listing them fails, the section is left out and the review goes on.
7. The thread returns structured output: findings, informational per-criterion scores, the status of each open ledger item, and rulings on disputes. Findings first go through a skeptic pass.
8. The plugin updates the ledger, submits a PR review (Approve or Request changes) with inline comments for new findings, and completes the `bb-review` check run as success or failure on that same SHA.

A result is only ever posted for the SHA it was computed on. If the head has moved, the result is dropped.

### Re-run command

A `/review` comment runs a full review of the current head. It sees the ledger, so it neither re-files open items nor raises closed ones again, and it resets the round limit (see Human escalation).

Only the PR author, the users listed in the target repo's `CODEOWNERS`, and the users in the `reviewCommandUsers` setting may trigger it. When a `/review` does not run (the commenter is not allowed, the PR is closed or from a fork, or the head is already being reviewed), the bot replies on the PR with the reason and mentions the commenter. A `/review` in a repository missing from the `repos` setting gets no reply.

### Existing review threads

Every full review, not only a `/review` rerun, sees the pull request's existing review threads, so it does not re-file a finding that already has one. Verify-only rounds do not: the ledger is their list, and disputes reach them separately (see Disputes). The plugin fetches them with GraphQL (`pullRequest.reviewThreads`), which groups replies under their root comment and gives each thread's resolved and outdated state.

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

## Converging review

A review that starts from scratch on every push never converges: each round is a new sample of the same diff and finds something new, often a low-value edge case. So the bot reviews the change once, filters hard, and from then on only checks that list.

### Modes

| Trigger | Mode |
| --- | --- |
| `opened`, `reopened`, `ready_for_review` | Full review. |
| `/review` from an authorized user, `bb pr-reviewer review` | Full review. |
| `synchronize` (new commits) with a ledger whose reviewed commit is in the new head's history | Verify-only round. |
| `synchronize` with no ledger, or after a force-push or rebase that dropped the reviewed commit | Full review. |

**Full review.** The reviewer reads the whole PR diff (`git diff <merge-base>...HEAD`), the existing review threads and the ledger, scores the three criteria, and lists findings. Those go through the skeptic pass, then each surviving finding becomes a ledger item with the next id (`R1`, `R2`, …), shown at the start of its inline comment and in the review body's ledger table. A full review on a PR that already has a ledger also reports the status of each open item and does not re-file items: a finding that repeats one (`sameAs`, or the same rule, path and title) adds nothing, reopens it if it was fixed, and is discarded if the item was dropped on a dispute. The prompt tells the reviewer to submit a reintroduced `fixed` item with `sameAs` (a regression), so only `disputed-dropped` items are suppressed for good.

**First ledger-backed review of an existing PR.** A PR reviewed before this design has no ledger but may have open threads from this bot describing still-valid blockers. The verdict counts only ledger items, so the first full review must account for every such thread (started by the bot, unresolved, no item id): either carry it into the ledger as a finding with `carriedFrom: "T3"` (posted again with an item id, so it can be disputed), or list it in `earlierThreads` as `fixed` or `wrong` with a note. The plugin refuses a submission that leaves one out, and the skeptic cannot dismiss a carried finding as a duplicate of its own thread. Later full reviews are not asked again.

**Verify-only round.** The findings were frozen by the full review. The reviewer gets the ledger and `git diff <reviewed-sha>..HEAD`, says for each open item whether the head fixes it, and rules on disputes. A finding that repeats a `fixed` item (`sameAs`, or the same rule, path and title) reopens it whatever lines it points at, since a regression is often a deleted fix and reopening cannot widen the review. Otherwise it reviews the lines the push added, whether the push broke existing code or added something new (a new file or feature): the plugin discards any new finding that is low, or that does not point at a line the push added (`git diff -U0 <reviewed-sha> <head>`) that the PR's own patch also adds. Context lines in the PR patch do not count, so base-branch code merged in next to a PR edit cannot block the PR; the wider commentable set is still used to place inline comments. Discarded findings are listed by title in the review body, not posted. The prompt keeps the bar at impact: a high or medium item is also `fixed` when its fix leaves only something that would be low on its own, and lines that fix an item are checked for what the fix breaks, not for further edge cases (unless high). A fixed low item that returns as high or medium reopens with the new severity and explanation. Open lows (including upheld disputes) can also become blocking when the repeat passes the normal line filter. The review body shows the new explanation and, in full reviews, any low leftovers of fixed blockers. A low finding that repeats a fixed high or medium item is such a leftover and does not reopen it. New findings go through the skeptic pass too. No scores are needed.

After either mode the ledger's `reviewed-sha` moves to the head that was reviewed.

### Ledger

Per PR, the ledger holds `reviewed-sha`, the next item number, and every item: id, severity, rulebook clause, title, body, path and line, and status.

| Status | Meaning | Blocks? |
| --- | --- | --- |
| `open` | Raised and not yet fixed. | When high or medium. |
| `fixed` | A later round found it fixed. A full review that finds it again reopens it. | No. |
| `disputed-upheld` | Disputed and upheld. Still open; never ruled on again. | When high or medium. |
| `disputed-dropped` | Disputed and dropped. Closed for good: never raised again, in any mode. | No. |

The ledger lives in the plugin's SQLite database (`ledgers` table, keyed by repository and PR number), next to the review records, so it survives plugin restarts and redeploys. It is not mirrored into a PR comment: a comment can be edited by anyone with write access, including the author under review, while the plugin's own store can only be changed by the plugin. The review body renders the ledger as a table on every round, which is the human-readable copy. The ledger is saved as *pending* before the review is posted, with the previous ledger alongside, so an item id is never handed out twice; it is confirmed once GitHub accepts the review and restored if GitHub refuses it. Every posted review body carries a hidden `<!-- bb-review:<id> -->` marker. If the plugin restarts mid-post, the next review that reads the ledger finds it pending and asks GitHub: if a review by the bot on that commit carries the marker, the ledger is confirmed; otherwise it rolls back to the previous one, so a `reviewed-sha` whose findings never reached the author is never used as a verify baseline. If GitHub cannot be asked, the review fails.

Losing the database means the next push gets a full review and starts a new ledger; it never means a pass.

### Skeptic pass

Before a review's findings are posted, in a full review or a verify-only round, the reviewer tries to dismiss each one. It is a second structured step in the same reviewer thread: `submit_pr_review` stores the draft and answers with the skeptic instructions and the numbered draft list; the thread then calls `submit_skeptic_pass` with the findings it dismisses. A dismissal must name one of four reasons, enforced by the tool schema: `do-not-flag` (the rulebook's "Do not flag" list), `unchanged-code` (code the PR does not change, unless the change breaks it), `misread`, or `duplicate` (of another draft finding or an open ledger item). "Not worth it" is not one of them, so it never drops a finding. Instead, the same call can downgrade a high or medium finding to low (`downgrades`) when its trigger is unlikely in real use or its impact is small (for a high, the trigger must be contrived, not just rare). A full review still posts it, with the explanation, and it does not block; a verify-only round discards it like any new low. A dismissed duplicate that repeats a `fixed` item still reopens that item, so the skeptic cannot hide a regression. Dismissed findings are listed, collapsed, in the review body. A review with no findings skips the step.

Why the same thread rather than a second one: the reviewer already has the diff and the surrounding code loaded, which is what checking "unchanged code" or "misread" needs, and the review keeps one lifecycle (one thread, one timeout, one supersede, one nudge). A second thread would double the cost and the failure modes for a filter whose rules are mechanical. The independence a fresh thread would add comes instead from the role switch and from the closed list of reasons. A thread that stops after its draft is nudged once to finish the skeptic pass; if it stops again the review fails, so a draft is never posted unfiltered.

### Disputes

The PR author, a CODEOWNERS user, or a `reviewCommandUsers` user (the people who may run `/review`) disputes an item by replying on its thread with a line starting `dispute:` followed by the reason. So do bot accounts listed in the `disputeBots` setting, such as the agent that opens the pull requests (its replies on these threads are then also discussion context); they may dispute but never run `/review`, so they can't reset the round limit, and this bot's own login never counts. Replies from other bots and from anyone else are ignored. Only threads this bot started count, and the item is identified by the id its root comment starts with.

The next review (a verify-only round on the next push, or a full review on `/review`) gets each open, never-ruled item's first qualifying dispute, fenced as untrusted text, and rules on it once:

- `upheld`: the item stays open as `disputed-upheld`. Later disputes of it are ignored.
- `dropped`: the item becomes `disputed-dropped` and is never raised again.
- `tie`: the plugin keeps a high or medium item (upheld) and drops a low one.

Only a strong reason drops an item: a "Do not flag" clause, code the PR does not change, a misread, a duplicate, or an unlikely trigger or small impact that the rulebook's severities rate low. The plugin ignores a ruling on an item that had no pending dispute when the review started, so a reviewer cannot drop items on its own.

A reply without the `dispute:` prefix (or from someone who may not dispute) is discussion: full reviews see it in the review threads, and verify-only rounds get the latest replies on each open item as context. It never drops an item. While blocking items are open, the review body says how to dispute (`dispute: <reason>`) and that other replies are read as discussion, so agents or people using an older workflow learn the syntax from the review itself. Findings in the review body (not attached to a diff line) have no thread and cannot be disputed.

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

Three criteria, each scored 0 to 3 in a full review. The scores are shown for information; the verdict comes from the findings' severities (see Verdict).

1. **Correctness + multiplayer.** No logic bugs; authority guards, two-player behaviour, `FixedString` writes, static resets, leaks.
2. **Test adequacy.** Changed logic has matching tests with real edge cases and no fake tests.
3. **Quality + scope.** Hot-path allocations, reinvented helpers, dead weight, over-engineering; the PR does what its description says and nothing unrelated.

Individual findings cite the target repo's existing rulebook (`.github/copilot-instructions.md` in viber-survivors) as `Section / key` and use its high / medium / low severities. The rulebook's "Do not flag" list applies.

## Verdict

- Request changes while the ledger has an open (`open` or `disputed-upheld`) high or medium item.
- Otherwise approve. Low items stay as non-blocking comments, and the check passes with them open.

The verdict is computed from the ledger after the review's results are applied, never from the model's free text. The three rubric scores are informational: a full review must supply them and the body shows them, but they do not decide the verdict. The review body shows the verdict, the mode, the ledger table, the reviewer model, and the authorship split that selected it.

The rule is carried by the plugin's own prompt, in a section placed before the rubric that says it overrides any pass rule, re-review rule or dispute rule in the rubric or rulebook. The rubric still defines what to look for, scoring, severities and the "Do not flag" list. So the plugin can be deployed before the target repository updates its rubric; the rubric should still be updated ("requests changes only while a high or medium finding is open; lows never block") so the two do not disagree.

## Human escalation

One mechanism, the round count, drives every escalation: the number of posted reviews in a row that requested changes. Any approval resets it (the bot's own, or a mirrored human approval), and so does an accepted `/review` (the count starts again at that review). Reviews that error, time out or are superseded are not rounds.

When a review that requests changes brings the count to `maxReviewRounds` (default 3: the full review plus two verify-only rounds with blocking items still open), the plugin:

- adds the `needs-human` label to the PR (GitHub creates the label if the repository lacks it);
- requests a review from each user in `humanReviewers`, once per pull request (the PR author is skipped, since GitHub does not allow self-review requests; an empty setting skips this step);
- with `stopAtRoundLimit` on (now the default), stops reviewing pushes, because agents that answer every review with another push can loop indefinitely;
- says all of this in that review's body.

While stopped, no check run is created for later commits, so the required check stays pending. An authorized `/review` or a human approval resets the count, removes the `needs-human` label, and lets push reviews resume. The bot's own approval also removes the label. Reopening a PR or marking it ready again runs a full review even while stopped, but it does not reset the count. With `stopAtRoundLimit` off the bot keeps verifying pushes past the limit, and only a newly requested human reviewer is announced again.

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

The `needs-human` label needs no extra permission. Adding and removing a label on a PR (`POST`/`DELETE /repos/{owner}/{repo}/issues/{number}/labels`) and creating a missing label (`POST /repos/{owner}/{repo}/labels`) accept either Issues (write) or Pull requests (write), per GitHub's "Permissions required for GitHub Apps" data; Pull requests (write) is already granted. Disputes are read from the review threads the plugin already fetches over GraphQL, so they need no new permission or webhook event either.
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
