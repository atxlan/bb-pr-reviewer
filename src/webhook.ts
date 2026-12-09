// Webhook signature verification and event filtering. Pure functions: the
// route handler in server.ts does the I/O.
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** Verify GitHub's `X-Hub-Signature-256` header over the raw request body. */
export function verifySignature(
  secret: string,
  rawBody: Uint8Array | string,
  header: string | null | undefined,
): boolean {
  if (secret === "" || header === null || header === undefined) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (match?.[1] === undefined) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(match[1], "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const REVIEWED_PR_ACTIONS = [
  "opened",
  "synchronize",
  "reopened",
  "ready_for_review",
] as const;

const repoSchema = z.object({ full_name: z.string() });

const pullRequestEventSchema = z.object({
  action: z.string(),
  number: z.number().int(),
  repository: repoSchema,
  pull_request: z.object({
    state: z.string(),
    draft: z.boolean().optional(),
    head: z.object({
      sha: z.string(),
      repo: repoSchema.nullable(),
    }),
    base: z.object({ repo: repoSchema }),
  }),
});

const issueCommentEventSchema = z.object({
  action: z.string(),
  repository: repoSchema,
  issue: z.object({
    number: z.number().int(),
    pull_request: z.unknown().optional(),
  }),
  comment: z.object({
    body: z.string().nullable(),
    user: z.object({ login: z.string(), type: z.string().optional() }),
  }),
});

const pullRequestReviewEventSchema = z.object({
  action: z.string(),
  repository: repoSchema,
  pull_request: z.object({
    number: z.number().int(),
    state: z.string(),
    head: z.object({ repo: repoSchema.nullable() }),
    base: z.object({ repo: repoSchema }),
  }),
  review: z.object({
    state: z.string(),
    commit_id: z.string(),
    user: z.object({ login: z.string(), type: z.string().optional() }).nullable(),
  }),
});

export type WebhookDecision =
  /** `push` (synchronize) may be a verify-only round; `open` is always a full review. */
  | { kind: "review"; repo: string; number: number; sha: string; trigger: "push" | "open" }
  | { kind: "command"; repo: string; number: number; commenter: string }
  | { kind: "approval"; repo: string; number: number; sha: string; approver: string }
  | { kind: "ignore"; reason: string };

export function isReviewCommand(body: string | null): boolean {
  return body !== null && /^\/review$/.test(body.trim());
}

export function decideWebhook(event: string, payload: unknown): WebhookDecision {
  if (event === "pull_request") {
    const parsed = pullRequestEventSchema.safeParse(payload);
    if (!parsed.success) return { kind: "ignore", reason: "malformed pull_request payload" };
    const { action, number, repository, pull_request: pr } = parsed.data;
    if (!(REVIEWED_PR_ACTIONS as readonly string[]).includes(action)) {
      return { kind: "ignore", reason: `pull_request action ${action}` };
    }
    if (pr.state !== "open") return { kind: "ignore", reason: "pull request is not open" };
    if (pr.draft === true) return { kind: "ignore", reason: "pull request is a draft" };
    if (pr.head.repo === null || pr.head.repo.full_name !== pr.base.repo.full_name) {
      return { kind: "ignore", reason: "pull request comes from a fork" };
    }
    return {
      kind: "review",
      repo: repository.full_name,
      number,
      sha: pr.head.sha,
      trigger: action === "synchronize" ? "push" : "open",
    };
  }
  if (event === "issue_comment") {
    const parsed = issueCommentEventSchema.safeParse(payload);
    if (!parsed.success) return { kind: "ignore", reason: "malformed issue_comment payload" };
    const { action, repository, issue, comment } = parsed.data;
    if (action !== "created") return { kind: "ignore", reason: `issue_comment action ${action}` };
    if (issue.pull_request === undefined || issue.pull_request === null) {
      return { kind: "ignore", reason: "comment is not on a pull request" };
    }
    if (comment.user.type === "Bot") return { kind: "ignore", reason: "comment is from a bot" };
    if (!isReviewCommand(comment.body)) return { kind: "ignore", reason: "comment is not /review" };
    return {
      kind: "command",
      repo: repository.full_name,
      number: issue.number,
      commenter: comment.user.login,
    };
  }
  if (event === "pull_request_review") {
    const parsed = pullRequestReviewEventSchema.safeParse(payload);
    if (!parsed.success) return { kind: "ignore", reason: "malformed pull_request_review payload" };
    const { action, repository, pull_request: pr, review } = parsed.data;
    if (action !== "submitted") return { kind: "ignore", reason: `pull_request_review action ${action}` };
    if (review.state.toLowerCase() !== "approved") {
      return { kind: "ignore", reason: `review state ${review.state}` };
    }
    if (review.user === null || review.user.type === "Bot") {
      return { kind: "ignore", reason: "approval is not from a person" };
    }
    if (pr.state !== "open") return { kind: "ignore", reason: "pull request is not open" };
    if (pr.head.repo === null || pr.head.repo.full_name !== pr.base.repo.full_name) {
      return { kind: "ignore", reason: "pull request comes from a fork" };
    }
    return {
      kind: "approval",
      repo: repository.full_name,
      number: pr.number,
      sha: review.commit_id,
      approver: review.user.login,
    };
  }
  return { kind: "ignore", reason: `event ${event}` };
}
