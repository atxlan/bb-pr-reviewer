// Authorship classification and reviewer selection.
//
// Authorship is measured by commit count over a PR's non-merge commits. Each
// commit is classified only by its `Co-Authored-By` trailers, so the result
// depends on nothing an agent session could fake except the commit message
// itself.

export type CommitAuthor = "claude" | "codex" | "other";

export interface TrailerPatterns {
  claude: RegExp;
  codex: RegExp;
}

export interface CommitInput {
  message: string;
  parentCount: number;
}

export interface AuthorshipTally {
  claude: number;
  codex: number;
  other: number;
  /** Non-merge commits counted. */
  total: number;
  /** Merge commits left out of the count. */
  merges: number;
}

export type AuthorshipMajority = "claude" | "codex" | "none";

export interface ReviewerChoice {
  providerId: string;
  model: string;
}

export interface ReviewerSettings {
  forClaude: ReviewerChoice;
  forCodex: ReviewerChoice;
  fallback: ReviewerChoice;
}

const TRAILER = /^co-authored-by:\s*(.+)$/i;

/** Build a case-insensitive pattern from a setting, or throw a readable error. */
export function compileTrailerPattern(source: string, label: string): RegExp {
  if (source.trim() === "") {
    throw new Error(`${label} trailer pattern is empty`);
  }
  try {
    return new RegExp(source, "i");
  } catch (error) {
    throw new Error(
      `${label} trailer pattern is not a valid regular expression: ${(error as Error).message}`,
    );
  }
}

export function coAuthorTrailers(message: string): string[] {
  const trailers: string[] = [];
  for (const line of message.split(/\r?\n/)) {
    const match = TRAILER.exec(line.trim());
    if (match?.[1] !== undefined) trailers.push(match[1].trim());
  }
  return trailers;
}

export function classifyCommit(
  message: string,
  patterns: TrailerPatterns,
): CommitAuthor {
  const trailers = coAuthorTrailers(message);
  const claude = trailers.some((trailer) => patterns.claude.test(trailer));
  const codex = trailers.some((trailer) => patterns.codex.test(trailer));
  if (claude && !codex) return "claude";
  if (codex && !claude) return "codex";
  // No agent trailer, or both: not attributable to one agent.
  return "other";
}

export function tallyAuthorship(
  commits: readonly CommitInput[],
  patterns: TrailerPatterns,
): AuthorshipTally {
  const tally: AuthorshipTally = {
    claude: 0,
    codex: 0,
    other: 0,
    total: 0,
    merges: 0,
  };
  for (const commit of commits) {
    if (commit.parentCount > 1) {
      tally.merges += 1;
      continue;
    }
    tally[classifyCommit(commit.message, patterns)] += 1;
    tally.total += 1;
  }
  return tally;
}

/** A strict majority: more than half of the counted commits. */
export function authorshipMajority(tally: AuthorshipTally): AuthorshipMajority {
  if (tally.claude * 2 > tally.total) return "claude";
  if (tally.codex * 2 > tally.total) return "codex";
  return "none";
}

export function selectReviewer(
  tally: AuthorshipTally,
  settings: ReviewerSettings,
): ReviewerChoice & { majority: AuthorshipMajority } {
  const majority = authorshipMajority(tally);
  const choice =
    majority === "claude"
      ? settings.forClaude
      : majority === "codex"
        ? settings.forCodex
        : settings.fallback;
  return { ...choice, majority };
}

export function describeAuthorship(tally: AuthorshipTally): string {
  const parts = [
    `Claude ${tally.claude}`,
    `Codex ${tally.codex}`,
    `other ${tally.other}`,
  ];
  const merges =
    tally.merges > 0 ? `, ${tally.merges} merge commit(s) excluded` : "";
  return `${parts.join(", ")} of ${tally.total} commit(s)${merges}`;
}
