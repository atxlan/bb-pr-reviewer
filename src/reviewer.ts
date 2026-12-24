// Review orchestration: from a trigger to a posted review and check run.
//
// Every dependency is injected, so the whole flow runs in tests without bb,
// GitHub, or git.
import { join } from "node:path";
import {
  describeAuthorship,
  selectReviewer,
  tallyAuthorship,
  type ReviewerSettings,
  type TrailerPatterns,
} from "./authorship.js";
import { CODEOWNERS_PATHS, mayTriggerReview, parseCodeownersUsers } from "./codeowners.js";
import { anchorFor, commentableLines, pullAddedLines, type CommentableLines } from "./diff.js";
import type { GitRunner } from "./git.js";
import {
  GitHubApiError,
  type CheckConclusion,
  type GitHubApp,
  type PullRequest,
  type PullSummary,
  type ReviewCommentInput,
} from "./github.js";
import {
  addedLines,
  applyReview,
  chooseMode,
  collectDiscussion,
  collectDisputes,
  earlierFindingThreads,
  intersectLines,
  parseDispute,
  parseItemId,
  unaccountedThreads,
  type Ledger,
} from "./ledger.js";
import {
  buildPrompt,
  buildSkepticPrompt,
  NUDGE_PROMPT,
  SKEPTIC_NUDGE_PROMPT,
  type PromptThread,
  type RecentPulls,
  type ThreadBudgets,
} from "./prompt.js";
import type { ReviewRecord, ReviewStore, ReviewTrigger } from "./store.js";
import {
  applySkeptic,
  computeVerdict,
  renderFinding,
  renderReviewBody,
  SEVERITY_ORDER,
  submissionSchema,
  verdictHeadline,
  type Finding,
  type RoundLimit,
  type SkepticPass,
  type Submission,
} from "./verdict.js";

/** Added when the round limit is reached; removed by `/review` or a human approval. */
export const NEEDS_HUMAN_LABEL = "needs-human";

export interface ResolvedSettings {
  /** Lowercased `owner/repo` to bb project id. */
  repos: Map<string, string>;
  reviewers: ReviewerSettings;
  patterns: TrailerPatterns;
  rubricPath: string;
  rulebookPath: string;
  threadBudgets: ThreadBudgets;
  checkName: string;
  timeoutMs: number;
  permissionMode: "accept-edits" | "auto" | "full";
  archiveThreads: boolean;
  /** GitHub logins allowed to run `/review` besides the author and code owners. */
  reviewCommandUsers: string[];
  /**
   * Bot logins (without `[bot]`) whose `dispute:` replies count, e.g. the agent that authors the
   * pull requests. They may dispute only: bots never run `/review`, so they can't reset the round
   * limit, and this bot's own login never counts.
   */
  disputeBots: string[];
  /** GitHub logins asked to review once the round limit is reached. Empty turns it off. */
  humanReviewers: string[];
  /**
   * The round limit: reviews in a row that requested changes (the full review
   * plus the verify-only rounds after it) before the pull request is labelled
   * `needs-human` and humans are asked.
   */
  maxRounds: number;
  /** Stop reviewing pushes at the round limit until a `/review` or a human approval. */
  stopAtRoundLimit: boolean;
  /** Approve and pass the check when a person with write access approves the head commit. */
  mirrorHumanApproval: boolean;
}

/** Bot logins for `disputeBots`: GitHub usernames, with or without the `[bot]` suffix. */
export function parseBotLogins(value: string): string[] {
  return parseLogins(value.replace(/\[bot\]/gi, ""));
}

/** Parse a comma- or whitespace-separated list of GitHub logins; throws on an invalid one. */
export function parseLogins(value: string): string[] {
  const seen = new Set<string>();
  const logins: string[] = [];
  for (const raw of value.split(/[\s,]+/)) {
    const login = raw.replace(/^@/, "");
    if (login === "") continue;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) {
      throw new Error(`\`${raw}\` is not a GitHub username`);
    }
    if (seen.has(login.toLowerCase())) continue;
    seen.add(login.toLowerCase());
    logins.push(login);
  }
  return logins;
}

export type GitHubClient = Pick<
  GitHubApp,
  | "getPull"
  | "listPullCommits"
  | "listRecentPulls"
  | "listPullFiles"
  | "listReviewThreads"
  | "resolveThread"
  | "appSlug"
  | "getFileText"
  | "createCheckRun"
  | "completeCheckRun"
  | "createReview"
  | "listReviews"
  | "requestReviewer"
  | "addLabel"
  | "removeLabel"
  | "createIssueComment"
  | "collaboratorPermission"
  | "installationToken"
>;

export interface ThreadInfo {
  id: string;
  status: string;
}

export interface ThreadGateway {
  spawn(args: {
    projectId: string;
    hostId: string;
    path: string;
    prompt: string;
    title: string;
    providerId: string;
    model: string;
    permissionMode: ResolvedSettings["permissionMode"];
    reviewId: number;
  }): Promise<ThreadInfo>;
  send(threadId: string, text: string): Promise<void>;
  /** Null when the thread no longer exists. */
  get(threadId: string): Promise<ThreadInfo | null>;
  stop(threadId: string): Promise<void>;
  archive(threadId: string): Promise<void>;
}

export interface ProjectCheckout {
  path: string;
  hostId: string;
}

