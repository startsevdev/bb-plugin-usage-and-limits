import assert from "node:assert/strict";
import test from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createQuotaReader, parseGoUsage, parseLocalGoUsage, parseOpenRouterUsage, readAntigravity } from "../lib/additional-usage.ts";

const windows = [{ label: "Weekly", usedPercent: 10, resetsAt: null }];
const goUsage = { usage: {
  rolling: { status: "ok", percent: 30, resetsAt: null },
  weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-07T00:00:00Z" },
  monthly: { status: "ok", percent: 50, resetsAt: "2027-01-01T00:00:00Z" },
} };

test("Go preserves its three windows and rejects a non-subscriber response", () => {
  assert.deepEqual(parseGoUsage(goUsage)?.windows.map(w => [w.label, w.usedPercent]), [["5h", 30], ["7d", 100], ["Monthly", 50]]);
  assert.equal(parseGoUsage({ error: { type: "EntitlementError" } }), null);
  assert.equal(parseGoUsage({ usage: { rolling: goUsage.usage.rolling } }), null);
});

test("OpenRouter distinguishes a key budget from spending on an uncapped key", () => {
  assert.equal(parseOpenRouterUsage({ data: { limit: 20, limit_remaining: 5, usage: 35 } })?.windows[0]?.usedPercent, 75);
  const uncapped = parseOpenRouterUsage({ data: { limit: null, limit_remaining: null, usage: 35 } });
  assert.deepEqual(uncapped?.windows, []);
  assert.equal(uncapped?.detail, "$35.00 spent");
});

test("the quota reader skips unconfigured keys and never reuses a result for a different key", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    assert.equal(options.redirect, "error");
    return (options.headers as Record<string, string>).Authorization === "Bearer valid"
      ? Response.json(goUsage) : new Response(null, { status: 403 });
  });
  const reader = createQuotaReader("https://opencode.ai/inference/go/v1/usage", parseGoUsage);
  assert.equal(await reader(undefined), null);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await Promise.all([reader("valid"), reader("valid")]), [parseGoUsage(goUsage), parseGoUsage(goUsage)]);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await reader("unentitled"), null);
  assert.equal(await reader(undefined), null);
  assert.equal(fetch.mock.callCount(), 2);
});

test("Antigravity keeps only authenticated sources and avoids repeating native quota", async () => {
  const calls: string[] = [];
  const bb = { sdk: { plugins: {
    experimental_discoverRpc: async () => ["antigravity-cli", "antigravity-plus", "unrelated"].map(pluginId => ({ pluginId })),
    callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: { resourceId?: string } }) => {
      calls.push(pluginId);
      if (method.endsWith("listResources")) return { resources: ["connected", "signed-out"].map(id => ({ id, providerId: pluginId, label: id })) };
      return { usage: input.resourceId === "connected" ? { status: "ok", windows } : { status: "unauthenticated" } };
    },
  } } } as unknown as BbPluginApi;
  const cards = await readAntigravity(bb, {
    "antigravity-cli": { status: "ok", accountEmail: null, planLabel: null, windows },
    "google-antigravity-acp": { status: "unauthenticated" },
  });
  assert.deepEqual(cards.map(card => card.id), ["antigravity-cli", "antigravity-plus/connected"]);
  assert.equal(calls.includes("unrelated"), false);
});


test("uses the existing OpenCode account to read Go quota and hides workspaces without Go", () => {
  const reset = Date.parse("2026-12-07T00:00:00Z");
  const result = parseLocalGoUsage({ data: { workspace: { id: "fixture" }, go: {
    rolling: { percent: 100, limited: true, resetsAt: reset },
    weekly: { percent: 40, limited: false, resetsAt: reset },
    monthly: { percent: 20, limited: false, resetsAt: reset },
  } } });
  assert.deepEqual(result?.windows.map(w => w.usedPercent), [100, 40, 20]);
  assert.equal(result?.windows[0]?.resetsAt, "2026-12-07T00:00:00.000Z");
  assert.equal(parseLocalGoUsage({ data: null }), null);
  assert.equal(parseLocalGoUsage({ data: { workspace: { id: "pay-as-you-go" } } }), null);
});
