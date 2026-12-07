// Review records in the plugin's SQLite database.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type ReviewStatus =
  | "running" // check posted; reviewer thread starting or working
  | "submitted" // result received; posting to GitHub
  | "posted" // review and check run posted
  | "failed" // could not be completed; check run failed
  | "superseded" // a newer commit replaced it
  | "dropped"; // result arrived after the head moved

/** `approval` records a human approval the bot mirrored; no reviewer thread ran. */
export type ReviewTrigger = "push" | "command" | "manual" | "approval";

export interface ReviewRecord {
  id: number;
  repo: string;
  pr: number;
  sha: string;
  status: ReviewStatus;
  trigger: ReviewTrigger;
  projectId: string;
  threadId: string | null;
  checkRunId: number | null;
  repoPath: string | null;
  worktree: string | null;
  providerId: string | null;
  model: string | null;
  authorship: string | null;
  nudged: boolean;
  cleaned: boolean;
  /** Human reviewers were requested when this review was posted. */
  escalated: boolean;
  detail: string | null;
  createdAt: number;
  updatedAt: number;
}

export const MIGRATIONS = [
  `CREATE TABLE reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    sha TEXT NOT NULL,
    status TEXT NOT NULL,
    trigger TEXT NOT NULL,
    project_id TEXT NOT NULL,
    thread_id TEXT,
    check_run_id INTEGER,
    repo_path TEXT,
    worktree TEXT,
    provider_id TEXT,
    model TEXT,
    authorship TEXT,
    nudged INTEGER NOT NULL DEFAULT 0,
    cleaned INTEGER NOT NULL DEFAULT 0,
    detail TEXT,
    result TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX reviews_by_pr ON reviews (repo, pr, id)`,
  `CREATE INDEX reviews_by_thread ON reviews (thread_id)`,
  `CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    received_at INTEGER NOT NULL
  )`,
  `ALTER TABLE reviews ADD COLUMN escalated INTEGER NOT NULL DEFAULT 0`,
];

interface Row {
  id: number;
  repo: string;
  pr: number;
  sha: string;
  status: ReviewStatus;
  trigger: ReviewTrigger;
  project_id: string;
  thread_id: string | null;
  check_run_id: number | null;
  repo_path: string | null;
  worktree: string | null;
  provider_id: string | null;
  model: string | null;
  authorship: string | null;
  nudged: number;
  cleaned: number;
  escalated: number;
  detail: string | null;
  created_at: number;
  updated_at: number;
}

const COLUMNS: Record<string, string> = {
  status: "status",
  threadId: "thread_id",
  checkRunId: "check_run_id",
  repoPath: "repo_path",
  worktree: "worktree",
  providerId: "provider_id",
  model: "model",
  authorship: "authorship",
  nudged: "nudged",
  cleaned: "cleaned",
  escalated: "escalated",
  detail: "detail",
  result: "result",
};

export type ReviewPatch = Partial<
  Pick<
    ReviewRecord,
    | "status"
    | "threadId"
    | "checkRunId"
    | "repoPath"
    | "worktree"
    | "providerId"
    | "model"
    | "authorship"
    | "nudged"
    | "cleaned"
    | "escalated"
    | "detail"
  >
> & { result?: string };

