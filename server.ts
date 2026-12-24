// bb-pr-reviewer: reviews GitHub pull requests with a bb thread and gates
// merging on the result. This file only wires bb surfaces to the modules in
// src/; the behavior lives there.
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  experimental_BbHttpError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { compileTrailerPattern } from "./src/authorship.js";
import { realGit } from "./src/git.js";
import { GitHubApp, parsePrivateKey, splitRepo } from "./src/github.js";
import { DEFAULT_THREAD_BUDGETS, SKEPTIC_TOOL, SUBMIT_TOOL } from "./src/prompt.js";
import {
  parseBotLogins,
  parseLogins,
  ReviewService,
  type ResolvedSettings,
  type SettledOutcome,
} from "./src/reviewer.js";
import { MIGRATIONS, ReviewStore, type ReviewRecord } from "./src/store.js";
import { skepticSchema, submissionSchema } from "./src/verdict.js";
import { decideWebhook, verifySignature } from "./src/webhook.js";

const MAX_WEBHOOK_BYTES = 25 * 1024 * 1024;

const reposSchema = z.record(z.string(), z.string().regex(/^proj_[A-Za-z0-9]+$/));

function parseRepos(raw: string): Map<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim() === "" ? "{}" : raw);
  } catch {
    throw new Error("The repos setting is not valid JSON");
  }
  const result = reposSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error('The repos setting must be a JSON object such as {"owner/repo": "proj_abc123"}');
  }
  const repos = new Map<string, string>();
  for (const [name, projectId] of Object.entries(result.data)) {
    splitRepo(name);
    repos.set(name.toLowerCase(), projectId);
  }
  return repos;
}

