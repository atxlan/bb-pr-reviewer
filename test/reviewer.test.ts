import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { compileTrailerPattern } from "../src/authorship.js";
import type { GitRunner } from "../src/git.js";
import { GitHubApiError, type PullRequest, type ReviewThread } from "../src/github.js";
import {
  ReviewService,
  type GitHubClient,
  type ResolvedSettings,
  type ThreadGateway,
} from "../src/reviewer.js";
import { DEFAULT_THREAD_BUDGETS } from "../src/prompt.js";
import { MIGRATIONS, ReviewStore } from "../src/store.js";
import { submissionSchema } from "../src/verdict.js";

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
    { severity: "medium", rule: "Perf / alloc", title: "Alloc", body: "Allocates.", path: "a.cs", line: 99 },
  ],
});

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
    permissions: new Map<string, string>([["owner", "write"], ["boss", "admin"], ["reader", "read"]]),
  };
  const requestedReviewers: string[] = [];
  const issueComments: string[] = [];
  const checks: Array<{ id: number; sha: string; conclusion?: string; title: string }> = [];
  const reviews: Array<{ event: string; body: string; comments: unknown[]; commitId: string }> = [];
  const github: GitHubClient = {
    getPull: async () => structuredClone(state.pr),
    listPullCommits: async () =>
      state.commits.map((message, index) => ({ sha: `c${index}`, commit: { message }, parents: [{}] })),
    listPullFiles: async () => [{ filename: "a.cs", status: "modified", patch: "@@ -1,2 +1,3 @@\n a\n+b\n c" }],
    listReviewThreads: async () => state.threads,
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
    createIssueComment: async (_repo, _number, body) => void issueComments.push(body),
    collaboratorPermission: async (_repo, login) => state.permissions.get(login) ?? "none",
    installationToken: async () => "token",
  };

  const gitCalls: string[] = [];
  const git: GitRunner = {
    fetchCommits: async (_path, _token, shas) => void gitCalls.push(`fetch ${shas.join(",")}`),
    addWorktree: async (_path, worktree) => void gitCalls.push(`add ${worktree}`),
    removeWorktree: async (_path, worktree) => void gitCalls.push(`remove ${worktree}`),
    mergeBase: async () => BASE,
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
  return {
    service,
    store,
    state,
    settings,
    requestedReviewers,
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

    expect(await t.service.submit("thr_1", approve)).toMatchObject({ ok: true });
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

  it("fails the check when the result requests changes", async () => {
    await push();
    const failing = submissionSchema.parse({
      ...approve,
      findings: [{ severity: "high", rule: "Netcode / authority", title: "Guard", body: "Missing." }],
    });
    await t.service.submit("thr_1", failing);
    expect(t.reviews[0]!.event).toBe("REQUEST_CHANGES");
    expect(t.checks[0]!.conclusion).toBe("failure");
  });

  it("accepts a result only once and only from a review thread", async () => {
    await push();
    expect(await t.service.submit("thr_other", approve)).toMatchObject({ ok: false });
    await t.service.submit("thr_1", approve);
    expect(await t.service.submit("thr_1", approve)).toMatchObject({ ok: false });
    expect(t.reviews).toHaveLength(1);
  });

  it("drops a result when the head moved", async () => {
    await push();
    t.state.pr.head.sha = SHA2;
    await t.service.submit("thr_1", approve);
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
    await t.service.submit("thr_1", approve);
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
    const failing = submissionSchema.parse({
      ...approve,
      findings: [{ severity: "high", rule: "Netcode / authority", title: "Guard", body: "Missing." }],
    });
    let round = 0;
    const run = async (submission: typeof approve) => {
      round += 1;
      t.state.pr.head.sha = String(round).repeat(40);
      await push();
      await t.service.submit(`thr_${round}`, submission);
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
      await run(approve);
      expect(t.checks[3]!.conclusion).toBe("success");
    });

    it("restarts the count after an approval", async () => {
      await run(failing);
      await run(approve);
      await run(failing);
      expect(t.requestedReviewers).toEqual([]);
      await run(failing);
      expect(t.requestedReviewers).toEqual(["alice", "bob"]);
    });

    it("does nothing when no reviewers are configured", async () => {
      t.settings.humanReviewers = [];
      await run(failing);
      await run(failing);
      expect(t.requestedReviewers).toEqual([]);
      expect(t.reviews[1]!.body).not.toContain("Human review needed");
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
    const failing = submissionSchema.parse({
      ...approve,
      findings: [{ severity: "high", rule: "Netcode / authority", title: "Guard", body: "Missing." }],
    });
    let round = 0;
    const nextHead = () => {
      round += 1;
      t.state.pr.head.sha = String(round).repeat(40);
    };
    const run = async (submission: typeof approve) => {
      nextHead();
      const outcome = await push();
      if (outcome.status === "started") await t.service.submit(outcome.threadId, submission);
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
      if (command.status === "started") await t.service.submit(command.threadId, approve);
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
    const failing = submissionSchema.parse({
      ...approve,
      findings: [{ severity: "high", rule: "Netcode / authority", title: "Guard", body: "Missing." }],
    });

    it("approves and passes the check when a writer approves the head", async () => {
      await push();
      await t.service.submit("thr_1", failing);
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
        if (outcome.status === "started") await t.service.submit(outcome.threadId, failing);
      }
      t.state.pr.head.sha = "3".repeat(40);
      expect((await push()).status).toBe("skipped");
      expect(await approveBy("owner")).toMatchObject({ status: "approved" });
      t.state.pr.head.sha = "4".repeat(40);
      expect((await push()).status).toBe("started");
    });
  });
});
