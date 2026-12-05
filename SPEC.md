# bb-pr-reviewer spec

A bb plugin that reviews GitHub pull requests against a scored rubric and gates merging on the result. bb is the decider: each review is a bb thread run by a reviewer model chosen to differ from the model that wrote the PR.

First target repo: `atxlan/viber-survivors`. The plugin itself is repo-agnostic.

Status: spec only. Nothing below is implemented yet.

## Decisions

| Area | Decision |
| --- | --- |
| Host | The plugin runs on the dedicated bb server that sits next to the GitHub Actions runners. |
| Identity | Org-owned GitHub App (working name `atxlan-reviewer`), so reviews and checks post as `atxlan-reviewer[bot]`, never as a person. |
| Ingress | GitHub webhooks reach the plugin through Tailscale Funnel. The plugin verifies the `X-Hub-Signature-256` HMAC on every delivery and rejects anything else. |
| Authority | Required gate. Humans still click merge. |
| Override | None in the bot. Repo admins use GitHub's branch-protection bypass. |
| Trigger | Immediately on push, in parallel with CI. |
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

## Reviewer selection

Authorship comes from the PR's commits, excluding merge commits. Each commit is classified by its `Co-Authored-By` trailers:

- a trailer naming Claude (`noreply@anthropic.com`): Claude
- a trailer naming Codex: Codex
- anything else: other

| PR commits | Reviewer |
| --- | --- |
| Strict majority Claude | Codex, model Astra 6.2 |
| Strict majority Codex | Claude Code, model Claude Opus 5.5 |
| Anything else (human, tie, other agent) | Claude Code, model Claude Opus 5.5 |

Provider IDs, model IDs, and the trailer patterns are plugin settings, not constants.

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

## Gate

Branch protection on the default branch requires the `bb-review` check, pinned to the App as its source. The PR review is the readable half; the check run is the enforceable half.

A required check is used instead of "required approvals" for two reasons: any reviewer with write access can satisfy an approvals rule, and a GitHub App cannot be a code owner.

## GitHub App

Permissions: Pull requests (read and write), Checks (read and write), Contents (read), Metadata (read).
Events: Pull request.
Webhook URL: the Funnel URL of the plugin endpoint. Webhook secret and the App private key are stored as plugin secrets.

## Safety

- The reviewer thread runs PR code (engine-free tests) on the bb host, so only PRs from branches in the repo are reviewed. Fork PRs are ignored.
- The reviewer thread gets no GitHub write credentials. Only the plugin talks to GitHub.
- The Funnel exposes one path. Unsigned or badly signed requests get a 401 and no work is done.
- PR titles, descriptions, and code are untrusted input to the reviewer prompt. The verdict must come from structured output the plugin validates, not from free text.

## Open questions

1. Is "majority" by commit count (assumed here) or by lines changed?
2. Final App name.
3. Should the bot answer when someone disputes a finding in a review thread, or only re-evaluate on the next push (assumed here)?
4. Does Codex leave an identifiable `Co-Authored-By` trailer? In viber-survivors, 21 of the last 30 commits carry a Claude trailer and none carry a Codex one.
5. Is "Astra 6.2" the exact Codex model ID on the bb server?
6. Current branch protection on `viber-survivors` `main` has not been read.

## Build order

1. Scaffold the bb plugin (see the `bb-plugin-authoring` skill on the server).
2. Webhook endpoint with signature verification and event filtering.
3. GitHub App auth (JWT to installation token) and the check-run lifecycle.
4. Authorship classifier and reviewer selection, with unit tests.
5. Thread spawn in a PR-head worktree, structured output schema, cancel-on-new-push.
6. Review and inline-comment posting.
7. Write `.github/review-rubric.md` in viber-survivors.
8. Create the App, wire Funnel, run against a test PR, then make `bb-review` required.
