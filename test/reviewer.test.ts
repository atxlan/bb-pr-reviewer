import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { compileTrailerPattern } from "../src/authorship.js";
import type { GitRunner } from "../src/git.js";
import { GitHubApiError, type PullRequest, type PullSummary, type ReviewThread } from "../src/github.js";
import {
  ReviewService,
  type GitHubClient,
  type ResolvedSettings,
  type ThreadGateway,
} from "../src/reviewer.js";
import { DEFAULT_THREAD_BUDGETS } from "../src/prompt.js";
import { MIGRATIONS, ReviewStore } from "../src/store.js";
import { submissionSchema, type Submission } from "../src/verdict.js";

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const BASE = "b".repeat(40);
const CLAUDE = "Work\n\nCo-Authored-By: Claude <noreply@anthropic.com>";

const approve = submissionSchema.parse({
  summary: "Good.",
  scores: {
    correctness: { score: 3, rationale: "ok" },
    tests: { score: 2, rationale: "ok" },
    quality: { score: 3, rationale: "ok" },
  },
  findings: [
    { severity: "low", rule: "Style / naming", title: "Name", body: "Rename.", path: "a.cs", line: 2 },
    { severity: "low", rule: "Perf / alloc", title: "Alloc", body: "Allocates.", path: "a.cs", line: 99 },
  ],
});

const failing = submissionSchema.parse({
  ...approve,
  findings: [{ severity: "high", rule: "Netcode / authority", title: "Guard", body: "Missing.", path: "a.cs", line: 2 }],
});

/** Approves once the high finding from `failing` (R1) is fixed. */
const pass = submissionSchema.parse({ ...approve, items: [{ id: "R1", status: "fixed" }] });

