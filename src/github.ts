// GitHub App authentication and the handful of REST calls the reviewer needs.
import { createPrivateKey, createSign, type KeyObject } from "node:crypto";

const API_BASE = "https://api.github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "bb-pr-reviewer";

/**
 * Accepts the App private key as PEM text, PEM with literal `\n` escapes, or
 * base64-encoded PEM (the form that survives a single-line secret field).
 */
export function parsePrivateKey(raw: string): KeyObject {
  let text = raw.trim();
  if (text === "") throw new Error("App private key is empty");
  if (!text.includes("-----BEGIN")) {
    const decoded = Buffer.from(text.replace(/\s+/g, ""), "base64").toString("utf8");
    if (!decoded.includes("-----BEGIN")) {
      throw new Error("App private key is neither PEM nor base64-encoded PEM");
    }
    text = decoded;
  }
  text = text.replace(/\\n/g, "\n");
  try {
    return createPrivateKey(text);
  } catch (error) {
    throw new Error(`App private key could not be parsed: ${(error as Error).message}`);
  }
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** A short-lived RS256 JWT identifying the App itself. */
export function createAppJwt(appId: string, key: KeyObject, nowSeconds: number): string {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId }),
  );
  const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(key);
  return `${header}.${payload}.${base64Url(signature)}`;
}

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly responseMessage: string,
  ) {
    super(`GitHub ${method} ${path} failed with ${status}: ${responseMessage}`);
    this.name = "GitHubApiError";
  }
}

export interface PullRequest {
  number: number;
  state: string;
  draft: boolean;
  title: string;
  created_at: string;
  body: string | null;
  html_url: string;
  user: { login: string };
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { sha: string; ref: string; repo: { full_name: string; default_branch: string } };
}

export interface PullSummary {
  number: number;
  title: string;
  draft: boolean;
  user: { login: string } | null;
  merged_at: string | null;
}

export interface PullReview {
  user: { login: string } | null;
  commit_id: string | null;
  body: string | null;
}

export interface PullCommit {
  sha: string;
  commit: { message: string };
  parents: unknown[];
}

export interface PullFileResponse {
  filename: string;
  status: string;
  patch?: string;
}

export interface ReviewThreadComment {
  author: string;
  /** True when the author is a GitHub App (bot) account. */
  authorIsBot: boolean;
  body: string;
  createdAt: string;
}

/** A pull request review thread: its root comment first, then the replies, oldest first. */
export interface ReviewThread {
  id: string;
  path: string;
  line: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  comments: ReviewThreadComment[];
}

export interface ReviewCommentInput {
  path: string;
  line: number;
  side: "RIGHT";
  start_line?: number;
  start_side?: "RIGHT";
  body: string;
}

export interface CheckRunOutput {
  title: string;
  summary: string;
  text?: string;
}

export type CheckConclusion = "success" | "failure" | "cancelled" | "timed_out";

export interface GitHubAppOptions {
  appId: string;
  privateKey: KeyObject;
  fetch?: typeof fetch;
  now?: () => number;
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

export function splitRepo(fullName: string): { owner: string; repo: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(fullName);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`Not an owner/repo name: ${fullName}`);
  }
  return { owner: match[1], repo: match[2] };
}

interface GraphQLComment {
  author: { __typename: string; login: string } | null;
  body: string;
  createdAt: string;
}

interface GraphQLCommentConnection {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: Array<GraphQLComment | null> | null;
}

interface ThreadsPage {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{
          id: string;
          path: string;
          line: number | null;
          originalLine: number | null;
          isResolved: boolean;
          isOutdated: boolean;
          comments: GraphQLCommentConnection;
        } | null> | null;
      } | null;
    } | null;
  } | null;
}

interface ThreadCommentsPage {
  node: { comments: GraphQLCommentConnection } | null;
}

const COMMENT_FIELDS = "pageInfo { hasNextPage endCursor } nodes { author { __typename login } body createdAt }";

const THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id path line originalLine isResolved isOutdated
          comments(first: 100) { ${COMMENT_FIELDS} }
        }
      }
    }
  }
}`;

const THREAD_COMMENTS_QUERY = `query($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $after) { ${COMMENT_FIELDS} }
    }
  }
}`;

function toThreadComment(comment: GraphQLComment): ReviewThreadComment {
  const isBot = comment.author?.__typename === "Bot";
  const login = comment.author?.login ?? "ghost";
  return {
    // GraphQL gives a bot's login without the `[bot]` suffix that REST and the UI show.
    author: isBot && !login.endsWith("[bot]") ? `${login}[bot]` : login,
    authorIsBot: isBot,
    body: comment.body,
    createdAt: comment.createdAt,
  };
}

export class GitHubApp {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly installations = new Map<string, number>();
  private readonly tokens = new Map<number, CachedToken>();
  private slug: Promise<string> | null = null;

  constructor(private readonly options: GitHubAppOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private jwt(): string {
    return createAppJwt(
      this.options.appId,
      this.options.privateKey,
      Math.floor(this.now() / 1000),
    );
  }

  private async send(
    method: string,
    path: string,
    auth: string,
    body?: unknown,
    accept = "application/vnd.github+json",
  ): Promise<Response> {
    const response = await this.fetchImpl(`${API_BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${auth}`,
        accept,
        "user-agent": USER_AGENT,
        "x-github-api-version": API_VERSION,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    return response;
  }

  private async fail(method: string, path: string, response: Response): Promise<never> {
    let message = response.statusText;
    try {
      const parsed = (await response.json()) as { message?: string; errors?: unknown };
      if (typeof parsed.message === "string") message = parsed.message;
      if (parsed.errors !== undefined) {
        message += ` ${JSON.stringify(parsed.errors).slice(0, 500)}`;
      }
    } catch {
      // keep the status text
    }
    throw new GitHubApiError(response.status, method, path, message);
  }

  /** Facts about the App itself, for `doctor`. */
  async app(): Promise<{ slug: string; permissions: Record<string, string>; events: string[] }> {
    const response = await this.send("GET", "/app", this.jwt());
    if (!response.ok) return this.fail("GET", "/app", response);
    return (await response.json()) as {
      slug: string;
      permissions: Record<string, string>;
      events: string[];
    };
  }

  /** The App's slug, which is also its bot login without the `[bot]` suffix. */
  async appSlug(): Promise<string> {
    this.slug ??= this.app().then(
      (app) => app.slug,
      (error: unknown) => {
        this.slug = null;
        throw error;
      },
    );
    return this.slug;
  }

  async installationId(fullName: string): Promise<number> {
    const cached = this.installations.get(fullName);
    if (cached !== undefined) return cached;
    const { owner, repo } = splitRepo(fullName);
    const path = `/repos/${owner}/${repo}/installation`;
    const response = await this.send("GET", path, this.jwt());
    if (!response.ok) return this.fail("GET", path, response);
    const { id } = (await response.json()) as { id: number };
    this.installations.set(fullName, id);
    return id;
  }

  /** A one-hour installation token, reused until five minutes before it expires. */
  async installationToken(fullName: string): Promise<string> {
    const installationId = await this.installationId(fullName);
    const cached = this.tokens.get(installationId);
    if (cached !== undefined && cached.expiresAtMs - this.now() > 5 * 60_000) {
      return cached.token;
    }
    const path = `/app/installations/${installationId}/access_tokens`;
    const response = await this.send("POST", path, this.jwt());
    if (!response.ok) return this.fail("POST", path, response);
    const { token, expires_at } = (await response.json()) as {
      token: string;
      expires_at: string;
    };
    this.tokens.set(installationId, { token, expiresAtMs: Date.parse(expires_at) });
    return token;
  }

  private async request<T>(
    fullName: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const token = await this.installationToken(fullName);
    const response = await this.send(method, path, token, body);
    if (!response.ok) return this.fail(method, path, response);
    return (await response.json()) as T;
  }

  private async paginate<T>(fullName: string, path: string, maxPages = 10): Promise<T[]> {
    const items: T[] = [];
    const separator = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= maxPages; page += 1) {
      const batch = await this.request<T[]>(
        fullName,
        "GET",
        `${path}${separator}per_page=100&page=${page}`,
      );
      items.push(...batch);
      if (batch.length < 100) break;
    }
    return items;
  }

  private repoPath(fullName: string): string {
    const { owner, repo } = splitRepo(fullName);
    return `/repos/${owner}/${repo}`;
  }

  getPull(fullName: string, number: number): Promise<PullRequest> {
    return this.request(fullName, "GET", `${this.repoPath(fullName)}/pulls/${number}`);
  }

  /**
   * The newest `limit` open pull requests, and the newest `limit` merged at or
   * after `mergedSince` (ISO time), newest merge first. Merges are read from
   * the 100 most recently updated closed pull requests: a pull request's
   * update time is never before its merge time, so that holds every recent
   * merge unless over 100 pull requests were closed or touched since.
   */
  async listRecentPulls(
    fullName: string,
    mergedSince: string,
    limit = 50,
  ): Promise<{ open: PullSummary[]; merged: PullSummary[] }> {
    const base = `${this.repoPath(fullName)}/pulls`;
    const open = await this.request<PullSummary[]>(
      fullName,
      "GET",
      `${base}?state=open&sort=created&direction=desc&per_page=${limit}`,
    );
    const closed = await this.request<PullSummary[]>(
      fullName,
      "GET",
      `${base}?state=closed&sort=updated&direction=desc&per_page=100`,
    );
    const merged = closed
      .filter((pull) => pull.merged_at !== null && pull.merged_at >= mergedSince)
      .sort((a, b) => (b.merged_at ?? "").localeCompare(a.merged_at ?? ""))
      .slice(0, limit);
    return { open, merged };
  }

  listPullCommits(fullName: string, number: number): Promise<PullCommit[]> {
    return this.paginate(fullName, `${this.repoPath(fullName)}/pulls/${number}/commits`, 3);
  }

  listPullFiles(fullName: string, number: number): Promise<PullFileResponse[]> {
    return this.paginate(fullName, `${this.repoPath(fullName)}/pulls/${number}/files`, 30);
  }

  private async graphql<T>(fullName: string, query: string, variables: Record<string, unknown>): Promise<T> {
    const result = await this.request<{ data?: T; errors?: Array<{ message?: string }> }>(
      fullName,
      "POST",
      "/graphql",
      { query, variables },
    );
    if (result.errors !== undefined && result.errors.length > 0) {
      const message = result.errors.map((error) => error.message ?? "unknown error").join("; ");
      throw new GitHubApiError(200, "POST", "/graphql", message.slice(0, 500));
    }
    if (result.data === undefined) throw new GitHubApiError(200, "POST", "/graphql", "no data");
    return result.data;
  }

  /**
   * Every review thread on a pull request with its resolved and outdated
   * state, oldest first, each with all of its comments.
   */
  async listReviewThreads(fullName: string, number: number, maxPages = 30): Promise<ReviewThread[]> {
    const { owner, repo } = splitRepo(fullName);
    const threads: ReviewThread[] = [];
    let after: string | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const data: ThreadsPage = await this.graphql<ThreadsPage>(fullName, THREADS_QUERY, {
        owner,
        repo,
        number,
        after,
      });
      const connection = data.repository?.pullRequest?.reviewThreads;
      if (connection === undefined || connection === null) {
        throw new GitHubApiError(200, "POST", "/graphql", `pull request ${fullName}#${number} not found`);
      }
      for (const node of connection.nodes ?? []) {
        if (node === null) continue;
        const comments = (node.comments.nodes ?? []).flatMap((comment) =>
          comment === null ? [] : [toThreadComment(comment)],
        );
        let cursor = node.comments.pageInfo.endCursor;
        let more = node.comments.pageInfo.hasNextPage;
        while (more) {
          const extra: ThreadCommentsPage = await this.graphql<ThreadCommentsPage>(
            fullName,
            THREAD_COMMENTS_QUERY,
            { id: node.id, after: cursor },
          );
          const page = extra.node?.comments;
          if (page === undefined) break;
          for (const comment of page.nodes ?? []) {
            if (comment !== null) comments.push(toThreadComment(comment));
          }
          cursor = page.pageInfo.endCursor;
          more = page.pageInfo.hasNextPage;
        }
        if (comments.length === 0) continue;
        threads.push({
          id: node.id,
          path: node.path,
          line: node.line ?? node.originalLine ?? null,
          isResolved: node.isResolved,
          isOutdated: node.isOutdated,
          comments,
        });
      }
      if (!connection.pageInfo.hasNextPage) break;
      after = connection.pageInfo.endCursor;
    }
    return threads;
  }

  /** A file's text at a ref, or null when it does not exist there. */
  async getFileText(fullName: string, path: string, ref: string): Promise<string | null> {
    const token = await this.installationToken(fullName);
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const apiPath = `${this.repoPath(fullName)}/contents/${encoded}?ref=${encodeURIComponent(ref)}`;
    const response = await this.send(
      "GET",
      apiPath,
      token,
      undefined,
      "application/vnd.github.raw+json",
    );
    if (response.status === 404) return null;
    if (!response.ok) return this.fail("GET", apiPath, response);
    return response.text();
  }

  async createCheckRun(
    fullName: string,
    args: { name: string; headSha: string; output: CheckRunOutput; detailsUrl?: string },
  ): Promise<number> {
    const { id } = await this.request<{ id: number }>(
      fullName,
      "POST",
      `${this.repoPath(fullName)}/check-runs`,
      {
        name: args.name,
        head_sha: args.headSha,
        status: "in_progress",
        started_at: new Date(this.now()).toISOString(),
        output: args.output,
        ...(args.detailsUrl === undefined ? {} : { details_url: args.detailsUrl }),
      },
    );
    return id;
  }

  async completeCheckRun(
    fullName: string,
    checkRunId: number,
    args: { conclusion: CheckConclusion; output: CheckRunOutput },
  ): Promise<void> {
    await this.request(
      fullName,
      "PATCH",
      `${this.repoPath(fullName)}/check-runs/${checkRunId}`,
      {
        status: "completed",
        conclusion: args.conclusion,
        completed_at: new Date(this.now()).toISOString(),
        output: args.output,
      },
    );
  }

  async createReview(
    fullName: string,
    number: number,
    args: {
      commitId: string;
      event: "APPROVE" | "REQUEST_CHANGES";
      body: string;
      comments: ReviewCommentInput[];
    },
  ): Promise<{ html_url: string }> {
    return this.request(
      fullName,
      "POST",
      `${this.repoPath(fullName)}/pulls/${number}/reviews`,
      {
        commit_id: args.commitId,
        event: args.event,
        body: args.body,
        comments: args.comments,
      },
    );
  }

  /**
   * A user's permission on a repository: `admin`, `write` (which includes
   * maintain), `read` or `none`. Needs only the Metadata permission.
   */
  async collaboratorPermission(fullName: string, login: string): Promise<string> {
    try {
      const { permission } = await this.request<{ permission: string }>(
        fullName,
        "GET",
        `${this.repoPath(fullName)}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      return permission;
    } catch (error) {
      // GitHub answers 404 for a user who is not a collaborator.
      if (error instanceof GitHubApiError && error.status === 404) return "none";
      throw error;
    }
  }

  /** Every review on a pull request, oldest first. */
  listReviews(fullName: string, number: number): Promise<PullReview[]> {
    return this.paginate(fullName, `${this.repoPath(fullName)}/pulls/${number}/reviews`, 10);
  }

  /** Post a comment on a pull request's conversation. Needs Pull requests (write). */
  async createIssueComment(fullName: string, number: number, body: string): Promise<void> {
    await this.request(fullName, "POST", `${this.repoPath(fullName)}/issues/${number}/comments`, { body });
  }

  /**
   * Add a label to a pull request; GitHub creates the label if the repository
   * lacks it. Needs Pull requests (write) or Issues (write).
   */
  async addLabel(fullName: string, number: number, label: string): Promise<void> {
    await this.request(fullName, "POST", `${this.repoPath(fullName)}/issues/${number}/labels`, { labels: [label] });
  }

  /** Remove a label from a pull request; a label it does not have is not an error. */
  async removeLabel(fullName: string, number: number, label: string): Promise<void> {
    try {
      await this.request(
        fullName,
        "DELETE",
        `${this.repoPath(fullName)}/issues/${number}/labels/${encodeURIComponent(label)}`,
      );
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return;
      throw error;
    }
  }

  async resolveThread(fullName: string, threadId: string): Promise<void> {
    await this.graphql(fullName, `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`, { id: threadId });
  }

  /** Ask a user to review a pull request. Fails for the author and for non-collaborators. */
  async requestReviewer(fullName: string, number: number, login: string): Promise<void> {
    await this.request(
      fullName,
      "POST",
      `${this.repoPath(fullName)}/pulls/${number}/requested_reviewers`,
      { reviewers: [login] },
    );
  }
}