export interface ReviewDeps {
  github: () => Promise<GitHubClient>;
  git: GitRunner;
  store: ReviewStore;
  threads: ThreadGateway;
  /** The project's default checkout on the bb server. */
  projectCheckout: (projectId: string) => Promise<ProjectCheckout>;
  settings: () => Promise<ResolvedSettings>;
  worktreeRoot: string;
  log: { info(message: string): void; warn(message: string): void; error(message: string): void };
  now?: () => number;
}

export type RequestOutcome =
  | { status: "started"; reviewId: number; threadId: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reviewId: number; reason: string };

export type ApprovalOutcome =
  | { status: "approved"; reviewId: number }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reviewId: number; reason: string };

export type SubmitOutcome = { ok: true; message: string } | { ok: false; message: string };

export type SettledOutcome = "completed" | "failed" | "archived" | "deleted" | "cancelled";

const RERUN_HINT = "Comment `/review` on the pull request to run the review again.";
const IDLE_GRACE_MS = 2 * 60_000;
const LAUNCH_GRACE_MS = 15 * 60_000;
const CHECK_TEXT_LIMIT = 60_000;
/** Recent pull requests in the prompt: the newest 50 of each kind, merges from 7 days before this one opened. */
const RECENT_PULLS_LIMIT = 50;
const RECENT_PULLS_WINDOW_MS = 7 * 24 * 60 * 60_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Hidden in each posted review body, so a restart can tell whether a review reached GitHub. */
function reviewMarker(reviewId: number): string {
  return `<!-- bb-review:${reviewId} -->`;
}

function isFork(pr: PullRequest): boolean {
  return pr.head.repo === null || pr.head.repo.full_name !== pr.base.repo.full_name;
}

export class ReviewService {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(private readonly deps: ReviewDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Run `task` after every earlier task for the same key has finished. */
  private serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.catch(() => undefined);
    this.chains.set(key, settled);
    void settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return next;
  }

  /**
   * Start a review of a pull request's current head.
   * `push` (new commits) and `open` (opened, reopened, ready for review) come
   * from a pull_request webhook, `command` from a `/review` comment (which
   * carries the commenter), `manual` from the CLI. Only `push` can be a
   * verify-only round; everything else is a full review.
   */
  requestReview(args: {
    repo: string;
    number: number;
    trigger: ReviewTrigger;
    commenter?: string;
  }): Promise<RequestOutcome> {
    return this.serialize(`${args.repo.toLowerCase()}#${args.number}`, () =>
      this.start(args),
    );
  }

  private async start(args: {
    repo: string;
    number: number;
    trigger: ReviewTrigger;
    commenter?: string;
  }): Promise<RequestOutcome> {
    const { deps } = this;
    const settings = await deps.settings();
    const projectId = settings.repos.get(args.repo.toLowerCase());
    if (projectId === undefined) {
      return { status: "skipped", reason: `${args.repo} is not in the repos setting` };
    }
    const github = await deps.github();
    const pr = await github.getPull(args.repo, args.number);
    const repo = pr.base.repo.full_name;
    // A refused `/review` says why on the pull request; otherwise nothing visible happens.
    const skip = async (reason: string): Promise<RequestOutcome> => {
      if (args.trigger === "command") await this.explainRefusal(github, repo, pr.number, args.commenter, reason);
      return { status: "skipped", reason };
    };
    if (pr.state !== "open") return skip("pull request is not open");
    if (isFork(pr)) return skip("pull request comes from a fork");
    if (pr.draft && (args.trigger === "push" || args.trigger === "open")) {
      return { status: "skipped", reason: "pull request is a draft" };
    }
    const defaultBranch = pr.base.repo.default_branch;

    if (args.trigger === "command") {
      const commenter = args.commenter ?? "";
      const codeowners = await this.codeowners(github, repo, defaultBranch);
      const allowed = new Set(settings.reviewCommandUsers.map((login) => login.toLowerCase()));
      if (!mayTriggerReview({ commenter, prAuthor: pr.user.login, codeowners, allowed })) {
        return skip(
          `${commenter || "the commenter"} is not the author, a code owner, or in the reviewCommandUsers setting`,
        );
      }
    }

    // Agents answering each review with another push can loop forever; humans take over.
    if (
      args.trigger === "push" &&
      settings.stopAtRoundLimit &&
      deps.store.consecutiveChangeRequests({ repo, pr: pr.number }) >= settings.maxRounds
    ) {
      return {
        status: "skipped",
        reason: `${settings.maxRounds} reviews in a row requested changes; comment \`/review\` to run another`,
      };
    }

    const sha = pr.head.sha;
    const active = deps.store.active({ repo, pr: pr.number });
    if (active.some((review) => review.sha === sha)) return skip("this commit is already being reviewed");
    for (const stale of active) await this.supersede(stale);
    // An accepted `/review` resets the round count (store.consecutiveChangeRequests), so the label goes too.
    if (args.trigger === "command") await this.clearNeedsHuman(github, repo, pr.number);

    const checkRunId = await github.createCheckRun(repo, {
      name: settings.checkName,
      headSha: sha,
      output: {
        title: "Review in progress",
        summary: "A bb reviewer thread is reading this pull request.",
      },
    });
    const review = deps.store.insert({
      repo,
      pr: pr.number,
      sha,
      trigger: args.trigger,
      projectId,
      checkRunId,
    });
    try {
      const threadId = await this.launch(review, pr, settings, github);
      deps.log.info(`review ${review.id}: ${repo}#${pr.number}@${sha.slice(0, 12)} started in ${threadId}`);
      return { status: "started", reviewId: review.id, threadId };
    } catch (error) {
      const reason = errorMessage(error);
      await this.fail(review.id, `The review could not start: ${reason}`);
      return { status: "failed", reviewId: review.id, reason };
    }
  }

