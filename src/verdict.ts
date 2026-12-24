// The structured result a reviewer thread submits, and the verdict the plugin
// computes from it. The model supplies findings; the pass/fail decision is made
// here, from the ledger, so it cannot be talked out of the rule.
import { z } from "zod";
import { isBlocking, isOpen, type LedgerItem, type ReviewMode } from "./ledger.js";

export const CRITERIA = [
  { key: "correctness", label: "Correctness + multiplayer" },
  { key: "tests", label: "Test adequacy" },
  { key: "quality", label: "Quality + scope" },
] as const;

export type CriterionKey = (typeof CRITERIA)[number]["key"];

export const MAX_FINDINGS = 40;

const scoreSchema = z.object({
  score: z.number().int().min(0).max(3).describe("0 (failing) to 3 (excellent)"),
  rationale: z
    .string()
    .trim()
    .min(1)
    .max(1500)
    .describe("One or two sentences justifying the score"),
});

const ITEM_ID = z.string().regex(/^R\d+$/);
const THREAD_ID = z.string().regex(/^T\d+$/);

export const severitySchema = z.enum(["high", "medium", "low"]);
export type Severity = z.infer<typeof severitySchema>;

export const findingSchema = z.object({
  severity: severitySchema,
  rule: z
    .string()
    .trim()
    .max(200)
    .describe(
      "The rulebook entry this finding cites, as `Section / key`. Empty when no rulebook entry applies.",
    )
    .default(""),
  title: z.string().trim().min(1).max(200),
  body: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe("What is wrong, why it matters, and what to do instead"),
  path: z
    .string()
    .trim()
    .max(500)
    .optional()
    .describe("Repository-relative file path the finding is about"),
  line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Line in the new version of the file (last line of a range)"),
  startLine: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("First line of a multi-line range in the new version of the file"),
  sameAs: ITEM_ID.optional().describe(
    "The ledger item id (`R3`) this finding repeats, if any. Report an open low that now blocks with its current severity. Regressions reopen fixed items. Low leftovers and dropped items stay closed.",
  ),
  carriedFrom: THREAD_ID.optional().describe(
    "The earlier review thread (`T3`) this finding carries into the ledger, when the prompt asks you to carry over findings posted before the ledger existed.",
  ),
});

export const submissionSchema = z.object({
  summary: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe("Short overall assessment of the pull request"),
  scores: z
    .object({
      correctness: scoreSchema,
      tests: scoreSchema,
      quality: scoreSchema,
    })
    .optional()
    .describe("Informational; required in a full review. They do not decide the verdict."),
  findings: z.array(findingSchema).max(MAX_FINDINGS),
  items: z
    .array(
      z.object({
        id: ITEM_ID,
        status: z.enum(["fixed", "open"]),
        note: z.string().trim().max(1000).default(""),
      }),
    )
    .max(200)
    .optional()
    .describe("For each open ledger item you were given: whether the current head fixes it"),
  disputes: z
    .array(
      z.object({
        id: ITEM_ID,
        ruling: z.enum(["upheld", "dropped", "tie"]),
        reason: z.string().trim().min(1).max(1000),
      }),
    )
    .max(200)
    .optional()
    .describe("A ruling on each dispute you were given"),
  earlierThreads: z
    .array(
      z.object({
        thread: THREAD_ID,
        status: z.enum(["fixed", "wrong"]),
        note: z.string().trim().min(1).max(1000),
      }),
    )
    .max(200)
    .optional()
    .describe("For each earlier finding thread you were asked about and did not carry over: why it no longer applies"),
});

export type Finding = z.infer<typeof findingSchema>;
export type Submission = z.infer<typeof submissionSchema>;

/** The only reasons the skeptic pass may drop a finding for. One that matters little is lowered instead. */
export const DISMISSAL_REASONS = ["do-not-flag", "unchanged-code", "misread", "duplicate"] as const;

export const skepticSchema = z.object({
  dismissals: z
    .array(
      z.object({
        finding: z.number().int().positive().describe("The draft finding's number: 1 for F1"),
        reason: z.enum(DISMISSAL_REASONS),
        explanation: z.string().trim().min(1).max(1000),
      }),
    )
    .max(MAX_FINDINGS)
    .describe("Only the findings you can dismiss for one of the four reasons; an empty list keeps them all"),
  downgrades: z
    .array(
      z.object({
        finding: z.number().int().positive().describe("The draft finding's number: 1 for F1"),
        explanation: z.string().trim().min(1).max(1000).describe("Why its trigger or impact makes it low"),
      }),
    )
    .max(MAX_FINDINGS)
    .optional()
    .describe("Real high or medium findings that the rulebook's severities rate low; they never block"),
});

export type SkepticPass = z.infer<typeof skepticSchema>;

