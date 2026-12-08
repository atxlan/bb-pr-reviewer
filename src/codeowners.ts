// CODEOWNERS parsing for the `/review` permission check.
//
// Only individual users are collected. Team entries (`@org/team`) are skipped:
// resolving them needs the organization Members permission, which the App does
// not have.

export const CODEOWNERS_PATHS = [
  ".github/CODEOWNERS",
  "CODEOWNERS",
  "docs/CODEOWNERS",
] as const;

/** Lowercased logins of every individual user named in a CODEOWNERS file. */
export function parseCodeownersUsers(text: string): Set<string> {
  const users = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/(^|\s)#.*$/, "").trim();
    if (line === "") continue;
    // The first token is the path pattern; owners follow.
    const [, ...owners] = line.split(/\s+/);
    for (const owner of owners) {
      if (!owner.startsWith("@")) continue; // email owners cannot be matched to a login
      const login = owner.slice(1);
      if (login === "" || login.includes("/")) continue; // team
      users.add(login.toLowerCase());
    }
  }
  return users;
}

/**
 * Whether a commenter may run `/review`: the pull request author, a code
 * owner, or a user in the `reviewCommandUsers` setting. Both sets hold
 * lowercased logins.
 */
export function mayTriggerReview(args: {
  commenter: string;
  prAuthor: string;
  codeowners: ReadonlySet<string>;
  allowed: ReadonlySet<string>;
}): boolean {
  const commenter = args.commenter.toLowerCase();
  return (
    commenter === args.prAuthor.toLowerCase() ||
    args.codeowners.has(commenter) ||
    args.allowed.has(commenter)
  );
}