  /**
   * A person approved a pull request. If they may approve it and the approval
   * is for the current head, the bot approves too and passes the check, so the
   * person's decision is not held up by the bot's.
   */
  mirrorApproval(args: {
    repo: string;
    number: number;
    sha: string;
    approver: string;
  }): Promise<ApprovalOutcome> {
    return this.serialize(`${args.repo.toLowerCase()}#${args.number}`, () =>
      this.approveFor(args),
    );
  }

  private async approveFor(args: {
    repo: string;
    number: number;
    sha: string;
    approver: string;
  }): Promise<ApprovalOutcome> {
    const { deps } = this;
    const settings = await deps.settings();
    if (!settings.mirrorHumanApproval) {
      return { status: "skipped", reason: "mirrorHumanApproval is off" };
    }
    const projectId = settings.repos.get(args.repo.toLowerCase());
    if (projectId === undefined) {
      return { status: "skipped", reason: `${args.repo} is not in the repos setting` };
    }
    const github = await deps.github();
    const pr = await github.getPull(args.repo, args.number);
    const repo = pr.base.repo.full_name;
    if (pr.state !== "open") return { status: "skipped", reason: "pull request is not open" };
    if (isFork(pr)) return { status: "skipped", reason: "pull request comes from a fork" };
    const sha = pr.head.sha;
    if (args.sha !== sha) {
      return { status: "skipped", reason: `${args.approver} approved an older commit` };
    }
    if (args.approver.toLowerCase() === pr.user.login.toLowerCase()) {
      return { status: "skipped", reason: "the author cannot approve their own pull request" };
    }
    const botLogin = `${(await github.appSlug()).toLowerCase()}[bot]`;
    if (args.approver.toLowerCase() === botLogin) {
      return { status: "skipped", reason: "the approval is the bot's own" };
    }
    // Only an approval GitHub itself would count: write access or higher.
    const permission = await github.collaboratorPermission(repo, args.approver);
    if (permission !== "admin" && permission !== "write") {
      return {
        status: "skipped",
        reason: `${args.approver} has ${permission} permission; approving needs write`,
      };
    }
    if (deps.store.approved({ repo, pr: pr.number, sha })) {
      return { status: "skipped", reason: "the bot already approved this commit" };
    }

    // The person has decided; a review still running would only overrule them.
    for (const active of deps.store.active({ repo, pr: pr.number })) {
      await this.supersede(active, {
        detail: `approved by ${args.approver}`,
        title: "Superseded by a human approval",
        summary: `\`${args.approver}\` approved this pull request, so this review was stopped.`,
      });
    }

    const summary =
      `\`${args.approver}\` approved this commit, so bb approves it too. ` +
      "No automated review was run for this approval.";
    const checkRunId = await github.createCheckRun(repo, {
      name: settings.checkName,
      headSha: sha,
      output: { title: "Approving", summary },
    });
    const review = deps.store.insert({
      repo,
      pr: pr.number,
      sha,
      trigger: "approval",
      projectId,
      checkRunId,
    });
    // No thread or worktree to clean up.
    deps.store.update(review.id, { cleaned: true });
    try {
      await github.createReview(repo, pr.number, {
        commitId: sha,
        event: "APPROVE",
        body: `## bb review: Approved by a person\n\n${summary}`,
        comments: [],
      });
      await this.completeCheck(
        review,
        "success",
        { title: `Approved by ${args.approver}`.slice(0, 250), summary },
        true,
      );
      deps.store.transition(review.id, "running", "posted", { detail: "approve" });
      // The approval resets the round count, so the pull request no longer needs a human.
      await this.clearNeedsHuman(github, repo, pr.number);
      deps.log.info(`review ${review.id}: mirrored ${args.approver}'s approval of ${repo}#${pr.number}`);
      return { status: "approved", reviewId: review.id };
    } catch (error) {
      const reason = errorMessage(error);
      await this.fail(review.id, `Approving after ${args.approver}'s approval failed: ${reason}`);
      return { status: "failed", reviewId: review.id, reason };
    }
  }

  private async clearNeedsHuman(github: GitHubClient, repo: string, number: number): Promise<void> {
    try {
      await github.removeLabel(repo, number, NEEDS_HUMAN_LABEL);
    } catch (error) {
      this.deps.log.warn(`${repo}#${number}: could not remove the ${NEEDS_HUMAN_LABEL} label: ${errorMessage(error)}`);
    }
  }