/** Drop the draft findings the skeptic dismissed and lower the ones it downgraded; the rest go on. */
export function applySkeptic(
  findings: readonly Finding[],
  pass: SkepticPass,
): { kept: Finding[]; dismissed: Array<{ finding: Finding; reason: string; explanation: string }> } {
  const byNumber = new Map(pass.dismissals.map((dismissal) => [dismissal.finding, dismissal]));
  const downgrades = new Map((pass.downgrades ?? []).map((downgrade) => [downgrade.finding, downgrade.explanation]));
  const kept: Finding[] = [];
  const dismissed: Array<{ finding: Finding; reason: string; explanation: string }> = [];
  findings.forEach((finding, index) => {
    const dismissal = byNumber.get(index + 1);
    // A finding carried over from an earlier thread is not a duplicate of that thread.
    if (dismissal === undefined || (dismissal.reason === "duplicate" && finding.carriedFrom !== undefined)) {
      const why = downgrades.get(index + 1);
      kept.push(
        why === undefined || finding.severity === "low"
          ? finding
          : { ...finding, severity: "low", body: `${finding.body}\n\n_Lowered from ${finding.severity} by the skeptic pass: ${why}_` },
      );
    } else dismissed.push({ finding, reason: dismissal.reason, explanation: dismissal.explanation });
  });
  return { kept, dismissed };
}

export type Verdict = "approve" | "request_changes";

export interface VerdictResult {
  verdict: Verdict;
  /** Human-readable reasons the PR was not approved; empty on approval. */
  reasons: string[];
}

/** Request changes only while the ledger has an open high or medium item. Scores never decide. */
export function computeVerdict(items: readonly LedgerItem[]): VerdictResult {
  const blocking = items.filter(isBlocking);
  if (blocking.length === 0) return { verdict: "approve", reasons: [] };
  return {
    verdict: "request_changes",
    reasons: [
      `${blocking.length} open high or medium finding${blocking.length === 1 ? "" : "s"} (${blocking.map((item) => item.id).join(", ")})`,
    ],
  };
}

export const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 } as const;

/** Keep model-written text from mentioning users or breaking out of a table cell. */
export function sanitizeInline(text: string): string {
  return text
    .replace(/\r?\n+/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/@(?=[A-Za-z0-9])/g, "@​");
}

export function sanitizeBlock(text: string): string {
  return text.replace(/@(?=[A-Za-z0-9])/g, "@​");
}

/** Starts with the item id in bold, which `parseItemId` reads back from the thread. */
export function renderFinding(id: string, finding: Finding): string {
  const rule = finding.rule === "" ? "" : ` \`${sanitizeInline(finding.rule).replace(/`/g, "'")}\``;
  const carried = finding.carriedFrom === undefined ? "" : "\n\n_Carried over from an earlier review thread into the findings ledger._";
  return `**${id}** **[${finding.severity}]**${rule} **${sanitizeInline(finding.title)}**\n\n${sanitizeBlock(finding.body)}${carried}`;
}

export const DISPUTE_HINT =
  "**To dispute a blocking finding**, reply on its thread with a line starting `dispute: <reason>` " +
  "(a \"Do not flag\" clause, code the pull request does not change, a misread, a duplicate, or an unlikely trigger or small impact that the rulebook rates low). " +
  "The next review (a push or `/review`) rules on it once. Replies without the `dispute:` prefix are read as discussion only.";

export interface RoundLimit {
  /** Reviews in a row that requested changes, this one included. */
  rounds: number;
  /** Pushes are no longer reviewed until a `/review` or a human approval. */
  stopped: boolean;
  /** The label added to the pull request, or null when adding it failed. */
  label: string | null;
  /** Logins GitHub accepted as requested reviewers (only the first time per pull request). */
  requested: readonly string[];
  /** Logins GitHub refused (not a collaborator, for example). */
  failed: readonly string[];
}

/** Plugin-written, so it may name users; backticks keep it from pinging them twice. */
export function renderRoundLimit(limit: RoundLimit): string {
  const names = (logins: readonly string[]) => logins.map((login) => `\`${login}\``).join(", ");
  const parts = [
    `**Human review needed.** ${limit.rounds} reviews in a row requested changes, which is the round limit.`,
  ];
  if (limit.stopped) {
    parts.push("**Automatic reviews stopped:** new pushes are not reviewed until someone comments `/review` or a person approves.");
  }
  parts.push(limit.label === null ? "Could not add the needs-human label." : `Labelled \`${limit.label}\`.`);
  if (limit.requested.length > 0) parts.push(`Requested a review from ${names(limit.requested)}.`);
  if (limit.failed.length > 0) parts.push(`Could not request a review from ${names(limit.failed)}.`);
  return parts.join(" ");
}

