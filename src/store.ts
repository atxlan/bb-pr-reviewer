// Review records in the plugin's SQLite database.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Ledger, ReviewMode } from "./ledger.js";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type ReviewStatus =
  | "running" // check posted; reviewer thread starting or working
  | "submitted" // result received; posting to GitHub
  | "posted" // review and check run posted
  | "failed" // could not be completed; check run failed
  | "superseded" // a newer commit replaced it
  | "dropped"; // result arrived after the head moved

/**
 * `push` is new commits (`synchronize`), `open` is `opened`, `reopened` or
 * `ready_for_review`, `command` is `/review`, `manual` is the CLI, and
 * `approval` records a human approval the bot mirrored (no reviewer thread ran).
 */
export type ReviewTrigger = "push" | "open" | "command" | "manual" | "approval";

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
  /** Full review or verify-only round; null until the review is launched. */
  mode: ReviewMode | null;
  /** Verify mode: the ledger's reviewed commit the push is compared with. */
  sinceSha: string | null;
  /** Ledger items that had a dispute to rule on when the review started. */
  disputed: string[];
  /** A full review's draft submission, waiting for the skeptic pass. */
  draft: string | null;
  /** This bot's open pre-ledger threads (`T3`) the first ledger review must account for. */
  earlier: string[];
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
  `ALTER TABLE reviews ADD COLUMN mode TEXT`,
  `ALTER TABLE reviews ADD COLUMN since_sha TEXT`,
  `ALTER TABLE reviews ADD COLUMN disputed TEXT`,
  `ALTER TABLE reviews ADD COLUMN draft TEXT`,
  `ALTER TABLE reviews ADD COLUMN earlier TEXT`,
  `CREATE TABLE ledgers (
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    ledger TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repo, pr)
  )`,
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
  mode: ReviewMode | null;
  since_sha: string | null;
  disputed: string | null;
  draft: string | null;
  earlier: string | null;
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
  mode: "mode",
  sinceSha: "since_sha",
  disputed: "disputed",
  draft: "draft",
  earlier: "earlier",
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
    | "mode"
    | "sinceSha"
    | "draft"
    | "detail"
  >
> & { result?: string; disputed?: string[]; earlier?: string[] };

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
    mode: row.mode,
    sinceSha: row.since_sha,
    disputed: row.disputed === null ? [] : (JSON.parse(row.disputed) as string[]),
    draft: row.draft,
    earlier: row.earlier === null ? [] : (JSON.parse(row.earlier) as string[]),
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
   * The round count: how many posted reviews in a row, newest first,
   * requested changes on a pull request. Any approval (the bot's or a mirrored
   * human one) resets it, and so does an accepted `/review`: the count stops
   * at the newest `command` review, which itself counts once posted.
   */
  consecutiveChangeRequests(filter: { repo: string; pr: number }): number {
    const rows = this.db
      .prepare(`SELECT status, trigger, detail FROM reviews WHERE repo = ? AND pr = ? ORDER BY id DESC`)
      .all(filter.repo, filter.pr) as Array<{ status: ReviewStatus; trigger: ReviewTrigger; detail: string | null }>;
    let count = 0;
    for (const row of rows) {
      if (row.status === "posted") {
        if (row.detail !== "request_changes") break;
        count += 1;
      }
      if (row.trigger === "command") break;
    }
    return count;
  }

  /** A pull request's findings ledger, or null before its first full review. */
  ledger(filter: { repo: string; pr: number }): Ledger | null {
    const row = this.db
      .prepare(`SELECT ledger FROM ledgers WHERE repo = ? AND pr = ?`)
      .get(filter.repo, filter.pr) as { ledger: string } | undefined;
    return row === undefined ? null : (JSON.parse(row.ledger) as Ledger);
  }

  /** Write a pull request's ledger; null deletes it. */
  saveLedger(filter: { repo: string; pr: number }, ledger: Ledger | null): void {
    if (ledger === null) {
      this.db.prepare(`DELETE FROM ledgers WHERE repo = ? AND pr = ?`).run(filter.repo, filter.pr);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO ledgers (repo, pr, ledger, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (repo, pr) DO UPDATE SET ledger = excluded.ledger, updated_at = excluded.updated_at`,
      )
      .run(filter.repo, filter.pr, JSON.stringify(ledger), this.now());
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

  /**
   * Whether human reviewers were already requested in the current streak of
   * change requests. What resets the round count (an approval, an accepted
   * `/review`) starts a new streak, so humans are asked again at its limit.
   */
  escalated(filter: { repo: string; pr: number }): boolean {
    const rows = this.db
      .prepare(`SELECT status, trigger, detail, escalated FROM reviews WHERE repo = ? AND pr = ? ORDER BY id DESC`)
      .all(filter.repo, filter.pr) as Array<{ status: ReviewStatus; trigger: ReviewTrigger; detail: string | null; escalated: number }>;
    for (const row of rows) {
      if (row.escalated === 1) return true;
      if (row.trigger === "command" || (row.status === "posted" && row.detail === "approve")) return false;
    }
    return false;
  }

  update(id: number, patch: ReviewPatch): ReviewRecord {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = COLUMNS[key];
      if (column === undefined || value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(typeof value === "boolean" ? (value ? 1 : 0) : Array.isArray(value) ? JSON.stringify(value) : value);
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