  private async explainRefusal(
    github: GitHubClient,
    repo: string,
    number: number,
    commenter: string | undefined,
    reason: string,
  ): Promise<void> {
    const mention = commenter ? `@${commenter} ` : "";
    try {
      await github.createIssueComment(repo, number, `${mention}\`/review\` did not run: ${reason}.`);
    } catch (error) {
      this.deps.log.warn(
        `${repo}#${number}: could not explain the skipped /review: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async codeowners(
    github: GitHubClient,
    repo: string,
    ref: string,
  ): Promise<Set<string>> {
    for (const path of CODEOWNERS_PATHS) {
      const text = await github.getFileText(repo, path, ref);
      if (text !== null) return parseCodeownersUsers(text);
    }
    return new Set();
  }

  private async launch(
    review: ReviewRecord,
    pr: PullRequest,
    settings: ResolvedSettings,
    github: GitHubClient,
  ): Promise<string> {
    const { deps } = this;
    const repo = review.repo;
    const defaultBranch = pr.base.repo.default_branch;

    const commits = await github.listPullCommits(repo, pr.number);
    const tally = tallyAuthorship(
      commits.map((commit) => ({
        message: commit.commit.message,
        parentCount: commit.parents.length,
      })),
      settings.patterns,
    );
    const reviewer = selectReviewer(tally, settings.reviewers);
    const authorship = describeAuthorship(tally);
    deps.store.update(review.id, {
      providerId: reviewer.providerId,
      model: reviewer.model,
      authorship,
    });

    // Always from the default branch, so a pull request cannot weaken its own gate.
    const rubric = await github.getFileText(repo, settings.rubricPath, defaultBranch);
    if (rubric === null) {
      throw new Error(`rubric \`${settings.rubricPath}\` was not found on \`${defaultBranch}\``);
    }
    const rulebook =
      settings.rulebookPath === ""
        ? null
        : await github.getFileText(repo, settings.rulebookPath, defaultBranch);
    const botLogin = `${(await github.appSlug()).toLowerCase()}[bot]`;
    const ledger = await this.settledLedger(github, { repo, pr: pr.number }, botLogin);
    const rawThreads = await github.listReviewThreads(repo, pr.number);
    const threads: PromptThread[] = rawThreads.map(
      (thread) => ({
        path: thread.path,
        line: thread.line,
        resolved: thread.isResolved,
        outdated: thread.isOutdated,
        rootByBot:
          thread.comments[0]?.authorIsBot === true &&
          thread.comments[0].author.toLowerCase() === botLogin,
        comments: thread.comments.map((comment) => ({ author: comment.author, body: comment.body })),
      }),
    );

    const checkout = await deps.projectCheckout(review.projectId);
    const token = await github.installationToken(repo);
    await deps.git.fetchCommits(checkout.path, token, [review.sha, pr.base.sha]);
    const worktree = join(
      deps.worktreeRoot,
      repo.replace("/", "__"),
      `pr-${pr.number}-${review.sha.slice(0, 12)}-r${review.id}`,
    );
    deps.store.update(review.id, { repoPath: checkout.path, worktree });
    await deps.git.addWorktree(checkout.path, worktree, review.sha);
    const mergeBaseSha =
      (await deps.git.mergeBase(checkout.path, pr.base.sha, review.sha)) ?? pr.base.sha;

    // A push is verify-only when the ledger's reviewed commit is still in the head's history.
    let reviewedShaIsAncestor = false;
    if (review.trigger === "push" && ledger !== null) {
      // After a force-push GitHub may no longer serve it; a local copy still counts.
      await deps.git.fetchCommits(checkout.path, token, [ledger.reviewedSha]).catch((error: unknown) => {
        deps.log.warn(`review ${review.id}: the reviewed commit could not be fetched: ${errorMessage(error)}`);
      });
      reviewedShaIsAncestor = await deps.git.isAncestor(checkout.path, ledger.reviewedSha, review.sha);
    }
    const { mode, why } = chooseMode({ trigger: review.trigger, ledger, reviewedShaIsAncestor });
    deps.log.info(`review ${review.id}: ${mode} review: ${why}`);

    // Disputes come from people who may run `/review`, on this bot's own finding threads.
    // Any other reply on an open item is discussion: context for the reviewer, never a ruling.
    let disputes: ReturnType<typeof collectDisputes> = [];
    let discussion: ReturnType<typeof collectDiscussion> = [];
    if (ledger?.items.some((item) => item.status === "open" || item.status === "disputed-upheld") === true) {
      const codeowners = await this.codeowners(github, repo, defaultBranch);
      const allowed = new Set(settings.reviewCommandUsers.map((login) => login.toLowerCase()));
      const ownBot = (await github.appSlug()).toLowerCase();
      const disputeBots = new Set(settings.disputeBots.map((login) => login.toLowerCase()).filter((login) => login !== ownBot));
      const botMayDispute = (login: string) => disputeBots.has(login.toLowerCase().replace(/\[bot\]$/, ""));
      const mayDispute = (reply: { author: string; authorIsBot: boolean }) =>
        reply.authorIsBot
          ? botMayDispute(reply.author)
          : mayTriggerReview({ commenter: reply.author, prAuthor: pr.user.login, codeowners, allowed });
      const disputeThreads = rawThreads.map((thread, index) => ({ rootByBot: threads[index]!.rootByBot, comments: thread.comments }));
      disputes = collectDisputes(disputeThreads, ledger, mayDispute);
      discussion = collectDiscussion(
        disputeThreads,
        ledger,
        (reply) => mayDispute(reply) && parseDispute(reply.body) !== null,
        undefined,
        botMayDispute,
      );
    }
    // The first ledger-backed review must account for this bot's open findings from before the ledger.
    const earlier = mode === "full" && ledger === null ? earlierFindingThreads(threads) : [];
    deps.store.update(review.id, {
      mode,
      ...(mode === "verify" && ledger !== null ? { sinceSha: ledger.reviewedSha } : {}),
      disputed: disputes.map((dispute) => dispute.itemId),
      earlier,
    });

    // Context for checks against other pull requests (duplicated work). A full review only: verify rounds
    // never raise a low finding. Optional: a failed fetch leaves the section out rather than failing the review.
    let recentPulls: RecentPulls | undefined;
    if (mode === "full") {
      try {
        const mergedSince = new Date(Date.parse(pr.created_at) - RECENT_PULLS_WINDOW_MS).toISOString();
        const recent = await github.listRecentPulls(repo, mergedSince, RECENT_PULLS_LIMIT);
        const others = (pull: PullSummary) => pull.number !== pr.number;
        recentPulls = {
          since: mergedSince,
          open: recent.open.filter(others).map((pull) => ({
            number: pull.number,
            title: pull.title,
            author: pull.user?.login ?? "unknown",
            draft: pull.draft,
          })),
          merged: recent.merged.filter(others).map((pull) => ({
            number: pull.number,
            title: pull.title,
            mergedAt: pull.merged_at ?? "",
          })),
        };
      } catch (error) {
        deps.log.warn(`review ${review.id}: recent pull requests could not be listed: ${errorMessage(error)}`);
      }
    }

    const prompt = buildPrompt({
      repo,
      number: pr.number,
      title: pr.title,
      body: pr.body,
      author: pr.user.login,
      baseRef: pr.base.ref,
      headRef: pr.head.ref,
      headSha: review.sha,
      mergeBaseSha,
      defaultBranch,
      rubric,
      rubricPath: settings.rubricPath,
      rulebook,
      rulebookPath: settings.rulebookPath,
      threads,
      budgets: settings.threadBudgets,
      mode,
      ...(mode === "verify" && ledger !== null ? { sinceSha: ledger.reviewedSha } : {}),
      ledger: ledger?.items ?? [],
      disputes,
      discussion,
      earlierThreads: earlier,
      ...(recentPulls === undefined ? {} : { recentPulls }),
    });
    const thread = await deps.threads.spawn({
      projectId: review.projectId,
      hostId: checkout.hostId,
      path: worktree,
      prompt,
      title: `Review ${repo}#${pr.number} @ ${review.sha.slice(0, 7)}`,
      providerId: reviewer.providerId,
      model: reviewer.model,
      permissionMode: settings.permissionMode,
      reviewId: review.id,
    });
    deps.store.update(review.id, { threadId: thread.id });
    return thread.id;
  }