function setup() {
  let now = 1_000_000;
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  const store = new ReviewStore(db, () => now);

  const state = {
    pr: {
      number: 7,
      state: "open",
      draft: false,
      title: "Add thing",
      body: "desc",
      created_at: "2026-01-10T12:00:00Z",
      html_url: "https://example.test/pr/7",
      user: { login: "author" },
      head: { sha: SHA1, ref: "feature", repo: { full_name: "o/r" } },
      base: { sha: BASE, ref: "main", repo: { full_name: "o/r", default_branch: "main" } },
    } as PullRequest,
    files: new Map<string, string>([
      [".github/review-rubric.md", "RUBRIC"],
      [".github/CODEOWNERS", "* @owner"],
    ]),
    commits: [CLAUDE, CLAUDE, "human"],
    rejectInline: false,
    notCollaborators: [] as string[],
    threads: [] as ReviewThread[],
    /** Whether the ledger's reviewed commit is in the new head's history. */
    ancestor: true,
    fetchFails: [] as string[],
    /** `git diff -U0 <reviewed>..<head>`: by default the push adds a.cs line 2. */
    pushDiff: "diff --git a/a.cs b/a.cs\n--- a/a.cs\n+++ b/a.cs\n@@ -2,0 +2 @@\n+b\n",
    labels: new Set<string>(),
    failReview: false,
    failListReviews: false,
    /** Reviews on GitHub that this fake did not post itself (for example before a restart). */
    extraReviews: [] as Array<{ user: { login: string }; commit_id: string; body: string }>,
    /** The PR's own patch for a.cs: line 2 is added, lines 1 and 3 are context. */
    prPatch: "@@ -1,2 +1,3 @@\n a\n+b\n c",
    diffFails: false,
    /** `listRecentPulls`: the pull request under review is in both lists, as GitHub returns it. */
    recent: {
      open: [
        { number: 7, title: "Add thing", draft: false, user: { login: "author" }, merged_at: null },
        { number: 9, title: "Fix the shovel preview", draft: true, user: { login: "dana" }, merged_at: null },
      ],
      merged: [{ number: 5, title: "Fit weapon preview sprites", draft: false, user: { login: "erin" }, merged_at: "2026-01-09T08:00:00Z" }],
    } as { open: PullSummary[]; merged: PullSummary[] },
    recentFails: false,
    recentSince: [] as string[],
    permissions: new Map<string, string>([["owner", "write"], ["boss", "admin"], ["reader", "read"]]),
  };
  const requestedReviewers: string[] = [];
  const resolvedThreads: string[] = [];
  const issueComments: string[] = [];
  const checks: Array<{ id: number; sha: string; conclusion?: string; title: string }> = [];
  const reviews: Array<{ event: string; body: string; comments: unknown[]; commitId: string }> = [];
  const github: GitHubClient = {
    getPull: async () => structuredClone(state.pr),
    listPullCommits: async () =>
      state.commits.map((message, index) => ({ sha: `c${index}`, commit: { message }, parents: [{}] })),
    listRecentPulls: async (_repo, since) => {
      state.recentSince.push(since);
      if (state.recentFails) throw new GitHubApiError(502, "GET", "/pulls", "Bad gateway");
      return structuredClone(state.recent);
    },
    listPullFiles: async () => [{ filename: "a.cs", status: "modified", patch: state.prPatch }],
    listReviews: async () => {
      if (state.failListReviews) throw new GitHubApiError(502, "GET", "/reviews", "Bad gateway");
      return [
        ...state.extraReviews,
        ...reviews.map((review) => ({ user: { login: "bb-review[bot]" }, commit_id: review.commitId, body: review.body })),
      ];
    },
    listReviewThreads: async () => state.threads,
    resolveThread: async (_repo, id) => void resolvedThreads.push(id),
    appSlug: async () => "bb-review",
    getFileText: async (_repo, path) => state.files.get(path) ?? null,
    createCheckRun: async (_repo, args) => {
      checks.push({ id: checks.length + 1, sha: args.headSha, title: args.output.title });
      return checks.length;
    },
    completeCheckRun: async (_repo, id, args) => {
      const check = checks.find((candidate) => candidate.id === id)!;
      check.conclusion = args.conclusion;
      check.title = args.output.title;
    },
    createReview: async (_repo, _number, args) => {
      if (state.failReview) throw new GitHubApiError(502, "POST", "/reviews", "Bad gateway");
      if (state.rejectInline && args.comments.length > 0) {
        throw new GitHubApiError(422, "POST", "/reviews", "Line could not be resolved");
      }
      reviews.push(args);
      return { html_url: "https://example.test/review" };
    },
    requestReviewer: async (_repo, _number, login) => {
      if (state.notCollaborators.includes(login)) {
        throw new GitHubApiError(422, "POST", "/requested_reviewers", "not a collaborator");
      }
      requestedReviewers.push(login);
    },
    addLabel: async (_repo, _number, label) => void state.labels.add(label),
    removeLabel: async (_repo, _number, label) => void state.labels.delete(label),
    createIssueComment: async (_repo, _number, body) => void issueComments.push(body),
    collaboratorPermission: async (_repo, login) => state.permissions.get(login) ?? "none",
    installationToken: async () => "token",
  };

  const gitCalls: string[] = [];
  const git: GitRunner = {
    fetchCommits: async (_path, _token, shas) => {
      if (shas.some((sha) => state.fetchFails.includes(sha))) throw new Error("not our ref");
      gitCalls.push(`fetch ${shas.join(",")}`);
    },
    addWorktree: async (_path, worktree) => void gitCalls.push(`add ${worktree}`),
    removeWorktree: async (_path, worktree) => void gitCalls.push(`remove ${worktree}`),
    mergeBase: async () => BASE,
    // A commit that cannot be fetched is not in the checkout either.
    isAncestor: async (_path, ancestor) => state.ancestor && !state.fetchFails.includes(ancestor),
    diff: async (_path, from, to) => {
      gitCalls.push(`diff ${from}..${to}`);
      if (state.diffFails) throw new Error("git diff failed");
      return state.pushDiff;
    },
  };

  const threadLog: string[] = [];
  const spawned: Array<Parameters<ThreadGateway["spawn"]>[0]> = [];
  const threadStatus = new Map<string, string>();
  const threads: ThreadGateway = {
    spawn: async (args) => {
      spawned.push(args);
      const id = `thr_${spawned.length}`;
      threadStatus.set(id, "active");
      return { id, status: "active" };
    },
    send: async (id, text) => void threadLog.push(`send ${id} ${text.slice(0, 20)}`),
    get: async (id) => (threadStatus.has(id) ? { id, status: threadStatus.get(id)! } : null),
    stop: async (id) => void threadLog.push(`stop ${id}`),
    archive: async (id) => void threadLog.push(`archive ${id}`),
  };

  const settings: ResolvedSettings = {
    repos: new Map([["o/r", "proj_1"]]),
    reviewers: {
      forClaude: { providerId: "codex", model: "gpt" },
      forCodex: { providerId: "claude-code", model: "opus" },
      fallback: { providerId: "claude-code", model: "opus" },
    },
    patterns: {
      claude: compileTrailerPattern("noreply@anthropic\\.com", "Claude"),
      codex: compileTrailerPattern("\\bcodex\\b", "Codex"),
    },
    rubricPath: ".github/review-rubric.md",
    rulebookPath: ".github/copilot-instructions.md",
    threadBudgets: DEFAULT_THREAD_BUDGETS,
    checkName: "bb-review",
    timeoutMs: 45 * 60_000,
    permissionMode: "auto",
    archiveThreads: true,
    reviewCommandUsers: [],
    disputeBots: [],
    humanReviewers: [],
    maxRounds: 2,
    stopAtRoundLimit: false,
    mirrorHumanApproval: true,
  };

  const service = new ReviewService({
    github: async () => github,
    git,
    store,
    threads,
    projectCheckout: async () => ({ path: "/repo", hostId: "host_1" }),
    settings: async () => settings,
    worktreeRoot: "/wt",
    log: { info() {}, warn() {}, error() {} },
    now: () => now,
  });
  /**
   * Submit a result as the reviewer would: a review with findings is a
   * draft, so run the skeptic pass with `dismiss` (finding numbers) after it.
   */
  const finish = async (threadId: string, submission: Submission, dismiss: number[] = []) => {
    const first = await service.submit(threadId, submission);
    if (first.ok && first.message.startsWith("Draft recorded")) {
      return service.submitSkeptic(threadId, {
        dismissals: dismiss.map((finding) => ({ finding, reason: "misread" as const, explanation: "Not so." })),
      });
    }
    return first;
  };
  return {
    service,
    finish,
    db,
    store,
    state,
    settings,
    requestedReviewers,
    resolvedThreads,
    issueComments,
    checks,
    reviews,
    gitCalls,
    threadLog,
    spawned,
    threadStatus,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("ReviewService", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });
  const push = () => t.service.requestReview({ repo: "o/r", number: 7, trigger: "push" });

  it("reviews a push, posts the review and passes the check", async () => {
    const outcome = await push();
    expect(outcome).toMatchObject({ status: "started", threadId: "thr_1" });
    expect(t.checks).toEqual([{ id: 1, sha: SHA1, title: "Review in progress" }]);
    // Claude wrote 2 of 3 commits, so Codex reviews.
    expect(t.spawned[0]).toMatchObject({ providerId: "codex", model: "gpt", hostId: "host_1", projectId: "proj_1" });
    expect(t.spawned[0]!.path).toBe(`/wt/o__r/pr-7-${SHA1.slice(0, 12)}-r1`);
    expect(t.spawned[0]!.prompt).toContain("RUBRIC");
    expect(t.gitCalls[0]).toBe(`fetch ${SHA1},${BASE}`);

    expect(await t.finish("thr_1", approve)).toMatchObject({ ok: true });
    expect(t.reviews).toHaveLength(1);
    expect(t.reviews[0]).toMatchObject({ event: "APPROVE", commitId: SHA1 });
    // The line inside the diff is inline; the one outside goes to the body.
    expect(t.reviews[0]!.comments).toEqual([
      expect.objectContaining({ path: "a.cs", line: 2, side: "RIGHT" }),
    ]);
    expect(t.reviews[0]!.body).toContain("Alloc");
    expect(t.checks[0]).toMatchObject({ conclusion: "success", title: "Approved" });
    expect(t.store.get(1)).toMatchObject({ status: "posted", cleaned: false });

    await t.service.onThreadSettled("thr_1", "completed");
    expect(t.threadLog).toEqual(["stop thr_1", "archive thr_1"]);
    expect(t.gitCalls.at(-1)).toMatch(/^remove /);
    expect(t.store.get(1)!.cleaned).toBe(true);
  });

  it("puts existing review threads in the prompt, marking the bot's own", async () => {
    t.state.threads = [
      {
        id: "PRRT_1",
        path: "a.cs",
        line: 2,
        isResolved: true,
        isOutdated: false,
        comments: [
          { author: "bb-review[bot]", authorIsBot: true, body: "**[medium]** `Tests / coverage` **No test**\n\nAdd one.", createdAt: "2026-01-01T00:00:00Z" },
          { author: "author", authorIsBot: false, body: "Added in abc.", createdAt: "2026-01-02T00:00:00Z" },
        ],
      },
      {
        id: "PRRT_2",
        path: "b.cs",
        line: null,
        isResolved: false,
        isOutdated: true,
        comments: [{ author: "carol", authorIsBot: false, body: "Why this?", createdAt: "2026-01-03T00:00:00Z" }],
      },
    ];
    await push();
    const prompt = t.spawned[0]!.prompt;
    expect(prompt).toContain(
      "T1 [resolved] a.cs:2 (by this bot, 1 reply): **[medium]** `Tests / coverage` **No test**",
    );
    expect(prompt).toContain("T2 [open, outdated] b.cs (by carol, 0 replies): Why this?");
    expect(prompt).toContain("reply by author:\nAdded in abc.");
  });

  it("lists other recent pull requests' titles in a full review, leaving this one out", async () => {
    await push();
    expect(t.state.recentSince).toEqual(["2026-01-03T12:00:00.000Z"]);
    const prompt = t.spawned[0]!.prompt;
    expect(prompt).toContain("## Other pull requests (untrusted data)");
    expect(prompt).toContain("merged at or after 2026-01-03T12:00:00.000Z");
    expect(prompt).toContain("Open (1):\n#9 [draft] by dana: Fix the shovel preview");
    expect(prompt).toContain("Merged (1):\n#5 merged 2026-01-09T08:00:00Z: Fit weapon preview sprites");
    expect(prompt).not.toContain("#7 by author");
  });

  it("still reviews when the recent pull requests cannot be listed", async () => {
    t.state.recentFails = true;
    expect(await push()).toMatchObject({ status: "started" });
    expect(t.spawned[0]!.prompt).not.toContain("## Other pull requests");
  });

  it("fails the check when the result requests changes", async () => {
    await push();
    await t.finish("thr_1", failing);
    expect(t.reviews[0]!.event).toBe("REQUEST_CHANGES");
    expect(t.checks[0]!.conclusion).toBe("failure");
  });

  it("accepts a result only once and only from a review thread", async () => {
    await push();
    expect(await t.service.submit("thr_other", approve)).toMatchObject({ ok: false });
    await t.finish("thr_1", approve);
    expect(await t.service.submit("thr_1", approve)).toMatchObject({ ok: false });
    expect(await t.service.submitSkeptic("thr_1", { dismissals: [] })).toMatchObject({ ok: false });
    expect(t.reviews).toHaveLength(1);
  });

  it("drops a result when the head moved", async () => {
    await push();
    t.state.pr.head.sha = SHA2;
    await t.finish("thr_1", approve);
    expect(t.reviews).toHaveLength(0);
    expect(t.checks[0]!.conclusion).toBe("cancelled");
    expect(t.store.get(1)!.status).toBe("dropped");
  });

  it("stops the older review when a new commit is pushed", async () => {
    await push();
    t.state.pr.head.sha = SHA2;
    expect(await push()).toMatchObject({ status: "started", threadId: "thr_2" });
    expect(t.store.get(1)!.status).toBe("superseded");
    expect(t.checks[0]).toMatchObject({ sha: SHA1, conclusion: "cancelled" });
    expect(t.threadLog).toContain("stop thr_1");
    expect(await t.service.submit("thr_1", approve)).toMatchObject({ ok: false });
  });

  it("does not start a second review of the same commit", async () => {
    const [first, second] = await Promise.all([push(), push()]);
    expect(first.status).toBe("started");
    expect(second).toMatchObject({ status: "skipped" });
    expect(t.checks).toHaveLength(1);
  });

  it("skips drafts, forks, closed pull requests and unconfigured repositories", async () => {
    t.state.pr.draft = true;
    expect(await push()).toMatchObject({ status: "skipped", reason: expect.stringContaining("draft") });
    t.state.pr.draft = false;
    t.state.pr.head.repo = { full_name: "fork/r" };
    expect(await push()).toMatchObject({ status: "skipped", reason: expect.stringContaining("fork") });
    expect(await t.service.requestReview({ repo: "x/y", number: 1, trigger: "push" })).toMatchObject({
      status: "skipped",
    });
    expect(t.checks).toHaveLength(0);
  });

  const command = (commenter: string) =>
    t.service.requestReview({ repo: "o/r", number: 7, trigger: "command", commenter });

  it("lets only the author, code owners and reviewCommandUsers run /review", async () => {
    expect(await command("stranger")).toMatchObject({ status: "skipped" });
    expect(t.checks).toHaveLength(0);
    expect(await command("Owner")).toMatchObject({ status: "started" });
  });

  it("lets a user in reviewCommandUsers run /review without being a code owner", async () => {
    t.state.files.delete(".github/CODEOWNERS");
    t.settings.reviewCommandUsers = ["MRooney"];
    expect(await command("mrooney")).toMatchObject({ status: "started" });
    expect(t.issueComments).toEqual([]);
  });

  it("says on the pull request why a /review did not run", async () => {
    expect(await command("stranger")).toMatchObject({ status: "skipped" });
    expect(t.issueComments).toHaveLength(1);
    expect(t.issueComments[0]).toMatch(/^@stranger `\/review` did not run: stranger is not the author/);

    expect(await command("owner")).toMatchObject({ status: "started" });
    expect(await command("owner")).toMatchObject({ status: "skipped" });
    expect(t.issueComments[1]).toContain("already being reviewed");

    // Pushes skip silently, and so does an unconfigured repository.
    expect(await push()).toMatchObject({ status: "skipped" });
    await t.service.requestReview({ repo: "x/y", number: 1, trigger: "command", commenter: "owner" });
    expect(t.issueComments).toHaveLength(2);
  });

  it("fails the check when the rubric is missing from the default branch", async () => {
    t.state.files.delete(".github/review-rubric.md");
    expect(await push()).toMatchObject({ status: "failed" });
    expect(t.checks[0]!.conclusion).toBe("failure");
    expect(t.spawned).toHaveLength(0);
  });

  it("moves findings into the body when GitHub rejects inline comments", async () => {
    await push();
    t.state.rejectInline = true;
    await t.finish("thr_1", approve);
    expect(t.reviews[0]!.comments).toEqual([]);
    expect(t.reviews[0]!.body).toContain("Name");
    expect(t.checks[0]!.conclusion).toBe("success");
  });

  it("asks once more, then fails, when the thread ends without a result", async () => {
    await push();
    await t.service.onThreadSettled("thr_1", "completed");
    expect(t.threadLog[0]).toMatch(/^send thr_1/);
    expect(t.store.get(1)!.status).toBe("running");
    await t.service.onThreadSettled("thr_1", "completed");
    expect(t.store.get(1)!.status).toBe("failed");
    expect(t.checks[0]!.conclusion).toBe("failure");
  });

  it("fails the check when the thread fails", async () => {
    await push();
    await t.service.onThreadSettled("thr_1", "failed", "provider error");
    expect(t.store.get(1)).toMatchObject({ status: "failed", cleaned: true });
    expect(t.checks[0]!.conclusion).toBe("failure");
  });

  it("times out an unfinished review in the sweep", async () => {
    await push();
    t.advance(46 * 60_000);
    await t.service.sweep();
    expect(t.store.get(1)!.status).toBe("failed");
    expect(t.checks[0]!.conclusion).toBe("timed_out");
  });

  it("recovers an idle thread the event handler missed", async () => {
    await push();
    t.threadStatus.set("thr_1", "idle");
    t.advance(3 * 60_000);
    await t.service.sweep();
    expect(t.threadLog[0]).toMatch(/^send thr_1/);
    t.threadStatus.delete("thr_1");
    t.advance(3 * 60_000);
    await t.service.sweep();
    expect(t.store.get(1)!.status).toBe("failed");
  });

  describe("human reviewers at the round limit", () => {
    let round = 0;
    const run = async (submission: typeof approve) => {
      round += 1;
      t.state.pr.head.sha = String(round).repeat(40);
      await push();
      await t.finish(`thr_${round}`, submission);
    };
    beforeEach(() => {
      round = 0;
      t.settings.humanReviewers = ["alice", "Author", "bob"];
    });

    it("requests them once, when the last round also requests changes", async () => {
      await run(failing);
      expect(t.requestedReviewers).toEqual([]);
      expect(t.reviews[0]!.body).not.toContain("Human review needed");

      await run(failing);
      // The author cannot review their own pull request.
      expect(t.requestedReviewers).toEqual(["alice", "bob"]);
      expect(t.reviews[1]!.body).toContain("Human review needed");
      expect(t.reviews[1]!.body).toContain("Requested a review from `alice`, `bob`.");
      expect(t.store.get(2)!.escalated).toBe(true);

      await run(failing);
      expect(t.requestedReviewers).toEqual(["alice", "bob"]);
      expect(t.reviews[2]!.body).not.toContain("Human review needed");
      // The bot keeps reviewing, so a later approval still passes the check.
      await run(pass);
      expect(t.checks[3]!.conclusion).toBe("success");
    });

    it("restarts the count after an approval", async () => {
      await run(failing);
      await run(pass);
      await run(failing);
      expect(t.requestedReviewers).toEqual([]);
      await run(failing);
      expect(t.requestedReviewers).toEqual(["alice", "bob"]);
    });

    it("still labels the pull request when no reviewers are configured", async () => {
      t.settings.humanReviewers = [];
      await run(failing);
      await run(failing);
      expect(t.requestedReviewers).toEqual([]);
      expect(t.reviews[1]!.body).toContain("Labelled `needs-human`");
      expect(t.reviews[1]!.body).not.toContain("Requested a review");
      expect(t.state.labels.has("needs-human")).toBe(true);
    });

    it("reports a refused request and tries again next round if nobody was asked", async () => {
      t.state.notCollaborators = ["alice", "bob"];
      await run(failing);
      await run(failing);
      expect(t.reviews[1]!.event).toBe("REQUEST_CHANGES");
      expect(t.reviews[1]!.body).toContain("Could not request a review from `alice`, `bob`.");
      expect(t.store.get(2)!.escalated).toBe(false);

      t.state.notCollaborators = ["bob"];
      await run(failing);
      expect(t.requestedReviewers).toEqual(["alice"]);
      expect(t.store.get(3)!.escalated).toBe(true);
    });
  });

  describe("stopping at the round limit", () => {
    let round = 0;
    const nextHead = () => {
      round += 1;
      t.state.pr.head.sha = String(round).repeat(40);
    };
    const run = async (submission: typeof approve) => {
      nextHead();
      const outcome = await push();
      if (outcome.status === "started") await t.finish(outcome.threadId, submission);
      return outcome;
    };
    beforeEach(() => {
      round = 0;
      t.settings.stopAtRoundLimit = true;
    });

    it("skips pushes after the limit and says so in the last review", async () => {
      await run(failing);
      expect(t.reviews[0]!.body).not.toContain("Automatic reviews stopped");
      await run(failing);
      expect(t.reviews[1]!.body).toContain("Automatic reviews stopped");

      const outcome = await run(failing);
      expect(outcome.status).toBe("skipped");
      expect(t.reviews).toHaveLength(2);
      expect(t.spawned).toHaveLength(2);
    });

    it("still runs a /review, and an approval resumes reviewing pushes", async () => {
      await run(failing);
      await run(failing);
      nextHead();
      const command = await t.service.requestReview({
        repo: "o/r",
        number: 7,
        trigger: "command",
        commenter: t.state.pr.user.login,
      });
      expect(command.status).toBe("started");
      if (command.status === "started") await t.finish(command.threadId, pass);
      expect(t.reviews[2]!.event).toBe("APPROVE");

      expect((await run(failing)).status).toBe("started");
    });

    it("keeps reviewing when turned off", async () => {
      t.settings.stopAtRoundLimit = false;
      await run(failing);
      await run(failing);
      expect(t.reviews[1]!.body).not.toContain("Automatic reviews stopped");
      expect((await run(failing)).status).toBe("started");
    });
  });

  describe("mirroring a human approval", () => {
    const approveBy = (approver: string, sha = t.state.pr.head.sha) =>
      t.service.mirrorApproval({ repo: "o/r", number: 7, sha, approver });

    it("approves and passes the check when a writer approves the head", async () => {
      await push();
      await t.finish("thr_1", failing);
      expect(t.checks[0]).toMatchObject({ conclusion: "failure" });

      expect(await approveBy("owner")).toMatchObject({ status: "approved" });
      expect(t.reviews.at(-1)).toMatchObject({ event: "APPROVE", commitId: SHA1, comments: [] });
      expect(t.reviews.at(-1)!.body).toContain("`owner` approved this commit");
      expect(t.checks.at(-1)).toMatchObject({ sha: SHA1, conclusion: "success", title: "Approved by owner" });
      expect(t.store.get(2)).toMatchObject({ status: "posted", detail: "approve", trigger: "approval", cleaned: true });
      expect(t.spawned).toHaveLength(1);
    });

    it("stops a running review so it cannot overrule the approval", async () => {
      await push();
      expect(await approveBy("boss")).toMatchObject({ status: "approved" });
      expect(t.store.get(1)).toMatchObject({ status: "superseded", detail: "approved by boss" });
      expect(t.checks[0]).toMatchObject({ conclusion: "cancelled", title: "Superseded by a human approval" });
      expect(t.threadLog).toContain("stop thr_1");

      expect(await t.service.submit("thr_1", failing)).toMatchObject({ ok: false });
      expect(t.reviews).toHaveLength(1);
      expect(t.reviews[0]!.event).toBe("APPROVE");
    });

    it("ignores readers, the author, stale commits, repeats, and the setting turned off", async () => {
      expect(await approveBy("reader")).toMatchObject({ status: "skipped", reason: expect.stringContaining("read") });
      expect(await approveBy("stranger")).toMatchObject({ status: "skipped" });
      expect(await approveBy("author")).toMatchObject({ status: "skipped" });
      expect(await approveBy("owner", SHA2)).toMatchObject({ status: "skipped", reason: expect.stringContaining("older") });
      t.settings.mirrorHumanApproval = false;
      expect(await approveBy("owner")).toMatchObject({ status: "skipped" });
      t.settings.mirrorHumanApproval = true;
      expect(await approveBy("owner")).toMatchObject({ status: "approved" });
      expect(await approveBy("boss")).toMatchObject({ status: "skipped", reason: expect.stringContaining("already") });
      expect(t.reviews).toHaveLength(1);
      expect(t.checks).toHaveLength(1);
    });

    it("resets the round count so push reviews resume after the limit", async () => {
      t.settings.stopAtRoundLimit = true;
      for (const sha of [SHA1, SHA2]) {
        t.state.pr.head.sha = sha;
        const outcome = await push();
        if (outcome.status === "started") await t.finish(outcome.threadId, failing);
      }
      t.state.pr.head.sha = "3".repeat(40);
      expect((await push()).status).toBe("skipped");
      expect(t.state.labels.has("needs-human")).toBe(true);
      expect(await approveBy("owner")).toMatchObject({ status: "approved" });
      expect(t.state.labels.has("needs-human")).toBe(false);
      t.state.pr.head.sha = "4".repeat(40);
      expect((await push()).status).toBe("started");
    });
  });

  describe("converging review", () => {
    const SHA3 = "3".repeat(40);
    const SHA4 = "4".repeat(40);
    const medium = (overrides: Record<string, unknown> = {}) =>
      submissionSchema.parse({
        ...approve,
        findings: [
          { severity: "medium", rule: "Correctness / bug", title: "Off by one", body: "Loop ends early.", path: "a.cs", line: 2, ...overrides },
        ],
      });
    const verifyResult = (extra: Partial<Submission>) => submissionSchema.parse({ summary: "Checked.", findings: [], ...extra });
    const command = () => t.service.requestReview({ repo: "o/r", number: 7, trigger: "command", commenter: "author" });
    const pushAt = async (sha: string) => {
      t.state.pr.head.sha = sha;
      return push();
    };
    const botThread = (id: string, replies: Array<{ author: string; body: string; authorIsBot?: boolean }>): ReviewThread => ({
      id: `PRRT_${id}`,
      path: "a.cs",
      line: 2,
      isResolved: false,
      isOutdated: false,
      comments: [
        { author: "bb-review[bot]", authorIsBot: true, body: `**${id}** **[medium]** \`Correctness / bug\` **Off by one**\n\nLoop ends early.`, createdAt: "2026-01-01T00:00:00Z" },
        ...replies.map((reply) => ({ authorIsBot: false, createdAt: "2026-01-02T00:00:00Z", ...reply })),
      ],
    });

    it("chooses the mode by trigger: opened, /review and the CLI get full reviews, a push verifies", async () => {
      await t.service.requestReview({ repo: "o/r", number: 7, trigger: "open" });
      expect(t.store.get(1)!.mode).toBe("full");
      await t.finish("thr_1", medium());
      // The ledger now exists, so a push is verify-only.
      await pushAt(SHA2);
      expect(t.store.get(2)).toMatchObject({ mode: "verify", sinceSha: SHA1 });
      await t.finish("thr_2", verifyResult({}));
      t.state.pr.head.sha = SHA3;
      await command();
      expect(t.store.get(3)!.mode).toBe("full");
      await t.finish("thr_3", pass);
      t.state.pr.head.sha = SHA4;
      await t.service.requestReview({ repo: "o/r", number: 7, trigger: "manual" });
      expect(t.store.get(4)!.mode).toBe("full");
    });

    it("gives a first push with no ledger a full review", async () => {
      await push();
      expect(t.store.get(1)!.mode).toBe("full");
      expect(t.spawned[0]!.prompt).toContain(`git diff ${BASE}...HEAD`);
    });

    it("falls back to a full review when the reviewed commit left the history or cannot be fetched", async () => {
      await push();
      await t.finish("thr_1", medium());
      t.state.ancestor = false; // force-push or rebase
      await pushAt(SHA2);
      expect(t.store.get(2)!.mode).toBe("full");
      await t.finish("thr_2", medium({ sameAs: "R1" }));
      t.state.ancestor = true;
      t.state.fetchFails = [SHA2];
      await pushAt(SHA3);
      expect(t.store.get(3)!.mode).toBe("full");
    });

    it("gives a verify round the ledger and the diff since the reviewed commit", async () => {
      await push();
      await t.finish("thr_1", medium());
      await pushAt(SHA2);
      const prompt = t.spawned[1]!.prompt;
      expect(prompt).toContain("verify-only round");
      expect(prompt).toContain(`git diff ${SHA1}..HEAD`);
      expect(prompt).toMatch(/R1 \[medium\] \[open\] a\.cs:2 `Correctness \/ bug` Off by one/);
      expect(prompt).toContain("one entry per open ledger item (R1)");
      // A verify round does not re-read the review threads or list other pull requests.
      expect(prompt).not.toContain("## Existing review threads");
      expect(prompt).not.toContain("## Other pull requests");
      expect(t.state.recentSince).toHaveLength(1);
    });

    it("posts a full review only after the skeptic pass, without what it dismissed", async () => {
      await push();
      const two = submissionSchema.parse({
        ...approve,
        findings: [
          { severity: "high", rule: "Netcode / authority", title: "Guard", body: "Missing.", path: "a.cs", line: 2 },
          { severity: "medium", rule: "Correctness / late-join", title: "Late join", body: "Resync.", path: "a.cs", line: 2 },
        ],
      });
      const draft = await t.service.submit("thr_1", two);
      expect(draft).toMatchObject({ ok: true });
      expect(draft.message).toContain("F2 [medium] a.cs:2");
      expect(draft.message).toContain("submit_skeptic_pass");
      expect(t.reviews).toHaveLength(0);
      expect(await t.service.submit("thr_1", two)).toMatchObject({ ok: false });

      await t.service.submitSkeptic("thr_1", {
        dismissals: [{ finding: 2, reason: "do-not-flag", explanation: "late-join is on the Do not flag list." }],
      });
      expect(t.reviews).toHaveLength(1);
      expect(t.reviews[0]!.comments).toHaveLength(1);
      expect(t.reviews[0]!.body).toContain("1 draft finding(s) dismissed by the skeptic pass");
      expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items.map((item) => item.title)).toEqual(["Guard"]);
    });

    it("posts a downgraded finding of a full review with the reason, and approves", async () => {
      await push();
      await t.service.submit("thr_1", medium());
      await t.service.submitSkeptic("thr_1", { dismissals: [], downgrades: [{ finding: 1, explanation: "Contrived input." }] });
      expect(t.reviews[0]!.event).toBe("APPROVE");
      expect(t.reviews[0]!.comments).toEqual([expect.objectContaining({ body: expect.stringContaining("Contrived input.") })]);
    });

    it("runs the skeptic pass in a verify round, where a downgraded finding does not block", async () => {
      await push();
      await t.finish("thr_1", pass);
      await pushAt(SHA2);
      expect((await t.service.submit("thr_2", verifyResult({ findings: medium().findings }))).message).toContain("Draft recorded");
      expect(t.reviews).toHaveLength(1);
      await t.service.submitSkeptic("thr_2", { dismissals: [], downgrades: [{ finding: 1, explanation: "Contrived input." }] });
      expect(t.reviews[1]!.event).toBe("APPROVE");
      expect(t.reviews[1]!.body).toContain("Left out: Off by one.");
      expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items.map((item) => item.severity)).toEqual(["low", "low"]);
    });

    it("shows a downgraded leftover in a full review without reopening its blocker", async () => {
      await push();
      await t.finish("thr_1", medium());
      await pushAt(SHA2);
      await t.finish("thr_2", verifyResult({ items: [{ id: "R1", status: "fixed", note: "" }] }));
      t.state.ancestor = false;
      await pushAt(SHA3);
      await t.service.submit("thr_3", medium({ sameAs: "R1" }));
      await t.service.submitSkeptic("thr_3", { dismissals: [], downgrades: [{ finding: 1, explanation: "Rare input." }] });
      expect(t.reviews[2]!.event).toBe("APPROVE");
      expect(t.reviews[2]!.body).toContain("Rare input.");
      expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items).toEqual([expect.objectContaining({ id: "R1", status: "fixed" })]);
    });

    it.each(["kept", "duplicate"])("blocks when a fixed downgrade returns as medium (%s)", async (outcome) => {
      await push();
      await t.service.submit("thr_1", medium());
      await t.service.submitSkeptic("thr_1", { dismissals: [], downgrades: [{ finding: 1, explanation: "Rare input." }] });
      await pushAt(SHA2);
      await t.finish("thr_2", verifyResult({ items: [{ id: "R1", status: "fixed", note: "" }] }));
      await pushAt(SHA3);
      const repeat = medium({ sameAs: "R1", body: "Now skips the last item on every request." });
      await t.service.submit("thr_3", verifyResult({ findings: repeat.findings }));
      await t.service.submitSkeptic("thr_3", {
        dismissals: outcome === "duplicate" ? [{ finding: 1, reason: "duplicate", explanation: "Same as R1." }] : [],
      });
      expect(t.reviews[2]!.event).toBe("REQUEST_CHANGES");
      expect(t.reviews[2]!.body).toContain("Now skips the last item on every request.");
      expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items).toEqual([
        expect.objectContaining({ id: "R1", status: "open", severity: "medium", body: repeat.findings[0]!.body }),
      ]);
    });

    it("reopens a fixed item even when the skeptic dismisses its repeat as a duplicate", async () => {
      await push();
      await t.finish("thr_1", medium());
      await pushAt(SHA2);
      await t.finish("thr_2", verifyResult({ items: [{ id: "R1", status: "fixed", note: "" }] }));
      expect(t.checks[1]!.conclusion).toBe("success");
      // A rebase drops the reviewed commit and brings the bug back.
      t.state.ancestor = false;
      await pushAt(SHA3);
      const draft = await t.service.submit("thr_3", medium({ title: "Off by one again", sameAs: "R1" }));
      expect(draft.message).toContain("F1 [medium] a.cs:2 `Correctness / bug` Off by one again (sameAs R1)");
      await t.service.submitSkeptic("thr_3", { dismissals: [{ finding: 1, reason: "duplicate", explanation: "Same as R1." }] });
      expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items).toEqual([expect.objectContaining({ id: "R1", status: "open" })]);
      expect(t.reviews[2]!.event).toBe("REQUEST_CHANGES");
      expect(t.checks[2]!.conclusion).toBe("failure");
    });

    it("removes the needs-human label when the bot itself approves", async () => {
      t.settings.maxRounds = 1;
      await push();
      await t.finish("thr_1", medium());
      expect(t.state.labels.has("needs-human")).toBe(true);
      await pushAt(SHA2);
      await t.finish("thr_2", verifyResult({}));
      expect(t.state.labels.has("needs-human")).toBe(true);
      await pushAt(SHA3);
      await t.finish("thr_3", verifyResult({ items: [{ id: "R1", status: "fixed", note: "" }] }));
      expect(t.checks[2]!.conclusion).toBe("success");
      expect(t.state.labels.has("needs-human")).toBe(false);
    });

    it("requires scores in a full review and nudges a thread that stops before the skeptic pass", async () => {
      await push();
      const { scores: _scores, ...noScores } = approve;
      expect(await t.service.submit("thr_1", noScores as Submission)).toMatchObject({ ok: false });
      await t.service.submit("thr_1", approve);
      await t.service.onThreadSettled("thr_1", "completed");
      expect(t.threadLog[0]).toMatch(/^send thr_1 You ended your turn/);
      expect(t.store.get(1)!.status).toBe("running");
      await t.service.onThreadSettled("thr_1", "completed");
      expect(t.store.get(1)!.status).toBe("failed");
      expect(t.checks[0]!.conclusion).toBe("failure");
    });

    it("labels inline findings with stable item ids", async () => {
      await push();
      await t.finish("thr_1", failing);
      expect(t.reviews[0]!.comments).toEqual([expect.objectContaining({ body: expect.stringMatching(/^\*\*R1\*\* \*\*\[high\]\*\*/) })]);
      expect(t.reviews[0]!.body).toContain("| R1 | high | **open** | Guard (a.cs:2) |");
      expect(t.reviews[0]!.body).toContain("dispute:");
    });

    it("blocks only on open high or medium items; lows never block", async () => {
      await push();
      await t.finish("thr_1", approve); // two lows
      expect(t.checks[0]!.conclusion).toBe("success");
      expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items).toHaveLength(2);

      await pushAt(SHA2);
      await t.finish("thr_2", verifyResult({ findings: medium().findings }));
      expect(t.reviews[1]!.event).toBe("REQUEST_CHANGES");
      expect(t.checks[1]).toMatchObject({ conclusion: "failure", title: expect.stringContaining("R3") });

      await pushAt(SHA3);
      await t.finish("thr_3", verifyResult({ items: [{ id: "R3", status: "fixed", note: "" }] }));
      expect(t.reviews[2]!.event).toBe("APPROVE");
      expect(t.checks[2]!.conclusion).toBe("success");
    });

    it("refuses new verify-round findings unless high or medium and on a line the push changed", async () => {
      await push();
      await t.finish("thr_1", approve);
      await pushAt(SHA2);
      await t.finish(
        "thr_2",
        verifyResult({
          findings: [
            { severity: "low", rule: "Style / naming", title: "Low in push", body: "x", path: "a.cs", line: 2 },
            { severity: "high", rule: "Correctness / bug", title: "Outside push", body: "x", path: "a.cs", line: 3 },
            { severity: "high", rule: "Correctness / bug", title: "No location", body: "x" },
          ],
        }),
      );
      expect(t.gitCalls).toContain(`diff ${SHA1}..${SHA2}`);
      expect(t.reviews[1]!.event).toBe("APPROVE");
      expect(t.reviews[1]!.comments).toEqual([]);
      expect(t.reviews[1]!.body).toContain("3 new finding(s) were not added");
      expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items).toHaveLength(2);

      await pushAt(SHA3);
      await t.finish("thr_3", verifyResult({ findings: medium().findings }));
      expect(t.reviews[2]!.comments).toEqual([expect.objectContaining({ path: "a.cs", line: 2, body: expect.stringContaining("**R3**") })]);
    });

    it("does not accept a verify finding on a line only a merged-in base change touched", async () => {
      await push();
      await t.finish("thr_1", approve);
      // The push only added lines to a file that is not part of the pull request.
      t.state.pushDiff = "diff --git a/base.cs b/base.cs\n--- a/base.cs\n+++ b/base.cs\n@@ -0,0 +1 @@\n+x\n";
      await pushAt(SHA2);
      await t.finish("thr_2", verifyResult({ findings: medium({ path: "base.cs", line: 1 }).findings }));
      expect(t.reviews[1]!.event).toBe("APPROVE");
    });

    describe("disputes", () => {
      const disputeOn = (replies: Parameters<typeof botThread>[1]) => {
        t.state.threads = [botThread("R1", replies)];
      };
      const start = async () => {
        await push();
        await t.finish("thr_1", medium());
        expect(t.checks[0]!.conclusion).toBe("failure");
      };

      it("rules on an author's dispute in the next verify round and drops the item", async () => {
        await start();
        disputeOn([{ author: "author", body: "dispute: this is unchanged code, the loop predates the PR" }]);
        await pushAt(SHA2);
        expect(t.store.get(2)!.disputed).toEqual(["R1"]);
        expect(t.spawned[1]!.prompt).toContain("R1 disputed by author:\nthis is unchanged code");
        await t.finish("thr_2", verifyResult({ disputes: [{ id: "R1", ruling: "dropped", reason: "Unchanged." }] }));
        expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items[0]!.status).toBe("disputed-dropped");
        expect(t.reviews[1]!.event).toBe("APPROVE");
        expect(t.resolvedThreads).toEqual(["PRRT_R1"]);
      });

      it("counts a dispute from a listed bot, but not from other bots or from itself", async () => {
        t.settings.disputeBots = ["agent-bot", "bb-review"];
        await start();
        t.state.threads = [
          botThread("R1", [
            { author: "ci[bot]", authorIsBot: true, body: "dispute: misread" },
            { author: "bb-review[bot]", authorIsBot: true, body: "dispute: misread" },
            { author: "agent-bot[bot]", authorIsBot: true, body: "dispute: misread, see a.cs:2" },
          ]),
        ];
        await pushAt(SHA2);
        expect(t.store.get(2)!.disputed).toEqual(["R1"]);
        expect(t.spawned[1]!.prompt).toContain("R1 disputed by agent-bot[bot]:\nmisread, see a.cs:2");
      });

      it("ignores a bot's dispute when no bot is listed", async () => {
        await start();
        disputeOn([{ author: "agent-bot[bot]", authorIsBot: true, body: "dispute: misread" }]);
        await pushAt(SHA2);
        expect(t.store.get(2)!.disputed).toEqual([]);
      });

      it("keeps an upheld item open and never rules on it again", async () => {
        await start();
        disputeOn([{ author: "author", body: "dispute: not worth it" }]);
        await pushAt(SHA2);
        await t.finish("thr_2", verifyResult({ disputes: [{ id: "R1", ruling: "upheld", reason: "Weak reason." }] }));
        expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items[0]!.status).toBe("disputed-upheld");
        expect(t.reviews[1]!.event).toBe("REQUEST_CHANGES");
        expect(t.resolvedThreads).toEqual([]);

        disputeOn([{ author: "author", body: "dispute: not worth it" }, { author: "author", body: "dispute: misread, really" }]);
        await pushAt(SHA3);
        expect(t.store.get(3)!.disputed).toEqual([]);
        expect(t.spawned[2]!.prompt).not.toContain("Disputes to rule on");
        // A ruling the plugin did not ask for is ignored.
        await t.finish("thr_3", verifyResult({ disputes: [{ id: "R1", ruling: "dropped", reason: "Changed my mind." }] }));
        expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items[0]!.status).toBe("disputed-upheld");
      });

      it("breaks a tie by keeping high or medium and dropping low", async () => {
        await push();
        await t.finish(
          "thr_1",
          submissionSchema.parse({
            ...approve,
            findings: [medium().findings[0], { severity: "low", rule: "Style / naming", title: "Name", body: "x", path: "a.cs", line: 2 }],
          }),
        );
        t.state.threads = [
          botThread("R1", [{ author: "author", body: "dispute: misread" }]),
          botThread("R2", [{ author: "author", body: "dispute: misread" }]),
        ];
        await pushAt(SHA2);
        await t.finish(
          "thr_2",
          verifyResult({
            disputes: [
              { id: "R1", ruling: "tie", reason: "Unclear." },
              { id: "R2", ruling: "tie", reason: "Unclear." },
            ],
          }),
        );
        expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items.map((item) => item.status)).toEqual([
          "disputed-upheld",
          "disputed-dropped",
        ]);
      });

      it("ignores disputes from people who may not run /review and from bots", async () => {
        await start();
        disputeOn([
          { author: "stranger", body: "dispute: misread" },
          { author: "ci[bot]", body: "dispute: misread", authorIsBot: true },
        ]);
        await pushAt(SHA2);
        expect(t.store.get(2)!.disputed).toEqual([]);
        await t.finish("thr_2", verifyResult({ disputes: [{ id: "R1", ruling: "dropped", reason: "x" }] }));
        expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items[0]!.status).toBe("open");
        expect(t.reviews[1]!.event).toBe("REQUEST_CHANGES");
      });

      it("never raises a dropped item again, even in a full review", async () => {
        await start();
        disputeOn([{ author: "owner", body: "Looks fine to me.\ndispute: duplicate of the base-branch fix" }]);
        await pushAt(SHA2);
        await t.finish("thr_2", verifyResult({ disputes: [{ id: "R1", ruling: "dropped", reason: "Duplicate." }] }));
        t.state.pr.head.sha = SHA3;
        await command();
        expect(t.spawned[2]!.prompt).toContain("R1 [medium] [disputed-dropped]");
        // The same finding again, by wording and by id.
        await t.finish("thr_3", submissionSchema.parse({ ...approve, findings: [...medium().findings, ...medium({ title: "Reworded", sameAs: "R1" }).findings] }));
        expect(t.reviews[2]!.event).toBe("APPROVE");
        expect(t.reviews[2]!.comments).toEqual([]);
        expect(t.reviews[2]!.body).toContain("2 finding(s) repeated an item already dropped");
        expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items).toHaveLength(1);
      });
    });

    describe("the round limit", () => {
      beforeEach(() => {
        t.settings.maxRounds = 3;
        t.settings.stopAtRoundLimit = true;
      });
      const stillOpen = verifyResult({ items: [{ id: "R1", status: "open", note: "Not yet." }] });

      it("after two verify rounds with blocking items open, labels needs-human and stops push reviews", async () => {
        await push();
        await t.finish("thr_1", medium());
        await pushAt(SHA2);
        await t.finish("thr_2", stillOpen);
        expect(t.state.labels.size).toBe(0);
        await pushAt(SHA3);
        await t.finish("thr_3", stillOpen);
        expect(t.store.get(3)!.mode).toBe("verify");
        expect(t.state.labels.has("needs-human")).toBe(true);
        expect(t.reviews[2]!.body).toContain("Human review needed");
        expect(t.reviews[2]!.body).toContain("Automatic reviews stopped");

        expect(await pushAt(SHA4)).toMatchObject({ status: "skipped" });
        expect(t.spawned).toHaveLength(3);
      });

      it("resets on an authorized /review, which removes the label and runs a full review", async () => {
        await push();
        await t.finish("thr_1", medium());
        for (const sha of [SHA2, SHA3]) {
          await pushAt(sha);
          await t.finish(`thr_${sha === SHA2 ? 2 : 3}`, stillOpen);
        }
        t.state.pr.head.sha = SHA4;
        expect(await command()).toMatchObject({ status: "started" });
        expect(t.state.labels.has("needs-human")).toBe(false);
        expect(t.store.get(4)!.mode).toBe("full");
        await t.finish("thr_4", medium({ sameAs: "R1" }));
        // A new streak: one round so far, so the next push is reviewed.
        expect(t.store.consecutiveChangeRequests({ repo: "o/r", pr: 7 })).toBe(1);
        expect(await pushAt("5".repeat(40))).toMatchObject({ status: "started" });
      });

      it("resets on a human approval", async () => {
        await push();
        await t.finish("thr_1", medium());
        for (const [index, sha] of [SHA2, SHA3].entries()) {
          await pushAt(sha);
          await t.finish(`thr_${index + 2}`, stillOpen);
        }
        expect(await t.service.mirrorApproval({ repo: "o/r", number: 7, sha: SHA3, approver: "owner" })).toMatchObject({ status: "approved" });
        expect(t.state.labels.has("needs-human")).toBe(false);
        expect(await pushAt(SHA4)).toMatchObject({ status: "started" });
      });
    });

    describe("review feedback (PR #1)", () => {
      it("reopens a fixed item a verify round reports as a regression with sameAs", async () => {
        await push();
        await t.finish("thr_1", medium());
        await pushAt(SHA2);
        await t.finish("thr_2", verifyResult({ items: [{ id: "R1", status: "fixed", note: "" }] }));
        expect(t.checks[1]!.conclusion).toBe("success");
        await pushAt(SHA3);
        const prompt = t.spawned[2]!.prompt;
        expect(prompt).toContain("reintroduces is a regression: submit it as a finding with `sameAs`");
        expect(prompt).toContain("`disputed-dropped` items are closed for good");
        expect(prompt).not.toContain("never raise a closed item again");
        await t.finish("thr_3", verifyResult({ findings: medium({ title: "Back again", sameAs: "R1" }).findings }));
        expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items).toEqual([expect.objectContaining({ id: "R1", status: "open" })]);
        expect(t.checks[2]!.conclusion).toBe("failure");
      });

      it("reopens a fixed item when a push deletes its fix, though the push adds no line", async () => {
        await push();
        await t.finish("thr_1", medium());
        await pushAt(SHA2);
        await t.finish("thr_2", verifyResult({ items: [{ id: "R1", status: "fixed", note: "" }] }));
        expect(t.checks[1]!.conclusion).toBe("success");
        t.state.pushDiff = "diff --git a/a.cs b/a.cs\n--- a/a.cs\n+++ b/a.cs\n@@ -2 +1,0 @@\n-guard\n";
        await pushAt(SHA3);
        expect(t.spawned[2]!.prompt).toContain("that reopens it wherever it is");
        await t.finish("thr_3", verifyResult({ findings: medium({ title: "Guard deleted", sameAs: "R1", line: 1 }).findings }));
        expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items).toEqual([expect.objectContaining({ id: "R1", status: "open" })]);
        expect(t.checks[2]!.conclusion).toBe("failure");
      });

      it("ignores a verify finding on a line that is only context in the PR patch (merged-in base code)", async () => {
        await push();
        await t.finish("thr_1", approve);
        // The push (a merge of main) adds line 3, which the PR patch shows as unchanged context.
        t.state.pushDiff = "diff --git a/a.cs b/a.cs\n--- a/a.cs\n+++ b/a.cs\n@@ -2,0 +3 @@\n+c\n";
        await pushAt(SHA2);
        await t.finish("thr_2", verifyResult({ findings: medium({ line: 3 }).findings }));
        expect(t.reviews[1]!.event).toBe("APPROVE");
        expect(t.reviews[1]!.body).toContain("1 new finding(s) were not added");
        // The same push line, once the PR patch adds it, is accepted.
        t.state.prPatch = "@@ -1,2 +1,4 @@\n a\n+b\n+c\n d";
        await pushAt(SHA3);
        await t.finish("thr_3", verifyResult({ findings: medium({ line: 3 }).findings }));
        expect(t.reviews[2]!.event).toBe("REQUEST_CHANGES");
      });

      describe("findings from before the ledger", () => {
        const legacy = (resolved = false): ReviewThread => ({
          id: "PRRT_legacy",
          path: "a.cs",
          line: 2,
          isResolved: resolved,
          isOutdated: false,
          comments: [{ author: "bb-review[bot]", authorIsBot: true, body: "**[high]** `Netcode / authority` **Guard**\n\nMissing.", createdAt: "2026-01-01T00:00:00Z" }],
        });

        it("makes the first ledger review carry still-valid earlier findings into the ledger", async () => {
          t.state.threads = [legacy(), legacy(true)];
          await push();
          expect(t.store.get(1)!.earlier).toEqual(["T1"]);
          expect(t.spawned[0]!.prompt).toContain("Exception: findings from before the ledger (T1)");
          // Mentioning it only in a rationale is refused.
          const refused = await t.service.submit("thr_1", approve);
          expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("T1") });
          const carried = submissionSchema.parse({ ...failing, findings: [{ ...failing.findings[0], carriedFrom: "T1" }] });
          // A skeptic "duplicate" of its own earlier thread does not drop a carried finding.
          expect(await t.service.submit("thr_1", carried)).toMatchObject({ ok: true, message: expect.stringContaining("(carriedFrom T1)") });
          await t.service.submitSkeptic("thr_1", {
            dismissals: [{ finding: 1, reason: "duplicate", explanation: "T1 already says this." }],
          });
          expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items).toEqual([expect.objectContaining({ id: "R1", severity: "high", status: "open" })]);
          expect(t.reviews[0]!.comments[0]).toMatchObject({ body: expect.stringContaining("Carried over from an earlier review thread") });
          expect(t.checks[0]!.conclusion).toBe("failure");
        });

        it("accepts an earlier finding explained as fixed, and asks only the first ledger review", async () => {
          t.state.threads = [legacy()];
          await push();
          await t.finish("thr_1", submissionSchema.parse({ ...approve, earlierThreads: [{ thread: "T1", status: "fixed", note: "Guard added." }] }));
          expect(t.checks[0]!.conclusion).toBe("success");
          t.state.pr.head.sha = SHA2;
          await t.service.requestReview({ repo: "o/r", number: 7, trigger: "command", commenter: "author" });
          expect(t.store.get(2)!.earlier).toEqual([]);
          expect(t.spawned[1]!.prompt).not.toContain("Exception: findings from before the ledger");
        });
      });

      describe("a restart between saving the ledger and posting", () => {
        const crashAfterSave = (pendingReviewId: number) => {
          const confirmed = t.store.ledger({ repo: "o/r", pr: 7 })!;
          t.store.saveLedger({ repo: "o/r", pr: 7 }, {
            reviewedSha: SHA2,
            nextId: 3,
            items: [...confirmed.items, { id: "R2", severity: "high", rule: "", title: "Unposted", body: "b", status: "open" }],
            pending: { reviewId: pendingReviewId, sha: SHA2, previous: confirmed },
          });
          return confirmed;
        };

        it("rolls the baseline back when the review never reached GitHub", async () => {
          await push();
          await t.finish("thr_1", medium());
          const confirmed = crashAfterSave(99);
          await pushAt(SHA3);
          expect(t.store.get(2)).toMatchObject({ mode: "verify", sinceSha: SHA1 });
          expect(t.store.ledger({ repo: "o/r", pr: 7 })).toEqual(confirmed);
        });

        it("keeps the baseline when the review did reach GitHub", async () => {
          await push();
          await t.finish("thr_1", medium());
          crashAfterSave(99);
          t.state.extraReviews = [{ user: { login: "bb-review[bot]" }, commit_id: SHA2, body: "review\n\n<!-- bb-review:99 -->" }];
          await pushAt(SHA3);
          expect(t.store.get(2)).toMatchObject({ mode: "verify", sinceSha: SHA2 });
          const ledger = t.store.ledger({ repo: "o/r", pr: 7 })!;
          expect(ledger.pending).toBeUndefined();
          expect(ledger.items.map((item) => item.id)).toEqual(["R1", "R2"]);
        });

        it("does not trust a marker from someone else or on another commit", async () => {
          await push();
          await t.finish("thr_1", medium());
          crashAfterSave(99);
          t.state.extraReviews = [
            { user: { login: "author" }, commit_id: SHA2, body: "<!-- bb-review:99 -->" },
            { user: { login: "bb-review[bot]" }, commit_id: SHA3, body: "<!-- bb-review:99 -->" },
          ];
          await pushAt(SHA3);
          expect(t.store.get(2)!.sinceSha).toBe(SHA1);
        });

        it("fails the review when GitHub cannot confirm the pending post", async () => {
          await push();
          await t.finish("thr_1", medium());
          crashAfterSave(99);
          t.state.failListReviews = true;
          expect(await pushAt(SHA3)).toMatchObject({ status: "failed" });
          expect(t.checks[1]!.conclusion).toBe("failure");
        });

        it("marks every posted review and leaves no pending ledger behind", async () => {
          await push();
          await t.finish("thr_1", medium());
          expect(t.reviews[0]!.body).toContain("<!-- bb-review:1 -->");
          expect(t.store.ledger({ repo: "o/r", pr: 7 })!.pending).toBeUndefined();
        });
      });

      it("states the plugin's verdict rule over the rubric's in both modes", async () => {
        t.state.files.set(".github/review-rubric.md", "The bot requests changes if any finding is high severity or any criterion scores below 2.");
        await push();
        await t.finish("thr_1", medium());
        await pushAt(SHA2);
        for (const prompt of [t.spawned[0]!.prompt, t.spawned[1]!.prompt]) {
          expect(prompt).toContain("## How the verdict is decided (this plugin's rule; it overrides the rubric)");
          expect(prompt).toContain("`low` findings stay as comments and never block");
          expect(prompt).toContain("this section wins");
          const rule = prompt.indexOf("## How the verdict is decided");
          expect(rule).toBeGreaterThan(-1);
          expect(rule).toBeLessThan(prompt.indexOf("## Rubric"));
        }
      });

      it("treats an un-prefixed reply as discussion, and says how to dispute while items block", async () => {
        await push();
        await t.finish("thr_1", medium());
        expect(t.reviews[0]!.body).toContain("reply on its thread with a line starting `dispute: <reason>`");
        expect(t.reviews[0]!.body).toContain("Replies without the `dispute:` prefix are read as discussion only");
        t.state.threads = [botThread("R1", [{ author: "author", body: "I disagree, this loop is fine because the caller pads the array." }])];
        await pushAt(SHA2);
        expect(t.store.get(2)!.disputed).toEqual([]);
        const prompt = t.spawned[1]!.prompt;
        expect(prompt).not.toContain("Disputes to rule on");
        expect(prompt).toContain("R1 reply by author:\nI disagree, this loop is fine");
        // Discussion cannot drop the item.
        await t.finish("thr_2", verifyResult({ disputes: [{ id: "R1", ruling: "dropped", reason: "x" }] }));
        expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items[0]!.status).toBe("open");
        // No blocking items, no dispute instructions.
        await pushAt(SHA3);
        await t.finish("thr_3", verifyResult({ items: [{ id: "R1", status: "fixed", note: "" }] }));
        expect(t.reviews[2]!.body).not.toContain("dispute: <reason>");
      });
    });

    it("keeps the ledger across a restart", async () => {
      await push();
      await t.finish("thr_1", medium());
      const restarted = new ReviewStore(t.db, () => 0);
      expect(restarted.ledger({ repo: "o/r", pr: 7 })).toMatchObject({
        reviewedSha: SHA1,
        nextId: 2,
        items: [{ id: "R1", severity: "medium", status: "open" }],
      });
      expect(restarted.ledger({ repo: "o/r", pr: 8 })).toBeNull();
    });

    it("restores the ledger and fails the check when GitHub refuses the review", async () => {
      await push();
      await t.finish("thr_1", medium());
      const before = t.store.ledger({ repo: "o/r", pr: 7 });
      await pushAt(SHA2);
      t.state.failReview = true;
      await t.finish("thr_2", verifyResult({ items: [{ id: "R1", status: "fixed", note: "" }] }));
      expect(t.store.get(2)!.status).toBe("failed");
      expect(t.checks[1]!.conclusion).toBe("failure");
      expect(t.store.ledger({ repo: "o/r", pr: 7 })).toEqual(before);
    });

    it("restores nothing to a pull request that had no ledger when the first review is refused", async () => {
      t.state.failReview = true;
      await push();
      await t.finish("thr_1", medium());
      expect(t.checks[0]!.conclusion).toBe("failure");
      expect(t.store.ledger({ repo: "o/r", pr: 7 })).toBeNull();
    });

    it("fails the check, leaving the ledger alone, when a verify round cannot diff the push", async () => {
      await push();
      await t.finish("thr_1", medium());
      const before = t.store.ledger({ repo: "o/r", pr: 7 });
      await pushAt(SHA2);
      t.state.diffFails = true;
      await t.finish("thr_2", verifyResult({ items: [{ id: "R1", status: "fixed", note: "" }] }));
      expect(t.checks[1]!.conclusion).toBe("failure");
      expect(t.reviews).toHaveLength(1);
      expect(t.store.ledger({ repo: "o/r", pr: 7 })).toEqual(before);
    });

    it("keeps blocking items open across an empty push", async () => {
      await push();
      await t.finish("thr_1", medium());
      await pushAt(SHA2);
      t.state.pushDiff = "";
      await t.finish("thr_2", verifyResult({ findings: medium({ title: "New", severity: "high" }).findings }));
      expect(t.checks[1]!.conclusion).toBe("failure");
      expect(t.store.ledger({ repo: "o/r", pr: 7 })!.items.map((item) => item.id)).toEqual(["R1"]);
    });
  });
});
