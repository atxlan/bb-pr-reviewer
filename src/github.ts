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
  body: string | null;
  html_url: string;
  user: { login: string };
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { sha: string; ref: string; repo: { full_name: string; default_branch: string } };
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

export interface ReviewComment {
  id: number;
  in_reply_to_id?: number;
  path: string;
  line: number | null;
  body: string;
  user: { login: string } | null;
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

export class GitHubApp {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly installations = new Map<string, number>();
  private readonly tokens = new Map<number, CachedToken>();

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

  listPullCommits(fullName: string, number: number): Promise<PullCommit[]> {
    return this.paginate(fullName, `${this.repoPath(fullName)}/pulls/${number}/commits`, 3);
  }

  listPullFiles(fullName: string, number: number): Promise<PullFileResponse[]> {
    return this.paginate(fullName, `${this.repoPath(fullName)}/pulls/${number}/files`, 30);
  }

  listReviewComments(fullName: string, number: number): Promise<ReviewComment[]> {
    return this.paginate(fullName, `${this.repoPath(fullName)}/pulls/${number}/comments`, 5);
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
