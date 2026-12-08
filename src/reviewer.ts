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
import { anchorFor, commentableLines } from "./diff.js";
import type { GitRunner } from "./git.js";
import {
  GitHubApiError,
  type CheckConclusion,
  type GitHubApp,
  type PullRequest,
  type ReviewCommentInput,
} from "./github.js";
import { buildPrompt, NUDGE_PROMPT, type PromptThread, type ThreadBudgets } from "./prompt.js";
import type { ReviewRecord, ReviewStore, ReviewTrigger } from "./store.js";
import {
  computeVerdict,
  renderFinding,
  renderReviewBody,
  sortFindings,
  verdictHeadline,
  type Escalation,
  type Finding,
  type Submission,
} from "./verdict.js";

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
  /** GitHub logins asked to review once the round limit is reached. Empty turns it off. */
  humanReviewers: string[];
  /** Reviews in a row that must request changes before humans are asked. */
  maxRounds: number;
  /** Stop reviewing pushes once `maxRounds` reviews in a row requested changes. */
  stopAtRoundLimit: boolean;
  /** Approve and pass the check when a person with write access approves the head commit. */
  mirrorHumanApproval: boolean;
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
  | "listPullFiles"
  | "listReviewThreads"
  | "appSlug"
  | "getFileText"
  | "createCheckRun"
  | "completeCheckRun"
  | "createReview"
  | "requestReviewer"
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
   * `push` comes from a pull_request webhook, `command` from a `/review`
   * comment (which carries the commenter), `manual` from the CLI.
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
    if (pr.draft && args.trigger === "push") {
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
      deps.log.info(`review ${review.id}: mirrored ${args.approver}'s approval of ${repo}#${pr.number}`);
      return { status: "approved", reviewId: review.id };
    } catch (error) {
      const reason = errorMessage(error);
      await this.fail(review.id, `Approving after ${args.approver}'s approval failed: ${reason}`);
      return { status: "failed", reviewId: review.id, reason };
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
    const threads: PromptThread[] = (await github.listReviewThreads(repo, pr.number)).map(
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

  /** The reviewer thread's structured result, already schema-validated. */
  async submit(threadId: string, submission: Submission): Promise<SubmitOutcome> {
    const { deps } = this;
    const review = deps.store.byThread(threadId);
    if (review === null) {
      return { ok: false, message: "This thread is not a pull request review." };
    }
    const claimed = deps.store.transition(review.id, "running", "submitted", {
      result: JSON.stringify(submission),
    });
    if (!claimed) {
      return {
        ok: false,
        message: `This review is already ${review.status}; nothing was recorded.`,
      };
    }
    await this.finalize(review, submission);
    return { ok: true, message: "Review recorded. Stop now; there is nothing else to do." };
  }

  private async finalize(review: ReviewRecord, submission: Submission): Promise<void> {
    const { deps } = this;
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

      const verdict = computeVerdict(submission);
      const lines = commentableLines(await github.listPullFiles(review.repo, review.pr));
      const inline: ReviewCommentInput[] = [];
      const general: Finding[] = [];
      for (const finding of sortFindings(submission.findings)) {
        const anchor = anchorFor(finding, lines);
        if (anchor === null) {
          general.push(finding);
          continue;
        }
        inline.push({
          path: anchor.path,
          line: anchor.line,
          side: "RIGHT",
          ...(anchor.startLine === undefined
            ? {}
            : { start_line: anchor.startLine, start_side: "RIGHT" as const }),
          body: renderFinding(finding),
        });
      }
      const escalation =
        verdict.verdict === "request_changes"
          ? await this.escalate(review, pr, github)
          : undefined;
      const settings = await deps.settings();
      // This review is not posted yet, so it is the one on top of the count.
      const stopped =
        verdict.verdict === "request_changes" &&
        settings.stopAtRoundLimit &&
        deps.store.consecutiveChangeRequests({ repo: review.repo, pr: review.pr }) + 1 >= settings.maxRounds;
      const bodyFor = (generalFindings: readonly Finding[], inlineCount: number) =>
        renderReviewBody({
          submission,
          verdict,
          reviewer: { providerId: review.providerId ?? "unknown", model: review.model ?? "unknown" },
          authorship: review.authorship ?? "unknown",
          headSha: review.sha,
          generalFindings,
          inlineCount,
          ...(escalation === undefined ? {} : { escalation }),
          ...(stopped ? { stoppedAfter: settings.maxRounds } : {}),
        });
      // A human approval may have superseded this review while it was being prepared.
      if (deps.store.get(review.id)?.status !== "submitted") return;
      const event = verdict.verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES";
      let body = bodyFor(general, inline.length);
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
        body = bodyFor(sortFindings(submission.findings), 0);
        await github.createReview(review.repo, review.pr, {
          commitId: review.sha,
          event,
          body,
          comments: [],
        });
      }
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
        ...(escalation !== undefined && escalation.requested.length > 0 ? { escalated: true } : {}),
      });
      deps.log.info(`review ${review.id}: posted ${verdict.verdict}`);
    } catch (error) {
      await this.fail(review.id, `Posting the review failed: ${errorMessage(error)}`);
    }
  }

  /**
   * Ask the configured humans to review when this change request reaches the
   * round limit. Happens once per pull request; returns undefined otherwise.
   */
  private async escalate(
    review: ReviewRecord,
    pr: PullRequest,
    github: GitHubClient,
  ): Promise<Escalation | undefined> {
    const { deps } = this;
    const settings = await deps.settings();
    if (settings.humanReviewers.length === 0) return undefined;
    const key = { repo: review.repo, pr: review.pr };
    // This review is not posted yet, so it is the one on top of the count.
    const rounds = deps.store.consecutiveChangeRequests(key) + 1;
    if (rounds < settings.maxRounds || deps.store.escalated(key)) return undefined;

    // GitHub refuses to request a review from the pull request's author.
    const author = pr.user.login.toLowerCase();
    const requested: string[] = [];
    const failed: string[] = [];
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
    if (requested.length === 0 && failed.length === 0) return undefined;
    deps.log.info(`review ${review.id}: round limit reached; requested ${requested.join(", ") || "nobody"}`);
    return { rounds, requested, failed };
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
              await deps.threads.send(threadId, NUDGE_PROMPT);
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