function isValid(check: () => unknown): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    appId: { type: "string", label: "GitHub App ID", default: "" },
    privateKey: {
      type: "string",
      label: "GitHub App private key (PEM, or base64-encoded PEM)",
      secret: true,
    },
    webhookSecret: { type: "string", label: "GitHub webhook secret", secret: true },
    repos: {
      type: "string",
      label: 'Reviewed repositories: JSON object of "owner/repo" to bb project id',
      experimental_multiline: true,
      experimental_schema: z
        .string()
        .refine((value) => isValid(() => parseRepos(value)), 'Must be a JSON object such as {"owner/repo": "proj_abc123"}'),
      default: "{}",
    },
    claudeReviewerProvider: {
      type: "string",
      label: "Reviewer provider when most commits are Claude's",
      default: "codex",
    },
    claudeReviewerModel: {
      type: "string",
      label: "Reviewer model when most commits are Claude's",
      default: "gpt-6.2-astra",
    },
    codexReviewerProvider: {
      type: "string",
      label: "Reviewer provider when most commits are Codex's",
      default: "claude-code",
    },
    codexReviewerModel: {
      type: "string",
      label: "Reviewer model when most commits are Codex's",
      default: "claude-opus-5-5",
    },
    fallbackReviewerProvider: {
      type: "string",
      label: "Reviewer provider otherwise (human, tie, other agent)",
      default: "claude-code",
    },
    fallbackReviewerModel: {
      type: "string",
      label: "Reviewer model otherwise (human, tie, other agent)",
      default: "claude-opus-5-5",
    },
    claudeTrailerPattern: {
      type: "string",
      label: "Regular expression matching a Claude Co-Authored-By trailer",
      experimental_schema: z
        .string()
        .refine((value) => isValid(() => compileTrailerPattern(value, "Claude")), "Must be a valid regular expression"),
      default: "noreply@anthropic\\.com",
    },
    codexTrailerPattern: {
      type: "string",
      label: "Regular expression matching a Codex Co-Authored-By trailer",
      experimental_schema: z
        .string()
        .refine((value) => isValid(() => compileTrailerPattern(value, "Codex")), "Must be a valid regular expression"),
      default: "\\bcodex\\b",
    },
    rubricPath: {
      type: "string",
      label: "Rubric path in the target repo (read from the default branch)",
      default: ".github/review-rubric.md",
    },
    rulebookPath: {
      type: "string",
      label: "Rulebook path in the target repo (read from the default branch; empty for none)",
      default: ".github/copilot-instructions.md",
    },
    threadIndexChars: {
      type: "number",
      label: "Prompt characters for the one-line index of existing review threads",
      experimental_schema: z.number().int().min(1_000).max(200_000),
      default: DEFAULT_THREAD_BUDGETS.indexChars,
    },
    threadBodyChars: {
      type: "number",
      label: "Prompt characters for the full text of existing review threads",
      experimental_schema: z.number().int().min(0).max(200_000),
      default: DEFAULT_THREAD_BUDGETS.bodyChars,
    },
    threadCommentChars: {
      type: "number",
      label: "Prompt characters for any one review comment in that full text",
      experimental_schema: z.number().int().min(100).max(50_000),
      default: DEFAULT_THREAD_BUDGETS.commentChars,
    },
    checkName: { type: "string", label: "Check run name", default: "bb-review" },
    timeoutMinutes: {
      type: "number",
      label: "Minutes before an unfinished review fails",
      experimental_schema: z.number().int().min(5).max(240),
      default: 45,
    },
    reviewCommandUsers: {
      type: "string",
      label: "GitHub usernames who may comment /review, besides the author and CODEOWNERS (comma-separated)",
      experimental_schema: z
        .string()
        .refine((value) => isValid(() => parseLogins(value)), "Must be a comma-separated list of GitHub usernames"),
      default: "",
    },
    disputeBots: {
      type: "string",
      label: "Bot accounts whose `dispute:` replies count, e.g. the agent that opens the pull requests (comma-separated, `[bot]` optional). They can't run /review.",
      experimental_schema: z
        .string()
        .refine((value) => isValid(() => parseBotLogins(value)), "Must be a comma-separated list of GitHub bot usernames"),
      default: "",
    },
    humanReviewers: {
      type: "string",
      label: "GitHub usernames to request a review from at the round limit (comma-separated; empty for none)",
      experimental_schema: z
        .string()
        .refine((value) => isValid(() => parseLogins(value)), "Must be a comma-separated list of GitHub usernames"),
      default: "",
    },
    maxReviewRounds: {
      type: "number",
      label: "Round limit: reviews in a row requesting changes (the full review plus verify-only rounds) before the pull request is labelled needs-human, humans are asked, and push reviews stop (if enabled)",
      experimental_schema: z.number().int().min(1).max(20),
      default: 3,
    },
    stopAtRoundLimit: {
      type: "boolean",
      label: "Stop reviewing pushes once the round limit is reached (a /review or a human approval resumes them)",
      default: true,
    },
    mirrorHumanApproval: {
      type: "boolean",
      label: "Approve and pass the check when a person with write access approves the head commit",
      default: true,
    },
    permissionMode: {
      type: "select",
      label: "Permission mode for reviewer threads",
      options: ["auto", "accept-edits", "full"],
      default: "auto",
    },
    archiveThreads: {
      type: "boolean",
      label: "Archive reviewer threads when they finish",
      default: true,
    },
  });

  async function resolveSettings(): Promise<ResolvedSettings> {
    const s = await settings.get();
    return {
      repos: parseRepos(s.repos),
      reviewers: {
        forClaude: { providerId: s.claudeReviewerProvider, model: s.claudeReviewerModel },
        forCodex: { providerId: s.codexReviewerProvider, model: s.codexReviewerModel },
        fallback: { providerId: s.fallbackReviewerProvider, model: s.fallbackReviewerModel },
      },
      patterns: {
        claude: compileTrailerPattern(s.claudeTrailerPattern, "Claude"),
        codex: compileTrailerPattern(s.codexTrailerPattern, "Codex"),
      },
      rubricPath: s.rubricPath.trim(),
      rulebookPath: s.rulebookPath.trim(),
      threadBudgets: {
        indexChars: s.threadIndexChars,
        bodyChars: s.threadBodyChars,
        commentChars: s.threadCommentChars,
      },
      checkName: s.checkName.trim() || "bb-review",
      timeoutMs: s.timeoutMinutes * 60_000,
      permissionMode: s.permissionMode as ResolvedSettings["permissionMode"],
      archiveThreads: s.archiveThreads,
      reviewCommandUsers: parseLogins(s.reviewCommandUsers),
      disputeBots: parseBotLogins(s.disputeBots),
      humanReviewers: parseLogins(s.humanReviewers),
      maxRounds: s.maxReviewRounds,
      stopAtRoundLimit: s.stopAtRoundLimit,
      mirrorHumanApproval: s.mirrorHumanApproval,
    };
  }

  // One client per (App ID, key) so installation tokens are reused across reviews.
  let cachedClient: { fingerprint: string; client: GitHubApp } | null = null;
  async function github(): Promise<GitHubApp> {
    const { appId, privateKey } = await settings.get();
    if (appId.trim() === "" || typeof privateKey !== "string" || privateKey === "") {
      throw new Error("The GitHub App ID and private key are not configured");
    }
    const fingerprint = createHash("sha256").update(`${appId}\n${privateKey}`).digest("hex");
    if (cachedClient?.fingerprint !== fingerprint) {
      cachedClient = {
        fingerprint,
        client: new GitHubApp({ appId: appId.trim(), privateKey: parsePrivateKey(privateKey) }),
      };
    }
    return cachedClient.client;
  }

  const initial = await settings.get();
  const missing = [
    initial.appId.trim() === "" ? "appId" : null,
    !initial.privateKey ? "privateKey" : null,
    !initial.webhookSecret ? "webhookSecret" : null,
  ].filter((name): name is string => name !== null);
  if (missing.length > 0) {
    bb.status.needsConfiguration(
      `Set ${missing.join(", ")} with \`bb plugin config ${bb.pluginId} set <key> <value>\`.`,
    );
  }

  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const store = new ReviewStore(db);

  const service = new ReviewService({
    github,
    git: realGit,
    store,
    settings: resolveSettings,
    worktreeRoot: join(bb.storage.experimental_directory(), "worktrees"),
    log: bb.log,
    async projectCheckout(projectId) {
      const project = await bb.sdk.projects.get({ projectId });
      const source =
        project.sources.find((candidate) => candidate.isDefault && candidate.type === "local_path") ??
        project.sources.find((candidate) => candidate.type === "local_path");
      if (source === undefined || source.type !== "local_path") {
        throw new Error(`Project ${projectId} has no local checkout`);
      }
      return { path: source.path, hostId: source.hostId };
    },
    threads: {
      async spawn(args) {
        const thread = await bb.sdk.threads.spawn({
          projectId: args.projectId,
          environment: {
            type: "host",
            hostId: args.hostId,
            workspace: { type: "unmanaged", path: args.path },
          },
          prompt: args.prompt,
          title: args.title,
          providerId: args.providerId,
          model: args.model,
          permissionMode: args.permissionMode,
          // The seed marks the thread as a review for bb.agents.configure below.
          pluginMetadata: { prReview: true, reviewId: args.reviewId },
        });
        return { id: thread.id, status: thread.status };
      },
      async send(threadId, text) {
        await bb.sdk.threads.send({
          threadId,
          mode: "auto",
          input: [{ type: "text", text, mentions: [] }],
        });
      },
      async get(threadId) {
        try {
          const thread = await bb.sdk.threads.get({ threadId });
          return { id: thread.id, status: thread.status };
        } catch (error) {
          if (error instanceof experimental_BbHttpError && error.status === 404) return null;
          throw error;
        }
      },
      async stop(threadId) {
        await bb.sdk.threads.stop({ threadId });
      },
      async archive(threadId) {
        await bb.sdk.threads.archive({ threadId });
      },
    },
  });

  // --- GitHub webhook --------------------------------------------------------
  // auth "none" is correct here only because every request is rejected unless
  // its HMAC signature verifies against the webhook secret.
  bb.http.route(
    "POST",
    "/webhook",
    async (context) => {
      const raw = Buffer.from(await context.req.arrayBuffer());
      if (raw.length > MAX_WEBHOOK_BYTES) return context.json({ error: "payload too large" }, 413);
      const { webhookSecret } = await settings.get();
      if (
        typeof webhookSecret !== "string" ||
        !verifySignature(webhookSecret, raw, context.req.header("x-hub-signature-256"))
      ) {
        return context.json({ error: "invalid signature" }, 401);
      }
      const event = context.req.header("x-github-event") ?? "";
      if (event === "ping") return context.json({ ok: true });
      const delivery = context.req.header("x-github-delivery");
      if (delivery !== undefined && !store.recordDelivery(delivery)) {
        return context.json({ ignored: "duplicate delivery" });
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        return context.json({ error: "invalid JSON" }, 400);
      }
      const decision = decideWebhook(event, payload);
      if (decision.kind === "ignore") return context.json({ ignored: decision.reason });

      // GitHub waits ten seconds for a response; the work runs after it.
      if (decision.kind === "approval") {
        void service
          .mirrorApproval(decision)
          .then((outcome) => {
            const reason = outcome.status === "approved" ? "" : `: ${outcome.reason}`;
            bb.log.info(`${decision.repo}#${decision.number}: approval by ${decision.approver}: ${outcome.status}${reason}`);
          })
          .catch((error: unknown) => {
            bb.log.error(
              `${decision.repo}#${decision.number}: mirroring ${decision.approver}'s approval failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
        return context.json({ accepted: true }, 202);
      }
      const request =
        decision.kind === "review"
          ? { repo: decision.repo, number: decision.number, trigger: decision.trigger }
          : {
              repo: decision.repo,
              number: decision.number,
              trigger: "command" as const,
              commenter: decision.commenter,
            };
      void service
        .requestReview(request)
        .then((outcome) => {
          if (outcome.status !== "started") {
            bb.log.info(`${decision.repo}#${decision.number}: ${outcome.status}: ${outcome.reason}`);
          }
        })
        .catch((error: unknown) => {
          bb.log.error(
            `${decision.repo}#${decision.number}: review request failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      return context.json({ accepted: true }, 202);
    },
    { auth: "none" },
  );

  // --- Reviewer thread surface ----------------------------------------------
  bb.agents.registerTool({
    name: SUBMIT_TOOL,
    description:
      "Submit the finished pull request review: a summary, the findings, and (as the prompt asks) scores, ledger item statuses and dispute rulings. Call it once, at the end of the review.",
    presentation: {
      label: { pending: "Submitting the review", completed: "Submitted the review" },
    },
    parameters: submissionSchema,
    async execute(submission, { threadId }) {
      // The thread id comes from bb, not from the model, and must match a
      // review this plugin started; plugin metadata is never trusted for that.
      const outcome = await service.submit(threadId, submission);
      return outcome.ok
        ? outcome.message
        : { content: [{ type: "text", text: outcome.message }], isError: true };
    },
  });

  bb.agents.registerTool({
    name: SKEPTIC_TOOL,
    description:
      "Submit the skeptic pass over your draft findings: the ones you dismiss, each for one of the four allowed reasons, and the ones you downgrade to low. Empty lists keep them all as drafted. Call it once, after submit_pr_review asks for it.",
    presentation: {
      label: { pending: "Submitting the skeptic pass", completed: "Submitted the skeptic pass" },
    },
    parameters: skepticSchema,
    async execute(pass, { threadId }) {
      const outcome = await service.submitSkeptic(threadId, pass);
      return outcome.ok
        ? outcome.message
        : { content: [{ type: "text", text: outcome.message }], isError: true };
    },
  });

  bb.agents.configure((context) => {
    const isReview = context.pluginMetadata.prReview === true;
    return {
      tools: isReview ? [SUBMIT_TOOL, SKEPTIC_TOOL] : [],
      // Operator documentation is for ordinary threads, not for reviewers.
      skills: isReview ? [] : ["pr-reviewer"],
    };
  });

  bb.events.on("experimental_thread.settled", async (event) => {
    let outcome: SettledOutcome;
    let error: string | null = null;
    switch (event.outcome) {
      case "completed":
        outcome = "completed";
        break;
      case "failed":
        outcome = "failed";
        error = event.error;
        break;
      case "archived":
        outcome = "archived";
        break;
      case "deleted":
        outcome = "deleted";
        break;
      case "cancelled":
        outcome = "cancelled";
        break;
    }
    await service.onThreadSettled(event.thread.id, outcome, error);
  });

  bb.background.schedule("sweep", "*/5 * * * *", async () => {
    await service.sweep();
  });

  // --- CLI -------------------------------------------------------------------
  function formatReview(review: ReviewRecord): string {
    const when = new Date(review.createdAt).toISOString().replace(/\.\d+Z$/, "Z");
    const detail = review.detail === null ? "" : `  ${review.detail.split("\n")[0]}`;
    return [
      `#${review.id}`,
      when,
      `${review.repo}#${review.pr}@${review.sha.slice(0, 7)}`,
      review.status,
      review.trigger,
      review.mode ?? "-",
      review.model ?? "-",
      review.threadId ?? "-",
    ].join("  ") + detail;
  }

  bb.cli.register(
    defineCli({
      name: "pr-reviewer",
      summary: "Inspect and run GitHub pull request reviews",
      commands: {
        status: cliCommand({
          summary: "List recent reviews, newest first",
          options: {
            limit: {
              type: "integer",
              min: 1,
              max: 200,
              default: 20,
              description: "How many reviews to list (1-200)",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            const reviews = store.recent(input.options.limit);
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(reviews) };
            return {
              exitCode: 0,
              stdout:
                reviews.length === 0
                  ? "No reviews yet."
                  : reviews.map(formatReview).join("\n"),
            };
          },
        }),
        review: cliCommand({
          summary: "Run a full review of a pull request's current head now",
          positionals: [
            { name: "repo", description: "Repository as owner/repo", required: true },
            { name: "pr", description: "Pull request number", required: true },
          ],
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            const number = Number.parseInt(input.positionals.pr, 10);
            if (!Number.isInteger(number) || number <= 0 || String(number) !== input.positionals.pr) {
              throw new PluginCliError(`not a pull request number: ${input.positionals.pr}`, {
                code: "invalid_pr",
                hint: "Usage: bb pr-reviewer review <owner/repo> <number>",
              });
            }
            const outcome = await service.requestReview({
              repo: input.positionals.repo,
              number,
              trigger: "manual",
            });
            if (input.options.json) {
              return { exitCode: outcome.status === "started" ? 0 : 1, stdout: JSON.stringify(outcome) };
            }
            if (outcome.status === "started") {
              return {
                exitCode: 0,
                stdout: `Review #${outcome.reviewId} started in thread ${outcome.threadId}.`,
              };
            }
            return { exitCode: 1, stderr: `Review ${outcome.status}: ${outcome.reason}` };
          },
        }),
        doctor: cliCommand({
          summary: "Check the App credentials, each configured repository, and its rubric",
          async run() {
            const lines: string[] = [];
            let ok = true;
            const problem = (text: string) => {
              ok = false;
              lines.push(`FAIL  ${text}`);
            };
            const current = await settings.get();
            lines.push(
              current.webhookSecret ? "ok    webhook secret is set" : "FAIL  webhook secret is not set",
            );
            if (!current.webhookSecret) ok = false;
            lines.push(`      webhook path: /api/v1/plugins/${bb.pluginId}/http/webhook`);
            let resolved: ResolvedSettings | null = null;
            try {
              resolved = await resolveSettings();
            } catch (error) {
              problem((error as Error).message);
            }
            let client: GitHubApp | null = null;
            try {
              client = await github();
              const app = await client.app();
              lines.push(`ok    authenticated as GitHub App ${app.slug}`);
              const wanted: Record<string, string> = {
                pull_requests: "write",
                checks: "write",
                contents: "read",
              };
              for (const [permission, level] of Object.entries(wanted)) {
                const actual = app.permissions[permission];
                if (actual !== level && actual !== "write") {
                  problem(`App permission ${permission} is ${actual ?? "missing"}, needs ${level}`);
                }
              }
              const events = ["pull_request", "issue_comment"];
              if (current.mirrorHumanApproval) events.push("pull_request_review");
              for (const event of events) {
                if (!app.events.includes(event)) problem(`App is not subscribed to the ${event} event`);
              }
            } catch (error) {
              problem((error as Error).message);
              client = null;
            }
            if (resolved !== null && resolved.repos.size === 0) {
              problem("no repositories configured in the repos setting");
            }
            if (resolved !== null && client !== null) {
              for (const [repo, projectId] of resolved.repos) {
                try {
                  await client.installationId(repo);
                  const project = await bb.sdk.projects.get({ projectId });
                  lines.push(`ok    ${repo} -> project ${project.name} (${projectId})`);
                } catch (error) {
                  problem(`${repo}: ${(error as Error).message}`);
                }
              }
            }
            return { exitCode: ok ? 0 : 1, stdout: lines.join("\n") };
          },
        }),
      },
    }),
  );
}