  /**
   * The reviewer thread's structured result, already schema-validated. A review
   * with findings, full or verify-only, is held as a draft and answered with
   * the skeptic pass; one without is posted now.
   */
  async submit(threadId: string, submission: Submission): Promise<SubmitOutcome> {
    const { deps } = this;
    const review = deps.store.byThread(threadId);
    if (review === null) {
      return { ok: false, message: "This thread is not a pull request review." };
    }
    if (review.status !== "running") {
      return { ok: false, message: `This review is already ${review.status}; nothing was recorded.` };
    }
    if (review.draft !== null) {
      return { ok: false, message: "Your draft is already recorded. Run the skeptic pass and submit it with its own tool." };
    }
    if (review.mode === "full" && submission.scores === undefined) {
      return { ok: false, message: "A full review needs `scores` for every criterion. Submit again with them." };
    }
    const missing = review.mode === "full" ? unaccountedThreads(review.earlier, submission) : [];
    if (missing.length > 0) {
      return {
        ok: false,
        message:
          `Account for every earlier finding thread you were asked about (${missing.join(", ")}): ` +
          "carry each one that still applies into `findings` with `carriedFrom`, or list it in `earlierThreads` as `fixed` or `wrong` with a note. Submit again.",
      };
    }
    if (submission.findings.length > 0) {
      // Conditional on still running, so a superseded review cannot take a draft.
      const drafted = deps.store.transition(review.id, "running", "running", { draft: JSON.stringify(submission) });
      if (!drafted) return { ok: false, message: "This review is no longer running; nothing was recorded." };
      return { ok: true, message: buildSkepticPrompt(submission.findings) };
    }
    const claimed = deps.store.transition(review.id, "running", "submitted", {
      result: JSON.stringify(submission),
    });
    if (!claimed) {
      return { ok: false, message: `This review is no longer running; nothing was recorded.` };
    }
    await this.finalize(review, submission, []);
    return { ok: true, message: "Review recorded. Stop now; there is nothing else to do." };
  }

  /** The skeptic pass over a draft: drop what it dismissed, lower what it downgraded, post the rest. */
  async submitSkeptic(threadId: string, pass: SkepticPass): Promise<SubmitOutcome> {
    const { deps } = this;
    const review = deps.store.byThread(threadId);
    if (review === null) {
      return { ok: false, message: "This thread is not a pull request review." };
    }
    if (review.status !== "running" || review.draft === null) {
      return { ok: false, message: "There is no draft review waiting for a skeptic pass." };
    }
    const draft = submissionSchema.parse(JSON.parse(review.draft));
    const { kept, dismissed } = applySkeptic(draft.findings, pass);
    const submission: Submission = { ...draft, findings: kept };
    const claimed = deps.store.transition(review.id, "running", "submitted", {
      result: JSON.stringify({ ...submission, dismissed }),
    });
    if (!claimed) return { ok: false, message: "This review is no longer running; nothing was recorded." };
    await this.finalize(review, submission, dismissed);
    return { ok: true, message: "Review recorded. Stop now; there is nothing else to do." };
  }

