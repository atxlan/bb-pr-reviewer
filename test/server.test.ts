import { createHmac, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const secret = "hook-secret";

async function load(settings: Record<string, unknown> = {}) {
  const host = createFakePluginHost({
    pluginId: "pr-reviewer",
    agentSkillIds: ["pr-reviewer"],
    settings: {
      appId: "1",
      privateKey: Buffer.from(pem).toString("base64"),
      webhookSecret: secret,
      repos: '{"o/r": "proj_abc"}',
      ...settings,
    },
  });
  await plugin(host.bb);
  return host;
}

function post(host: Awaited<ReturnType<typeof load>>, body: string, headers: Record<string, string>) {
  return host.harness.behavior.fetchHttp("POST", "/webhook", {
    body,
    headers: { "content-type": "application/json", ...headers },
  });
}
const sign = (body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

describe("plugin", () => {
  it("rejects unsigned and badly signed webhooks with 401", async () => {
    const host = await load();
    const body = JSON.stringify({ zen: "x" });
    expect((await post(host, body, { "x-github-event": "ping" })).status).toBe(401);
    expect(
      (await post(host, body, { "x-github-event": "ping", "x-hub-signature-256": sign("other") })).status,
    ).toBe(401);
    expect(host.harness.inspection.sdk.calls).toHaveLength(0);
    await host.harness.lifecycle.dispose();
  });

  it("answers a signed ping and ignores irrelevant and duplicate deliveries", async () => {
    const host = await load();
    const ping = JSON.stringify({ zen: "x" });
    expect((await post(host, ping, { "x-github-event": "ping", "x-hub-signature-256": sign(ping) })).status).toBe(200);
    const labeled = JSON.stringify({ action: "labeled" });
    const headers = {
      "x-github-event": "pull_request",
      "x-hub-signature-256": sign(labeled),
      "x-github-delivery": "d-1",
    };
    const first = await post(host, labeled, headers);
    expect(await first.json()).toMatchObject({ ignored: expect.stringContaining("malformed") });
    const again = await post(host, labeled, headers);
    expect(await again.json()).toEqual({ ignored: "duplicate delivery" });
    await host.harness.lifecycle.dispose();
  });

  it("reports missing credentials as needs-configuration", async () => {
    const host = await load({ appId: "", webhookSecret: "" });
    expect(host.harness.needsConfigurationMessages.join(" ")).toMatch(/appId, webhookSecret/);
    await host.harness.lifecycle.dispose();
  });

  it("gives the submit tool only to review threads and refuses other callers", async () => {
    const host = await load();
    const review = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { prReview: true } }),
    );
    const ordinary = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext(),
    );
    expect(JSON.stringify(review)).toContain("submit_pr_review");
    expect(JSON.stringify(ordinary)).not.toContain("submit_pr_review");

    const result = await host.harness.behavior.callAgentTool("submit_pr_review", {
      summary: "x",
      scores: {
        correctness: { score: 3, rationale: "x" },
        tests: { score: 3, rationale: "x" },
        quality: { score: 3, rationale: "x" },
      },
      findings: [],
    });
    expect(JSON.stringify(result)).toContain("not a pull request review");
    expect(JSON.stringify(review)).toContain("submit_skeptic_pass");
    expect(JSON.stringify(ordinary)).not.toContain("submit_skeptic_pass");
    const skeptic = await host.harness.behavior.callAgentTool("submit_skeptic_pass", { dismissals: [] });
    expect(JSON.stringify(skeptic)).toContain("not a pull request review");
    await host.harness.lifecycle.dispose();
  });

  it("lists reviews through the CLI", async () => {
    const host = await load();
    const result = await host.harness.behavior.runCli(["status"]);
    expect(result).toMatchObject({ exitCode: 0, stdout: "No reviews yet." });
    await host.harness.lifecycle.dispose();
  });
});
