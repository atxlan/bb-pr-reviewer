// The ledger: the findings a pull request's review raised, with a stable id
// and a status each, and the commit they were last checked against. A full
// review fills it; later pushes only verify it. Pure functions: the store
// persists it and reviewer.ts does the I/O.
import type { CommentableLines } from "./diff.js";
import type { Finding, Severity, Submission } from "./verdict.js";

export type ItemStatus = "open" | "fixed" | "disputed-upheld" | "disputed-dropped";

export interface LedgerItem {
  /** `R1`, `R2`, … in the order they were raised; never reused. */
  id: string;
  severity: Severity;
  rule: string;
  title: string;
  body: string;
  path?: string | undefined;
  line?: number | undefined;
  status: ItemStatus;
}

export interface Ledger {
  /** The head commit the items were last checked against. */
  reviewedSha: string;
  /** The number the next item gets. */
  nextId: number;
  items: LedgerItem[];
  /**
   * Set while a review that produced this ledger is being posted. Until it is
   * confirmed on GitHub the ledger is not a baseline: `previous` is what to
   * roll back to if the post never arrived (a restart mid-post).
   */
  pending?: { reviewId: number; sha: string; previous: Ledger | null };
}

export type ReviewMode = "full" | "verify";

/** Still to be fixed: never fixed, and not dropped on a dispute. */
export function isOpen(item: LedgerItem): boolean {
  return item.status === "open" || item.status === "disputed-upheld";
}

/** Only open high and medium items block the pull request. */
export function isBlocking(item: LedgerItem): boolean {
  return isOpen(item) && item.severity !== "low";
}

/**
 * Which review a trigger gets. Only a push (`synchronize`) can be verify-only,
 * and only when there is a ledger whose reviewed commit is still in the new
 * head's history; a force-push or rebase that drops it gets a full review.
 */
export function chooseMode(args: {
  trigger: string;
  ledger: Ledger | null;
  reviewedShaIsAncestor: boolean;
}): { mode: ReviewMode; why: string } {
  if (args.trigger !== "push") return { mode: "full", why: `a ${args.trigger} trigger gets a full review` };
  if (args.ledger === null) return { mode: "full", why: "no earlier review of this pull request" };
  if (!args.reviewedShaIsAncestor) {
    return { mode: "full", why: `the reviewed commit ${args.ledger.reviewedSha.slice(0, 12)} is not in the new head's history` };
  }
  return { mode: "verify", why: `verifying the ledger since ${args.ledger.reviewedSha.slice(0, 12)}` };
}

const ITEM_ID = /^\*\*(R\d+)\*\*/;
const DISPUTE = /^\s*dispute:\s*(\S.*)$/im;

/** The item id a finding comment starts with, as `renderFinding` writes it. */
export function parseItemId(body: string): string | null {
  return ITEM_ID.exec(body.trimStart())?.[1] ?? null;
}

/** The reason from a reply's first line starting `dispute:`, or null. */
export function parseDispute(body: string): string | null {
  return DISPUTE.exec(body)?.[1]?.trim() || null;
}

export interface DisputeThread {
  /** The root comment was written by this bot. */
  rootByBot: boolean;
  comments: ReadonlyArray<{ author: string; authorIsBot: boolean; body: string }>;
}

export interface Dispute {
  itemId: string;
  author: string;
  reason: string;
}

/**
 * Disputes still to rule on: a `dispute:` reply, from someone allowed to
 * dispute, on the thread of one of this bot's findings that is open and has
 * never been ruled on. An item is ruled on once, so later disputes of an
 * upheld item are ignored. The first qualifying reply per item counts.
 */
export function collectDisputes(
  threads: readonly DisputeThread[],
  ledger: Ledger | null,
  mayDispute: (reply: { author: string; authorIsBot: boolean }) => boolean,
): Dispute[] {
  if (ledger === null) return [];
  const open = new Set(ledger.items.filter((item) => item.status === "open").map((item) => item.id));
  const disputes = new Map<string, Dispute>();
  for (const thread of threads) {
    const [root, ...replies] = thread.comments;
    if (!thread.rootByBot || root === undefined) continue;
    const itemId = parseItemId(root.body);
    if (itemId === null || !open.has(itemId) || disputes.has(itemId)) continue;
    for (const reply of replies) {
      if (!mayDispute(reply)) continue;
      const reason = parseDispute(reply.body);
      if (reason === null) continue;
      disputes.set(itemId, { itemId, author: reply.author, reason });
      break;
    }
  }
  return [...disputes.values()];
}

export interface Discussion {
  itemId: string;
  author: string;
  body: string;
}

/**
 * Replies on open items' threads that are not disputes: a reply without the
 * `dispute:` prefix, or from someone who may not dispute. They are context for
 * the reviewer, never a ruling. Newest last, at most `perItem` per item.
 */