  private async finalize(
    review: ReviewRecord,
    submission: Submission,
    dismissed: ReadonlyArray<{ finding: Finding; reason: string }>,
  ): Promise<void> {
    const { deps } = this;
    const key = { repo: review.repo, pr: review.pr };
    try {
      const github = await deps.github();
      const pr = await github.getPull(review.repo, review.pr);
      // A result is only ever posted for the commit it was computed on.
      if (pr.head.sha !== review.sha || pr.state !== "open") {
        const why = pr.state !== "open" ? "the pull request was closed" : "the head moved";
        if (deps.store.transition(review.id, "submitted", "dropped", { detail: why })) {
          await this.completeCheck(review, "cancelled", {
            title: "Review dropped",
            summary: `The review finished after ${why}, so its result was not posted.`,
          });
        }
        return;
      }

      const current = deps.store.get(review.id) ?? review;
      const mode = current.mode ?? "full";
      const files = await github.listPullFiles(review.repo, review.pr);
      // Where inline comments may go (including context lines).
      const lines = commentableLines(files);
      let pushLines: CommentableLines | null = null;
      if (mode === "verify") {
        if (current.sinceSha === null || current.repoPath === null) {
          throw new Error("a verify-only round lost the commit it compares with");
        }
        // Lines the push added that the pull request itself adds. Context lines in the PR patch
        // are excluded: after a merge of the base branch they can be base-branch code.
        pushLines = intersectLines(
          addedLines(await deps.git.diff(current.repoPath, current.sinceSha, review.sha)),
          pullAddedLines(files),
        );
      }
      const botLogin = `${(await github.appSlug()).toLowerCase()}[bot]`;
      const previous = await this.settledLedger(github, key, botLogin);
      const applied = applyReview({
        ledger: previous,
        mode,
        headSha: review.sha,
        submission,
        disputed: current.disputed,
        pushLines,
        duplicates: dismissed.flatMap(({ finding, reason }) => (reason === "duplicate" ? [finding] : [])),
      });
      const verdict = computeVerdict(applied.ledger.items);

      const raised = [...applied.raised].sort(
        (a, b) => SEVERITY_ORDER[a.item.severity] - SEVERITY_ORDER[b.item.severity],
      );
      const inline: ReviewCommentInput[] = [];
      const general: Array<{ id: string; finding: Finding }> = [];
      for (const { item, finding } of raised) {
        const anchor = anchorFor(finding, lines);
        if (anchor === null) {
          general.push({ id: item.id, finding });
          continue;
        }
        inline.push({
          path: anchor.path,
          line: anchor.line,
          side: "RIGHT",
          ...(anchor.startLine === undefined
            ? {}
            : { start_line: anchor.startLine, start_side: "RIGHT" as const }),
          body: renderFinding(item.id, finding),
        });
      }
      const roundLimit =
        verdict.verdict === "request_changes" ? await this.roundLimit(review, pr, github) : undefined;
      const bodyFor = (generalFindings: ReadonlyArray<{ id: string; finding: Finding }>, inlineCount: number) =>
        renderReviewBody({
          mode,
          ...(current.sinceSha === null ? {} : { sinceSha: current.sinceSha }),
          summary: submission.summary,
          ...(submission.scores === undefined ? {} : { scores: submission.scores }),
          verdict,
          reviewer: { providerId: review.providerId ?? "unknown", model: review.model ?? "unknown" },
          authorship: review.authorship ?? "unknown",
          headSha: review.sha,
          items: applied.ledger.items,
          updates: applied.updates,
          generalFindings,
          inlineCount,
          dismissed,
          rejected: applied.rejected,
          suppressedCount: applied.suppressed.length,
          ...(roundLimit === undefined ? {} : { roundLimit }),
        });
      // A human approval may have superseded this review while it was being prepared.
      if (deps.store.get(review.id)?.status !== "submitted") return;
      const event = verdict.verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES";
      // Save as pending first, so the posted item ids are never handed out again and a restart
      // mid-post can be reconciled with GitHub (settledLedger); undo if nothing was posted.
      deps.store.saveLedger(key, { ...applied.ledger, pending: { reviewId: review.id, sha: review.sha, previous } });
      const marker = `\n\n${reviewMarker(review.id)}`;
      let body = bodyFor(general, inline.length) + marker;
      try {
        try {
          await github.createReview(review.repo, review.pr, {
            commitId: review.sha,
            event,
            body,
            comments: inline,
          });
        } catch (error) {
          if (!(error instanceof GitHubApiError) || error.status !== 422 || inline.length === 0) {
            throw error;
          }
          // GitHub refused an inline position: post everything in the body instead.
          deps.log.warn(`review ${review.id}: inline comments rejected (${error.message}); retrying in body`);
          body = bodyFor(raised.map(({ item, finding }) => ({ id: item.id, finding })), 0) + marker;
          await github.createReview(review.repo, review.pr, {
            commitId: review.sha,
            event,
            body,
            comments: [],
          });
        }
      } catch (error) {
        deps.store.saveLedger(key, previous);
        throw error;
      }
      // GitHub has the review: the new ledger is now the baseline.
      deps.store.saveLedger(key, applied.ledger);
      await this.completeCheck(
        review,
        verdict.verdict === "approve" ? "success" : "failure",
        {
          title: verdictHeadline(verdict).slice(0, 250),
          summary: submission.summary.slice(0, 4000),
          text: body.slice(0, CHECK_TEXT_LIMIT),
        },
        true,
      );
      deps.store.transition(review.id, "submitted", "posted", {
        detail: verdict.verdict,
        // Only a request GitHub accepted counts, so a failed one is retried next round.
        ...(roundLimit !== undefined && roundLimit.requested.length > 0 ? { escalated: true } : {}),
      });
      // An approval resets the round count, so the pull request no longer needs a human.
      if (verdict.verdict === "approve") await this.clearNeedsHuman(github, review.repo, review.pr);
      // Resolve this bot's threads for items this review fixed or dropped. Best effort.
      const settled = new Set(applied.changed.flatMap((item) => (item.status === "fixed" || item.status === "disputed-dropped" ? [item.id] : [])));
      if (settled.size > 0) {
        for (const thread of await github.listReviewThreads(review.repo, review.pr).catch(() => [])) {
          const root = thread.comments[0];
          if (thread.isResolved || root?.author.toLowerCase() !== botLogin || !settled.has(parseItemId(root.body) ?? "")) continue;
          await github.resolveThread(review.repo, thread.id).catch((error: unknown) => deps.log.warn(`review ${review.id}: could not resolve ${thread.id}: ${errorMessage(error)}`));
        }
      }
      deps.log.info(`review ${review.id}: posted ${mode} review: ${verdict.verdict}`);
    } catch (error) {
      await this.fail(review.id, `Posting the review failed: ${errorMessage(error)}`);
    }
  }