function toRecord(row: Row): ReviewRecord {
  return {
    id: row.id,
    repo: row.repo,
    pr: row.pr,
    sha: row.sha,
    status: row.status,
    trigger: row.trigger,
    projectId: row.project_id,
    threadId: row.thread_id,
    checkRunId: row.check_run_id,
    repoPath: row.repo_path,
    worktree: row.worktree,
    providerId: row.provider_id,
    model: row.model,
    authorship: row.authorship,
    nudged: row.nudged === 1,
    cleaned: row.cleaned === 1,
    escalated: row.escalated === 1,
    detail: row.detail,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const DELIVERY_RETENTION_MS = 3 * 24 * 60 * 60_000;

export class ReviewStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  insert(args: {
    repo: string;
    pr: number;
    sha: string;
    trigger: ReviewTrigger;
    projectId: string;
    checkRunId: number | null;
  }): ReviewRecord {
    const now = this.now();
    const info = this.db
      .prepare(
        `INSERT INTO reviews (repo, pr, sha, status, trigger, project_id, check_run_id, created_at, updated_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
      )
      .run(args.repo, args.pr, args.sha, args.trigger, args.projectId, args.checkRunId, now, now);
    return this.get(Number(info.lastInsertRowid))!;
  }

  get(id: number): ReviewRecord | null {
    const row = this.db.prepare(`SELECT * FROM reviews WHERE id = ?`).get(id) as Row | undefined;
    return row === undefined ? null : toRecord(row);
  }

  /** The newest review a thread belongs to. */
  byThread(threadId: string): ReviewRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM reviews WHERE thread_id = ? ORDER BY id DESC LIMIT 1`)
      .get(threadId) as Row | undefined;
    return row === undefined ? null : toRecord(row);
  }

  /** Reviews that have not reached a final status, oldest first. */
  active(filter?: { repo: string; pr: number }): ReviewRecord[] {
    const rows = (
      filter === undefined
        ? this.db
            .prepare(`SELECT * FROM reviews WHERE status IN ('running', 'submitted') ORDER BY id`)
            .all()
        : this.db
            .prepare(
              `SELECT * FROM reviews WHERE status IN ('running', 'submitted') AND repo = ? AND pr = ? ORDER BY id`,
            )
            .all(filter.repo, filter.pr)
    ) as Row[];
    return rows.map(toRecord);
  }

  /** Finished reviews whose thread or worktree has not been cleaned up. */
  uncleaned(): ReviewRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM reviews WHERE cleaned = 0 AND status NOT IN ('running', 'submitted') ORDER BY id`,
      )
      .all() as Row[];
    return rows.map(toRecord);
  }

  recent(limit: number): ReviewRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM reviews ORDER BY id DESC LIMIT ?`)
      .all(limit) as Row[];
    return rows.map(toRecord);
  }

  /**
   * How many posted reviews in a row, newest first, requested changes on a
   * pull request. An approval resets the count.
   */
  consecutiveChangeRequests(filter: { repo: string; pr: number }): number {
    const rows = this.db
      .prepare(
        `SELECT detail FROM reviews WHERE status = 'posted' AND repo = ? AND pr = ? ORDER BY id DESC`,
      )
      .all(filter.repo, filter.pr) as Array<{ detail: string | null }>;
    const firstOther = rows.findIndex((row) => row.detail !== "request_changes");
    return firstOther === -1 ? rows.length : firstOther;
  }

  /** Whether the bot already posted an approval of this commit. */
  approved(filter: { repo: string; pr: number; sha: string }): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM reviews WHERE status = 'posted' AND detail = 'approve' AND repo = ? AND pr = ? AND sha = ? LIMIT 1`,
        )
        .get(filter.repo, filter.pr, filter.sha) !== undefined
    );
  }

  /** Whether human reviewers were already requested on a pull request. */
  escalated(filter: { repo: string; pr: number }): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM reviews WHERE escalated = 1 AND repo = ? AND pr = ? LIMIT 1`)
        .get(filter.repo, filter.pr) !== undefined
    );
  }

  update(id: number, patch: ReviewPatch): ReviewRecord {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = COLUMNS[key];
      if (column === undefined || value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
    }
    sets.push(`updated_at = ?`);
    values.push(this.now(), id);
    this.db.prepare(`UPDATE reviews SET ${sets.join(", ")} WHERE id = ?`).run(...values);
    return this.get(id)!;
  }

  /**
   * Move a review from one status to another only if it is still in the first.
   * Returns false when something else got there first.
   */
  transition(id: number, from: ReviewStatus, to: ReviewStatus, patch: ReviewPatch = {}): boolean {
    const info = this.db
      .prepare(`UPDATE reviews SET status = ?, updated_at = ? WHERE id = ? AND status = ?`)
      .run(to, this.now(), id, from);
    if (info.changes === 0) return false;
    if (Object.keys(patch).length > 0) this.update(id, patch);
    return true;
  }

  /** Record a webhook delivery id; false when it was already seen. */
  recordDelivery(deliveryId: string): boolean {
    const now = this.now();
    this.db.prepare(`DELETE FROM deliveries WHERE received_at < ?`).run(now - DELIVERY_RETENTION_MS);
    const info = this.db
      .prepare(`INSERT OR IGNORE INTO deliveries (id, received_at) VALUES (?, ?)`)
      .run(deliveryId, now);
    return info.changes === 1;
  }
}
