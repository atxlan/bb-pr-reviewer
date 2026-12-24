---
name: pr-reviewer
description: Operate the PR Reviewer plugin, which reviews GitHub pull requests with a bb thread and gates merging through the bb-review check. Use to see why a review passed, failed or never ran, to rerun one, to check the GitHub App setup, or to change which repositories and reviewer models it uses.
---

# PR Reviewer

The plugin receives GitHub webhooks, starts a bb thread in a worktree of the
pull request head, and posts the thread's result as a pull request review and a
`bb-review` check run, both as the GitHub App. Design: `SPEC.md` in
https://github.com/atxlan/bb-pr-reviewer.

## Commands

| Command | Effect |
| --- | --- |
| `bb pr-reviewer status [--limit N] [--json]` | Recent reviews, newest first: id, time, `repo#pr@sha`, status, trigger, mode (`full` or `verify`), model, thread id, and a detail line. |
| `bb pr-reviewer review <owner/repo> <number>` | Review the pull request's current head now. Works on drafts. Exits 1 when the review is skipped or cannot start, with the reason. |
| `bb pr-reviewer doctor` | Check the App credentials, permissions and events, and each configured repository. Exits 1 on any failure. |
| `bb plugin logs pr-reviewer -n 50` | Why a webhook was ignored or a review failed. |

## Review statuses

| Status | Meaning |
| --- | --- |
| `running` | Check posted; the reviewer thread is starting or working. |
| `submitted` | Result received; posting to GitHub. |
| `posted` | Review and check run posted. The detail is `approve` or `request_changes`. |

A `running` review whose thread has sent its draft is waiting for the skeptic
pass; `bb pr-reviewer status --json` shows its `mode` (`full` or `verify`) and
`draft`.
| `failed` | No result. The check failed; the detail says why. |
| `superseded` | A newer commit was pushed; the thread was stopped. |
| `dropped` | The result arrived after the head moved or the pull request closed. |

To read a review's reasoning, open its thread: `bb thread show <thread-id>`.
Finished reviewer threads are archived, not deleted.

## How a review is decided

- A pull request gets one **full review** (on open, reopen, ready for review,
  `/review`, or `bb pr-reviewer review`). Its findings pass a skeptic step in
  the same thread (`submit_skeptic_pass`), which may drop a finding only as
  "Do not flag", unchanged code, misread, or duplicate, and may downgrade one
  with an unlikely trigger or a small impact to low. The survivors get ids
  `R1`, `R2`, … and are saved in the pull request's **ledger** with the
  reviewed commit.
- Each later push gets a **verify-only round**: the ledger plus
  `git diff <reviewed-sha>..HEAD`. The reviewer marks open items fixed or still
  open and rules on disputes. A new finding survives only if it is high or
  medium, on a line the push changed, and still so after the skeptic pass. A
  high or medium item also counts as fixed when its fix leaves only something
  that would be low on its own. If the reviewed commit is no longer in
  the head's history (force-push, rebase), the push gets a full review.
- On a pull request reviewed before the ledger existed, the first full review
  must carry the bot's open earlier findings into the ledger or explain each.
- The verdict rule lives in the plugin's prompt and overrides the target
  rubric's pass rule.
- If the plugin restarted while posting, the next review checks GitHub for the
  posted review before trusting the ledger, and rolls it back if it is missing.
- The plugin computes the verdict from the ledger: changes are requested only
  while a high or medium item is open. Lows never block; the three rubric
  scores are informational.
- A dispute is a reply on a finding's thread with a line starting `dispute:`,
  from the author, a CODEOWNERS user, a `reviewCommandUsers` user, or a `disputeBots` bot. The next
  review rules on it once: upheld, dropped (never raised again), or tie (high
  and medium stay, low goes). A reply without the prefix is discussion only.
- After `maxReviewRounds` change requests in a row (the full review plus the
  verify rounds), the pull request is labelled `needs-human`,
  `humanReviewers` are requested, and pushes are no longer reviewed. A `/review`
  or a human approval resets this and removes the label.