export function collectDiscussion(
  threads: readonly DisputeThread[],
  ledger: Ledger | null,
  isDispute: (reply: { author: string; authorIsBot: boolean; body: string }) => boolean,
  perItem = 3,
  botMayDispute: (login: string) => boolean = () => false,
): Discussion[] {
  if (ledger === null) return [];
  const open = new Set(ledger.items.filter(isOpen).map((item) => item.id));
  const result: Discussion[] = [];
  for (const thread of threads) {
    const [root, ...replies] = thread.comments;
    if (!thread.rootByBot || root === undefined) continue;
    const itemId = parseItemId(root.body);
    if (itemId === null || !open.has(itemId)) continue;
    // Other bots' replies (CI, linters) are noise; a bot allowed to dispute is a participant.
    const discussion = replies.filter(
      (reply) => (!reply.authorIsBot || botMayDispute(reply.author)) && !isDispute(reply),
    );
    for (const reply of discussion.slice(-perItem)) {
      result.push({ itemId, author: reply.author, body: reply.body });
    }
  }
  return result;
}

/**
 * This bot's open review threads from before the ledger existed: started by
 * the bot, unresolved, and without an item id. Their labels (`T3`) match the
 * prompt's thread index (1-based, oldest first).
 */
export function earlierFindingThreads(threads: ReadonlyArray<{ rootByBot: boolean; resolved: boolean; comments: ReadonlyArray<{ body: string }> }>): string[] {
  return threads.flatMap((thread, index) => {
    const root = thread.comments[0];
    return thread.rootByBot && !thread.resolved && root !== undefined && parseItemId(root.body) === null ? [`T${index + 1}`] : [];
  });
}

/** Earlier threads a full review neither carried into the ledger nor explained away. */
export function unaccountedThreads(earlier: readonly string[], submission: Submission): string[] {
  const covered = new Set([
    ...submission.findings.flatMap((finding) => (finding.carriedFrom === undefined ? [] : [finding.carriedFrom])),
    ...(submission.earlierThreads ?? []).map((entry) => entry.thread),
  ]);
  return earlier.filter((label) => !covered.has(label));
}

export type Ruling = "upheld" | "dropped" | "tie";

/** A tie keeps a high or medium item and drops a low one. */
export function settleRuling(ruling: Ruling, severity: Severity): "disputed-upheld" | "disputed-dropped" {
  if (ruling === "upheld") return "disputed-upheld";
  if (ruling === "dropped") return "disputed-dropped";
  return severity === "low" ? "disputed-dropped" : "disputed-upheld";
}

