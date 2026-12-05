import { describe, expect, it } from "vitest";
import {
  authorshipMajority,
  classifyCommit,
  compileTrailerPattern,
  selectReviewer,
  tallyAuthorship,
  type ReviewerSettings,
} from "../src/authorship.js";

const patterns = {
  claude: compileTrailerPattern("noreply@anthropic\\.com", "Claude"),
  codex: compileTrailerPattern("\\bcodex\\b", "Codex"),
};
const claude = "Fix spawn\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";
const codex = "Fix spawn\n\nCo-authored-by: Codex <codex@openai.com>";
const human = "Fix spawn";
const reviewers: ReviewerSettings = {
  forClaude: { providerId: "codex", model: "gpt" },
  forCodex: { providerId: "claude-code", model: "opus" },
  fallback: { providerId: "claude-code", model: "fallback" },
};
const commits = (...messages: string[]) =>
  messages.map((message) => ({ message, parentCount: 1 }));

describe("classifyCommit", () => {
  it("classifies by Co-Authored-By trailer only", () => {
    expect(classifyCommit(claude, patterns)).toBe("claude");
    expect(classifyCommit(codex, patterns)).toBe("codex");
    expect(classifyCommit(human, patterns)).toBe("other");
  });

  it("ignores agent names outside a trailer", () => {
    expect(classifyCommit("Ask codex about noreply@anthropic.com", patterns)).toBe("other");
    expect(classifyCommit("Signed-off-by: Codex <codex@openai.com>", patterns)).toBe("other");
  });

  it("treats a commit carrying both trailers as other", () => {
    expect(classifyCommit(`${claude}\nCo-Authored-By: Codex <c@openai.com>`, patterns)).toBe("other");
  });
});

describe("tallyAuthorship", () => {
  it("excludes merge commits from the count", () => {
    const tally = tallyAuthorship(
      [...commits(claude, human), { message: claude, parentCount: 2 }],
      patterns,
    );
    expect(tally).toEqual({ claude: 1, codex: 0, other: 1, total: 2, merges: 1 });
  });
});

describe("selectReviewer", () => {
  const pick = (...messages: string[]) =>
    selectReviewer(tallyAuthorship(commits(...messages), patterns), reviewers);

  it("sends a Claude majority to the Codex reviewer and the reverse", () => {
    expect(pick(claude, claude, human)).toMatchObject({ providerId: "codex", majority: "claude" });
    expect(pick(codex, codex, claude)).toMatchObject({ model: "opus", majority: "codex" });
  });

  it("requires a strict majority", () => {
    expect(pick(claude, human)).toMatchObject({ model: "fallback", majority: "none" });
    expect(pick(claude, codex)).toMatchObject({ model: "fallback", majority: "none" });
  });

  it("falls back for human work and for an empty pull request", () => {
    expect(pick(human, human).majority).toBe("none");
    expect(authorshipMajority(tallyAuthorship([], patterns))).toBe("none");
  });
});

describe("compileTrailerPattern", () => {
  it("rejects empty and invalid patterns", () => {
    expect(() => compileTrailerPattern(" ", "Claude")).toThrow(/empty/);
    expect(() => compileTrailerPattern("(", "Codex")).toThrow(/valid regular expression/);
  });
});