  /**
   * A pull request's ledger, safe to use as a baseline. A ledger left pending
   * by a restart mid-post is checked against GitHub: kept if the review with
   * its marker reached GitHub, rolled back otherwise. A failed check throws,
   * so the review fails rather than trusting an unconfirmed baseline.
   */
  private async settledLedger(
    github: GitHubClient,
    key: { repo: string; pr: number },
    botLogin: string,
  ): Promise<Ledger | null> {
    const ledger = this.deps.store.ledger(key);
    if (ledger?.pending === undefined) return ledger;
    const { pending, ...confirmed } = ledger;
    const marker = reviewMarker(pending.reviewId);
    const posted = (await github.listReviews(key.repo, key.pr)).some(
      (posted) =>
        posted.user?.login.toLowerCase() === botLogin &&
        posted.commit_id === pending.sha &&
        (posted.body ?? "").includes(marker),
    );
    const settled = posted ? confirmed : pending.previous;
    this.deps.store.saveLedger(key, settled);
    this.deps.log.warn(
      `${key.repo}#${key.pr}: review ${pending.reviewId} was ${posted ? "posted" : "never posted"}; ledger ${posted ? "confirmed" : "rolled back"}`,
    );
    return settled;
  }

  /**
   * At the round limit, label the pull request `needs-human`, say whether push
   * reviews stop, and ask the configured humans to review (once per pull
   * request; a refused request is retried on the next round). Returns
   * undefined below the limit.
   */
  private async roundLimit(
    review: ReviewRecord,
    pr: PullRequest,
    github: GitHubClient,
  ): Promise<RoundLimit | undefined> {
    const { deps } = this;
    const settings = await deps.settings();
    const key = { repo: review.repo, pr: review.pr };
    // This review is not posted yet, so it is the one on top of the count.
    const rounds = deps.store.consecutiveChangeRequests(key) + 1;
    if (rounds < settings.maxRounds) return undefined;

    const requested: string[] = [];
    const failed: string[] = [];
    if (settings.humanReviewers.length > 0 && !deps.store.escalated(key)) {
      // GitHub refuses to request a review from the pull request's author.
      const author = pr.user.login.toLowerCase();
      for (const login of settings.humanReviewers) {
        if (login.toLowerCase() === author) continue;
        try {
          await github.requestReviewer(review.repo, review.pr, login);
          requested.push(login);
        } catch (error) {
          failed.push(login);
          deps.log.warn(`review ${review.id}: could not request a review from ${login}: ${errorMessage(error)}`);
        }
      }
    }
    // Past the limit with pushes still reviewed, only a new reviewer request is news.
    if (rounds > settings.maxRounds && requested.length === 0 && failed.length === 0) return undefined;

    let label: string | null = NEEDS_HUMAN_LABEL;
    try {
      await github.addLabel(review.repo, review.pr, NEEDS_HUMAN_LABEL);
    } catch (error) {
      label = null;
      deps.log.warn(`review ${review.id}: could not add the ${NEEDS_HUMAN_LABEL} label: ${errorMessage(error)}`);
    }
    deps.log.info(`review ${review.id}: round limit reached; requested ${requested.join(", ") || "nobody"}`);
    return { rounds, stopped: settings.stopAtRoundLimit, label, requested, failed };
  }