- The reviewer model depends on who wrote the commits, counted by
  `Co-Authored-By` trailers over non-merge commits: a strict Claude majority
  is reviewed by the Codex setting, a strict Codex majority by the Claude
  setting, anything else by the fallback setting.
- The rubric and rulebook are read from the target repository's default
  branch. A missing rubric fails the check.
- A failed, timed-out or errored review fails the check; it never passes by
  default. Rerun it with a `/review` comment (pull request author, a
  CODEOWNERS user, or a `reviewCommandUsers` user only) or with
  `bb pr-reviewer review`. A `/review` that does not run gets a reply on the
  pull request with the reason, and the plugin log records it too.

## Settings

Read them with `bb plugin config pr-reviewer`; change one with
`bb plugin config pr-reviewer set <key> <value>`.

| Key | Purpose |
| --- | --- |
| `appId`, `privateKey`, `webhookSecret` | GitHub App identity. `privateKey` takes PEM or base64-encoded PEM. Never print the two secrets. |
| `repos` | JSON object mapping `owner/repo` to a bb project id. Only listed repositories are reviewed. The project's checkout must be on the bb server. |
| `claudeReviewerProvider`, `claudeReviewerModel` | Reviewer when most commits are Claude's. |
| `codexReviewerProvider`, `codexReviewerModel` | Reviewer when most commits are Codex's. |
| `fallbackReviewerProvider`, `fallbackReviewerModel` | Reviewer otherwise. |
| `claudeTrailerPattern`, `codexTrailerPattern` | Regular expressions matched against `Co-Authored-By` values. |
| `rubricPath`, `rulebookPath` | Paths in the target repository. An empty `rulebookPath` means no rulebook. |
| `threadIndexChars`, `threadBodyChars`, `threadCommentChars` | Prompt character budgets for existing review threads: the one-line-per-thread index (default 12,000), the full thread text (default 20,000), and any one comment in it (default 1,500). The index lists every thread unless it overflows, then drops the oldest resolved entries first. See "Existing review threads" in the spec. |
| `checkName` | Check run name; the target repository's ruleset must require the same name. |
| `timeoutMinutes` | Minutes before an unfinished review fails (5-240). |
| `reviewCommandUsers` | Comma-separated GitHub usernames who may comment `/review`, in addition to the pull request's author and individual CODEOWNERS users. A refused `/review` gets a reply on the pull request with the reason. |
| `disputeBots` | Comma-separated bot usernames (`[bot]` optional) whose `dispute:` replies count, e.g. the agent that opens the pull requests. They can't run `/review`, so they can't reset the round limit; this bot's own login never counts. Default empty. |
| `humanReviewers` | Comma-separated GitHub usernames requested as reviewers when a pull request reaches the round limit. Empty turns it off. They must be collaborators; the pull request's author is skipped. |
| `maxReviewRounds` | The round limit: reviews in a row that request changes (default 3: the full review plus two verify-only rounds) before the pull request is labelled `needs-human` and `humanReviewers` are asked (1-20). An approval or an accepted `/review` resets the count; humans are asked once per pull request. |
| `stopAtRoundLimit` | Stop reviewing pushes at the round limit, so agents answering each review with another push do not loop. The last review says so. A `/review` or a human approval resumes push reviews and removes the label. Default on. |
| `mirrorHumanApproval` | When a person with write access (not the author) approves the current head, stop any running review, approve too and pass the check. Its status row has trigger `approval` and no thread. Needs the App subscribed to the Pull request review event. Default on. |
| `permissionMode` | Permission mode of reviewer threads. |
| `archiveThreads` | Archive reviewer threads when they finish. |

Check model ids with `bb provider models <provider>` before changing a
reviewer setting.

## Rules

- Do not post reviews, checks or comments to GitHub yourself. Only the plugin
  talks to GitHub, as the App.
- Do not edit the ledger or a finding's id by hand; the plugin's database is
  the source of truth and the review body only shows it.
- Do not override a verdict. Repository admins bypass through GitHub's branch
  protection; the plugin has no override.
- The webhook is `POST /api/v1/plugins/pr-reviewer/http/webhook`. It rejects
  any request without a valid `X-Hub-Signature-256`, so test it with
  redelivery from the App's Advanced settings page, not with a bare `curl`.