export interface ReviewBodyInput {
  mode: ReviewMode;
  /** Verify mode: the commit the push is compared with. */
  sinceSha?: string;
  summary: string;
  scores?: Submission["scores"];
  verdict: VerdictResult;
  reviewer: { providerId: string; model: string };
  authorship: string;
  headSha: string;
  /** Every ledger item after this review. */
  items: readonly LedgerItem[];
  /** New findings that could not be anchored to a diff line, with their item id. */
  generalFindings: ReadonlyArray<{ id: string; finding: Finding }>;
  updates?: ReadonlyArray<{ id: string; finding: Finding }>;
  inlineCount: number;
  /** Findings the skeptic pass dismissed before posting. */
  dismissed?: ReadonlyArray<{ finding: Finding; reason: string }>;
  /** Verify-mode findings refused because they were low or outside the push's changes. */
  rejected?: readonly Finding[];
  /** Findings not posted because they repeat an item dropped on a dispute. */
  suppressedCount?: number;
  /** Set when this review reached the round limit. */
  roundLimit?: RoundLimit;
}

export function verdictHeadline(verdict: VerdictResult): string {
  return verdict.verdict === "approve"
    ? "Approved"
    : `Changes requested: ${verdict.reasons.join("; ")}`;
}

const STATUS_LABEL: Record<LedgerItem["status"], string> = {
  open: "open",
  fixed: "fixed",
  "disputed-upheld": "open (dispute upheld)",
  "disputed-dropped": "dropped (dispute)",
};

export function renderReviewBody(input: ReviewBodyInput): string {
  const { verdict } = input;
  const lines: string[] = [];
  lines.push(`## bb review: ${verdictHeadline(verdict)}`, "");
  lines.push(
    input.mode === "full"
      ? "_Full review._"
      : `_Verify-only review of the changes since \`${(input.sinceSha ?? "").slice(0, 12)}\`: this round checks the open findings and reviews the lines the push added, raising only high or medium problems in them; code the full review already saw is not reopened._`,
    "",
  );
  lines.push(sanitizeBlock(input.summary), "");
  if (input.roundLimit !== undefined) lines.push(`> ${renderRoundLimit(input.roundLimit)}`, "");
  if (input.scores !== undefined) {
    lines.push("| Criterion (informational) | Score | Rationale |", "| --- | --- | --- |");
    for (const criterion of CRITERIA) {
      const { score, rationale } = input.scores[criterion.key];
      lines.push(`| ${criterion.label} | ${score}/3 | ${sanitizeInline(rationale)} |`);
    }
    lines.push("");
  }
  if (input.items.length > 0) {
    lines.push(
      "### Findings ledger",
      "",
      "Only open high and medium items block. Lows stay as comments and never block.",
      "",
      "| Item | Severity | Status | Finding |",
      "| --- | --- | --- | --- |",
    );
    for (const item of input.items) {
      const where = item.path === undefined ? "" : ` (${sanitizeInline(item.path)}${item.line === undefined ? "" : `:${item.line}`})`;
      const status = isOpen(item) && item.severity !== "low" ? `**${STATUS_LABEL[item.status]}**` : STATUS_LABEL[item.status];
      lines.push(`| ${item.id} | ${item.severity} | ${status} | ${sanitizeInline(item.title)}${where} |`);
    }
    lines.push("");
    if (verdict.verdict === "request_changes") lines.push(DISPUTE_HINT, "");
  } else {
    lines.push("No findings.", "");
  }
  if (input.updates?.length) {
    lines.push("### Updates to earlier findings", "");
    for (const { id, finding } of input.updates) lines.push(`- ${renderFinding(id, finding)}`, "");
  }
  if (input.generalFindings.length > 0) {
    lines.push(input.inlineCount > 0 ? "### New findings not attached to a diff line" : "### New findings", "");
    for (const { id, finding } of input.generalFindings) {
      const location =
        finding.path === undefined
          ? ""
          : `\n\n_${sanitizeInline(finding.path)}${finding.line === undefined ? "" : `:${finding.line}`}_`;
      lines.push(`- ${renderFinding(id, finding)}${location}`, "");
    }
  }
  const notes: string[] = [];
  if (input.rejected !== undefined && input.rejected.length > 0) {
    notes.push(
      `${input.rejected.length} new finding(s) were not added: a verify-only round accepts only high or medium problems in lines this push changed. ` +
        `Left out: ${input.rejected.map((finding) => sanitizeInline(finding.title)).join("; ")}.`,
    );
  }
  if ((input.suppressedCount ?? 0) > 0) {
    notes.push(`${input.suppressedCount} finding(s) repeated an item already dropped on a dispute and were not raised again.`);
  }
  if (notes.length > 0) lines.push(...notes.map((note) => `_${note}_`), "");
  if (input.dismissed !== undefined && input.dismissed.length > 0) {
    lines.push(
      `<details><summary>${input.dismissed.length} draft finding(s) dismissed by the skeptic pass</summary>`,
      "",
      ...input.dismissed.map(({ finding, reason }) => `- [${finding.severity}] ${sanitizeInline(finding.title)}: ${reason}`),
      "",
      "</details>",
      "",
    );
  }
  lines.push(
    "---",
    `Reviewer: \`${input.reviewer.providerId}\` / \`${input.reviewer.model}\`. ` +
      `Authorship: ${input.authorship}. Reviewed at \`${input.headSha.slice(0, 12)}\`. ` +
      "Comment `/review` for a full review.",
  );
  return lines.join("\n");
}