  private async completeCheck(
    review: ReviewRecord,
    conclusion: CheckConclusion,
    output: { title: string; summary: string; text?: string },
    rethrow = false,
  ): Promise<void> {
    if (review.checkRunId === null) return;
    try {
      const github = await this.deps.github();
      await github.completeCheckRun(review.repo, review.checkRunId, { conclusion, output });
    } catch (error) {
      if (rethrow) throw error;
      this.deps.log.error(`review ${review.id}: could not complete the check run: ${errorMessage(error)}`);
    }
  }

  /** Close a review that cannot produce a result. The check fails so it never passes by default. */
  private async fail(
    reviewId: number,
    reason: string,
    conclusion: CheckConclusion = "failure",
  ): Promise<void> {
    const { deps } = this;
    const review = deps.store.get(reviewId);
    if (review === null || (review.status !== "running" && review.status !== "submitted")) return;
    if (!deps.store.transition(review.id, review.status, "failed", { detail: reason })) return;
    deps.log.warn(`review ${review.id}: failed: ${reason}`);
    await this.completeCheck(review, conclusion, {
      title: "Review could not be completed",
      summary: `${reason}\n\n${RERUN_HINT}`,
    });
    await this.cleanup(review);
  }

  private async supersede(
    review: ReviewRecord,
    why = {
      detail: "newer commit pushed",
      title: "Superseded by a newer commit",
      summary: "The pull request head moved, so this review was stopped.",
    },
  ): Promise<void> {
    const { deps } = this;
    if (!deps.store.transition(review.id, review.status, "superseded", { detail: why.detail })) {
      return;
    }
    await this.completeCheck(review, "cancelled", { title: why.title, summary: why.summary });
    await this.cleanup(review);
  }

  private async cleanup(review: ReviewRecord): Promise<void> {
    const { deps } = this;
    const current = deps.store.get(review.id) ?? review;
    if (current.cleaned) return;
    if (current.threadId !== null) {
      await deps.threads.stop(current.threadId).catch((error: unknown) => {
        deps.log.warn(`review ${current.id}: stopping the thread failed: ${errorMessage(error)}`);
      });
      const settings = await deps.settings().catch(() => null);
      if (settings?.archiveThreads !== false) {
        await deps.threads.archive(current.threadId).catch((error: unknown) => {
          deps.log.warn(`review ${current.id}: archiving the thread failed: ${errorMessage(error)}`);
        });
      }
    }
    if (current.worktree !== null && current.repoPath !== null) {
      await deps.git.removeWorktree(current.repoPath, current.worktree).catch((error: unknown) => {
        deps.log.warn(`review ${current.id}: removing the worktree failed: ${errorMessage(error)}`);
      });
    }
    deps.store.update(current.id, { cleaned: true });
  }

  /** A reviewer thread reached a terminal outcome for its turn. */
  async onThreadSettled(threadId: string, outcome: SettledOutcome, error?: string | null): Promise<void> {
    const { deps } = this;
    const review = deps.store.byThread(threadId);
    if (review === null) return;
    switch (outcome) {
      case "cancelled":
        return;
      case "completed":
        if (review.status === "running") {
          if (!review.nudged) {
            deps.store.update(review.id, { nudged: true });
            try {
              await deps.threads.send(threadId, review.draft === null ? NUDGE_PROMPT : SKEPTIC_NUDGE_PROMPT);
            } catch (sendError) {
              await this.fail(review.id, `The reviewer ended without a result and could not be asked again: ${errorMessage(sendError)}`);
            }
            return;
          }
          await this.fail(review.id, "The reviewer ended twice without submitting a result.");
          return;
        }
        break;
      case "failed":
        if (review.status === "running") {
          await this.fail(review.id, `The reviewer thread failed: ${error ?? "unknown error"}`);
          return;
        }
        break;
      case "archived":
      case "deleted":
        if (review.status === "running") {
          await this.fail(review.id, `The reviewer thread was ${outcome} before it submitted a result.`);
          return;
        }
        break;
    }
    // "submitted" is still posting; its own path cleans up when it finishes.
    if (review.status !== "submitted") await this.cleanup(review);
  }

  /** Periodic fallback for anything the event handlers missed (restarts, timeouts). */
  async sweep(): Promise<void> {
    const { deps } = this;
    const settings = await deps.settings();
    const now = this.now();
    for (const review of deps.store.active()) {
      const age = now - review.createdAt;
      if (age > settings.timeoutMs) {
        await this.fail(
          review.id,
          `The review did not finish within ${Math.round(settings.timeoutMs / 60_000)} minutes.`,
          "timed_out",
        );
        continue;
      }
      if (review.status !== "running") continue;
      if (review.threadId === null) {
        if (age > LAUNCH_GRACE_MS) await this.fail(review.id, "The reviewer thread never started.");
        continue;
      }
      if (now - review.updatedAt < IDLE_GRACE_MS) continue;
      const thread = await deps.threads.get(review.threadId).catch(() => undefined);
      if (thread === undefined) continue; // bb unreachable; try again next sweep
      if (thread === null) {
        await this.fail(review.id, "The reviewer thread no longer exists.");
      } else if (thread.status === "idle") {
        await this.onThreadSettled(review.threadId, "completed");
      } else if (thread.status === "error") {
        await this.onThreadSettled(review.threadId, "failed", "the thread is in an error state");
      }
    }
    for (const review of deps.store.uncleaned()) {
      if (now - review.updatedAt >= IDLE_GRACE_MS) await this.cleanup(review);
    }
  }
}
