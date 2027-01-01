// Git operations the plugin runs itself, in the target repo's project
// checkout on the bb server. The installation token reaches git through an
// inline credential helper that reads it from the environment, so it is never
// written to a remote URL, to .git/config, or to the process arguments.
import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";

export interface GitRunner {
  /** Fetch specific commits from origin into the checkout's object store. */
  fetchCommits(repoPath: string, token: string, shas: readonly string[]): Promise<void>;
  /** Create a detached worktree at `sha`. */
  addWorktree(repoPath: string, worktreePath: string, sha: string): Promise<void>;
  removeWorktree(repoPath: string, worktreePath: string): Promise<void>;
  mergeBase(repoPath: string, a: string, b: string): Promise<string | null>;
  /** Whether `ancestor` is in `head`'s history. False when either commit is missing. */
  isAncestor(repoPath: string, ancestor: string, head: string): Promise<boolean>;
  /** `git diff -U0 from to`: the patch text, without context lines. */
  diff(repoPath: string, from: string, to: string): Promise<string>;
}

const TOKEN_ENV = "BB_PR_REVIEWER_GIT_TOKEN";
const INLINE_HELPER = `!f() { test "$1" = get && printf 'username=x-access-token\\npassword=%s\\n' "$${TOKEN_ENV}"; }; f`;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function assertSha(sha: string): void {
  if (!SHA.test(sha)) throw new Error(`Not a commit SHA: ${sha}`);
}

function run(
  cwd: string,
  args: readonly string[],
  env: Record<string, string> = {},
  timeoutMs = 10 * 60_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        // shortcut: diffs over 256 MB fail; stream them if that happens. Unity meshes alone reach 30 MB.
        maxBuffer: 256 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          // Reviewer worktrees keep LFS pointers; no LFS download is needed to read code.
          GIT_LFS_SKIP_SMUDGE: "1",
          ...env,
        },
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const detail = String(stderr).trim().split("\n").slice(-5).join("\n");
        reject(new Error(`git ${args[0] ?? ""} failed: ${detail || error.message}`));
      },
    );
  });
}

export const realGit: GitRunner = {
  async fetchCommits(repoPath, token, shas) {
    for (const sha of shas) assertSha(sha);
    await run(
      repoPath,
      [
        // An empty value clears every configured helper, so only the inline one runs.
        "-c",
        "credential.helper=",
        "-c",
        `credential.helper=${INLINE_HELPER}`,
        "fetch",
        "--no-tags",
        "--quiet",
        "origin",
        ...shas,
      ],
      { [TOKEN_ENV]: token },
    );
  },

  async addWorktree(repoPath, worktreePath, sha) {
    assertSha(sha);
    await mkdir(dirname(worktreePath), { recursive: true });
    await run(repoPath, ["worktree", "add", "--detach", "--quiet", worktreePath, sha]);
  },

  async removeWorktree(repoPath, worktreePath) {
    try {
      await run(repoPath, ["worktree", "remove", "--force", worktreePath]);
    } catch {
      // Already gone, or git no longer tracks it: remove the directory and prune.
      await rm(worktreePath, { recursive: true, force: true });
      await run(repoPath, ["worktree", "prune"]).catch(() => undefined);
    }
  },

  async mergeBase(repoPath, a, b) {
    assertSha(a);
    assertSha(b);
    try {
      const out = (await run(repoPath, ["merge-base", a, b])).trim();
      return SHA.test(out) ? out : null;
    } catch {
      return null;
    }
  },

  async isAncestor(repoPath, ancestor, head) {
    assertSha(ancestor);
    assertSha(head);
    try {
      // Exit 0: ancestor. Exit 1: not. Anything else (a missing commit) throws too.
      await run(repoPath, ["merge-base", "--is-ancestor", ancestor, head]);
      return true;
    } catch {
      return false;
    }
  },

  async diff(repoPath, from, to) {
    assertSha(from);
    assertSha(to);
    // Unquoted names, so they match GitHub's file names.
    return run(repoPath, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", "-U0", from, to]);
  },
};
