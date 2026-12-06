// The structured result a reviewer thread submits, and the verdict the plugin
// computes from it. The model supplies findings and scores; the pass/fail
// decision is made here so it cannot be talked out of the rule.
import { z } from "zod";

export const CRITERIA = [
  { key: "correctness", label: "Correctness + multiplayer" },
  { key: "tests", label: "Test adequacy" },
  { key: "quality", label: "Quality + scope" },
] as const;

export type CriterionKey = (typeof CRITERIA)[number]["key"];

export const MIN_PASSING_SCORE = 2;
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

export const findingSchema = z.object({
  severity: z.enum(["high", "medium", "low"]),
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
});

export const submissionSchema = z.object({
  summary: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe("Short overall assessment of the pull request"),
  scores: z.object({
    correctness: scoreSchema,
    tests: scoreSchema,
    quality: scoreSchema,
  }),
  findings: z.array(findingSchema).max(MAX_FINDINGS),
});

export type Finding = z.infer<typeof findingSchema>;
export type Submission = z.infer<typeof submissionSchema>;

export type Verdict = "approve" | "request_changes";

export interface VerdictResult {
  verdict: Verdict;
  /** Human-readable reasons the PR was not approved; empty on approval. */
  reasons: string[];
}

export function computeVerdict(submission: Submission): VerdictResult {
  const reasons: string[] = [];
  const high = submission.findings.filter(
    (finding) => finding.severity === "high",
  ).length;
  if (high > 0) {
    reasons.push(`${high} high-severity finding${high === 1 ? "" : "s"}`);
  }
  for (const criterion of CRITERIA) {
    const { score } = submission.scores[criterion.key];
    if (score < MIN_PASSING_SCORE) {
      reasons.push(
        `${criterion.label} scored ${score}, below the minimum of ${MIN_PASSING_SCORE}`,
      );
    }
  }
  return {
    verdict: reasons.length === 0 ? "approve" : "request_changes",
    reasons,
  };
}

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 } as const;

export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );
}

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

export function renderFinding(finding: Finding): string {
  const rule = finding.rule === "" ? "" : ` \`${sanitizeInline(finding.rule).replace(/`/g, "'")}\``;
  return `**[${finding.severity}]**${rule} **${sanitizeInline(finding.title)}**\n\n${sanitizeBlock(finding.body)}`;
}

export interface Escalation {
  /** Reviews in a row that requested changes, this one included. */
  rounds: number;
  /** Logins GitHub accepted as requested reviewers. */
  requested: readonly string[];
  /** Logins GitHub refused (not a collaborator, for example). */
  failed: readonly string[];
}

/** Plugin-written, so it may name users; backticks keep it from pinging them twice. */
export function renderEscalation(escalation: Escalation): string {
  const names = (logins: readonly string[]) => logins.map((login) => `\`${login}\``).join(", ");
  const parts = [
    `**Human review needed.** ${escalation.rounds} reviews in a row requested changes, which is the round limit.`,
  ];
  if (escalation.requested.length > 0) {
    parts.push(`Requested a review from ${names(escalation.requested)}.`);
  }
  if (escalation.failed.length > 0) {
    parts.push(`Could not request a review from ${names(escalation.failed)}.`);
  }
  return parts.join(" ");
}

export interface ReviewBodyInput {
  submission: Submission;
  verdict: VerdictResult;
  reviewer: { providerId: string; model: string };
  authorship: string;
  headSha: string;
  /** Findings that could not be anchored to a diff line. */
  generalFindings: readonly Finding[];
  inlineCount: number;
  /** Set when the round limit was reached and human reviewers were asked. */
  escalation?: Escalation;
  /** Set when pushes are no longer reviewed because this many reviews in a row requested changes. */
  stoppedAfter?: number;
}

export function verdictHeadline(verdict: VerdictResult): string {
  return verdict.verdict === "approve"
    ? "Approved"
    : `Changes requested: ${verdict.reasons.join("; ")}`;
}

export function renderReviewBody(input: ReviewBodyInput): string {
  const { submission, verdict } = input;
  const lines: string[] = [];
  lines.push(`## bb review: ${verdictHeadline(verdict)}`, "");
  lines.push(sanitizeBlock(submission.summary), "");
  if (input.escalation !== undefined) lines.push(`> ${renderEscalation(input.escalation)}`, "");
  if (input.stoppedAfter !== undefined) {
    lines.push(
      `> **Automatic reviews stopped.** ${input.stoppedAfter} reviews in a row requested changes, ` +
        "so new pushes are not reviewed. Comment `/review` to run another review.",
      "",
    );
  }
  lines.push("| Criterion | Score | Rationale |", "| --- | --- | --- |");
  for (const criterion of CRITERIA) {
    const { score, rationale } = submission.scores[criterion.key];
    lines.push(
      `| ${criterion.label} | ${score}/3 | ${sanitizeInline(rationale)} |`,
    );
  }
  lines.push("");
  if (input.generalFindings.length > 0) {
    lines.push(
      input.inlineCount > 0
        ? "### Findings not attached to a diff line"
        : "### Findings",
      "",
    );
    for (const finding of sortFindings(input.generalFindings)) {
      const location =
        finding.path === undefined
          ? ""
          : `\n\n_${sanitizeInline(finding.path)}${finding.line === undefined ? "" : `:${finding.line}`}_`;
      lines.push(`- ${renderFinding(finding)}${location}`, "");
    }
  } else if (input.inlineCount === 0) {
    lines.push("No findings.", "");
  }
  lines.push(
    "---",
    `Reviewer: \`${input.reviewer.providerId}\` / \`${input.reviewer.model}\`. ` +
      `Authorship: ${input.authorship}. Reviewed at \`${input.headSha.slice(0, 12)}\`. ` +
      "Comment `/review` to run the review again.",
  );
  return lines.join("\n");
}
