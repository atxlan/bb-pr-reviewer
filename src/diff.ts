// Maps findings onto lines GitHub will accept inline review comments on.
//
// GitHub rejects a whole review when one comment points at a line outside the
// pull request diff, so every finding is checked against the diff first and
// anything that does not fit goes into the review body instead.

export interface PullFile {
  filename: string;
  /** Unified diff for the file; absent for binary or very large files. */
  patch?: string | undefined;
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Line numbers on the new side of a patch that appear in a hunk. */
export function rightSideLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let next: number | null = null;
  for (const line of patch.split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (header?.[1] !== undefined) {
      next = Number.parseInt(header[1], 10);
      continue;
    }
    if (next === null) continue;
    if (line.startsWith("+") || line.startsWith(" ")) {
      lines.add(next);
      next += 1;
    }
    // "-" lines and "\ No newline at end of file" do not advance the new side.
  }
  return lines;
}

/** Line numbers on the new side of a patch that the patch adds (`+` lines only, no context). */
export function addedSideLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let next: number | null = null;
  for (const line of patch.split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (header?.[1] !== undefined) {
      next = Number.parseInt(header[1], 10);
      continue;
    }
    if (next === null) continue;
    if (line.startsWith("+")) {
      lines.add(next);
      next += 1;
    } else if (line.startsWith(" ")) {
      next += 1;
    }
  }
  return lines;
}

export type CommentableLines = Map<string, Set<number>>;

/** Lines each file's patch adds: what the pull request itself wrote, without context. */
export function pullAddedLines(files: readonly PullFile[]): CommentableLines {
  const result: CommentableLines = new Map();
  for (const file of files) {
    if (file.patch === undefined) continue;
    result.set(file.filename, addedSideLines(file.patch));
  }
  return result;
}

export function commentableLines(files: readonly PullFile[]): CommentableLines {
  const result: CommentableLines = new Map();
  for (const file of files) {
    if (file.patch === undefined) continue;
    result.set(file.filename, rightSideLines(file.patch));
  }
  return result;
}

export interface LineRange {
  path: string;
  line: number;
  startLine?: number | undefined;
}

/**
 * Where a finding can be anchored, or null when it must go in the review body.
 * A multi-line range collapses to its last line when the first line is outside
 * the diff.
 */
export function anchorFor(
  range: Partial<LineRange>,
  lines: CommentableLines,
): { path: string; line: number; startLine?: number } | null {
  if (range.path === undefined || range.line === undefined) return null;
  const valid = lines.get(range.path);
  if (valid === undefined || !valid.has(range.line)) return null;
  if (
    range.startLine !== undefined &&
    range.startLine < range.line &&
    valid.has(range.startLine)
  ) {
    return { path: range.path, line: range.line, startLine: range.startLine };
  }
  return { path: range.path, line: range.line };
}