function sameFinding(item: LedgerItem, finding: Finding): boolean {
  const norm = (text: string | undefined) => (text ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return (
    norm(item.rule) === norm(finding.rule) &&
    norm(item.path) === norm(finding.path) &&
    norm(item.title) === norm(finding.title)
  );
}

function inLines(finding: Finding, lines: CommentableLines): boolean {
  if (finding.path === undefined || finding.line === undefined) return false;
  return lines.get(finding.path)?.has(finding.line) === true;
}

/** A low finding that repeats a high or medium item is what its fix left over, not the problem coming back. */
function isLeftover(item: LedgerItem, finding: Finding): boolean {
  return finding.severity === "low" && item.severity !== "low";
}

export interface ApplyInput {
  ledger: Ledger | null;
  mode: ReviewMode;
  headSha: string;
  submission: Submission;
  /** Items that had a dispute to rule on when the review started. */
  disputed: readonly string[];
  /** Verify mode: lines the push changed that are also in the pull request diff. */
  pushLines: CommentableLines | null;
  /**
   * Findings the skeptic dismissed as duplicates. They never become new items,
   * but one that repeats a fixed item still reopens it: a dismissal must not
   * hide a regression.
   */
  duplicates?: readonly Finding[];
}

export interface ApplyResult {
  ledger: Ledger;
  /** New items, each with the finding it came from, to post. */
  raised: Array<{ item: LedgerItem; finding: Finding }>;
  /** New explanations for existing items, including nonblocking leftovers in full reviews. */
  updates: Array<{ id: string; finding: Finding }>;
  /** Items this review marked fixed, reopened, promoted, or ruled on. */
  changed: LedgerItem[];
  /** Verify-mode findings refused: low, or outside the lines the push changed. */
  rejected: Finding[];
  /** Findings that repeat an item already dropped on a dispute. */
  suppressed: Finding[];
}

/**
 * Apply a review's result to the ledger. Order matters: fixes first, then
 * dispute rulings on what is still open, then findings.
 */
export function applyReview(input: ApplyInput): ApplyResult {
  const items = (input.ledger?.items ?? []).map((item) => ({ ...item }));
  let nextId = input.ledger?.nextId ?? 1;
  const byId = new Map(items.map((item) => [item.id, item]));
  const changed = new Set<LedgerItem>();

  for (const report of input.submission.items ?? []) {
    const item = byId.get(report.id);
    if (item !== undefined && isOpen(item) && report.status === "fixed") {
      item.status = "fixed";
      changed.add(item);
    }
  }

  const disputed = new Set(input.disputed);
  for (const ruling of input.submission.disputes ?? []) {
    const item = byId.get(ruling.id);
    if (item === undefined || !disputed.has(item.id) || item.status !== "open") continue;
    item.status = settleRuling(ruling.ruling, item.severity);
    disputed.delete(item.id);
    changed.add(item);
  }

  const matchFor = (finding: Finding) =>
    (finding.sameAs === undefined ? undefined : byId.get(finding.sameAs)) ??
    items.find((item) => sameFinding(item, finding));
  // Snapshot before processing repeats so a low duplicate cannot mask a later blocking regression.
  const fixed = new Set(items.filter((item) => item.status === "fixed"));
  const raised: ApplyResult["raised"] = [];
  const updates = new Map<string, Finding>();
  const applyRepeat = (item: LedgerItem, finding: Finding) => {
    if (item.status === "fixed") {
      item.status = "open";
      updates.delete(item.id);
      changed.add(item);
    }
    if (item.severity === "low" && finding.severity !== "low") {
      item.severity = finding.severity;
      item.body = finding.body;
      const fresh = raised.find((entry) => entry.item === item);
      if (fresh) fresh.finding = finding;
      else {
        updates.set(item.id, finding);
        changed.add(item);
      }
    }
  };
  for (const finding of input.duplicates ?? []) {
    const same = matchFor(finding);
    if (same && fixed.has(same) && !isLeftover(same, finding)) applyRepeat(same, finding);
  }

  const rejected: Finding[] = [];
  const suppressed: Finding[] = [];
  for (const finding of input.submission.findings) {
    const same = matchFor(finding);
    // A regression of a fixed item only reopens it, so it cannot widen the review: it skips the
    // line filter (a regression is often a deleted guard, which adds no line).
    const reopens = same !== undefined && fixed.has(same) && !isLeftover(same, finding);
    if (input.mode === "verify" && !reopens) {
      // Only the fix itself breaking something may add to a frozen list.
      if (finding.severity === "low" || input.pushLines === null || !inLines(finding, input.pushLines)) {
        rejected.push(finding);
        continue;
      }
    }
    if (same !== undefined) {
      if (same.status === "disputed-dropped") {
        suppressed.push(finding);
      } else if (same.status === "fixed" && isLeftover(same, finding)) {
        updates.set(same.id, finding);
      } else {
        applyRepeat(same, finding);
      }
      continue;
    }
    const item: LedgerItem = {
      id: `R${nextId}`,
      severity: finding.severity,
      rule: finding.rule,
      title: finding.title,
      body: finding.body,
      path: finding.path,
      line: finding.line,
      status: "open",
    };
    nextId += 1;
    items.push(item);
    byId.set(item.id, item);
    raised.push({ item, finding });
  }

  return {
    ledger: { reviewedSha: input.headSha, nextId, items },
    raised,
    updates: Array.from(updates, ([id, finding]) => ({ id, finding })),
    changed: [...changed],
    rejected,
    suppressed,
  };
}

/** Parse a unified diff (`git diff -U0`) into the new-side lines it adds, per file. */
export function addedLines(diff: string): CommentableLines {
  const result: CommentableLines = new Map();
  let current: Set<number> | null = null;
  let next: number | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = null;
      next = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      // git ends the name with a tab when it contains a space.
      const path = line.slice(4).replace(/\t$/, "");
      if (path === "/dev/null") {
        current = null;
      } else {
        const name = path.startsWith("b/") ? path.slice(2) : path;
        current = result.get(name) ?? new Set();
        result.set(name, current);
      }
      continue;
    }
    if (line.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk?.[1] !== undefined) {
      next = Number.parseInt(hunk[1], 10);
      continue;
    }
    if (current === null || next === null) continue;
    if (line.startsWith("+")) {
      current.add(next);
      next += 1;
    } else if (line.startsWith(" ")) {
      next += 1;
    }
  }
  return result;
}

/** Lines in both maps. */
export function intersectLines(a: CommentableLines, b: CommentableLines): CommentableLines {
  const result: CommentableLines = new Map();
  for (const [path, lines] of a) {
    const other = b.get(path);
    if (other === undefined) continue;
    result.set(path, new Set([...lines].filter((line) => other.has(line))));
  }
  return result;
}
