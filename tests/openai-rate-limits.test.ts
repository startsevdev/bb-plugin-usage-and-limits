import assert from "node:assert/strict";
import test from "node:test";
import { createCachedQuotaReader, readOpenAiRateLimits } from "../lib/additional-usage.ts";

test("reads all project limit pages without calling a model or inventing live quota", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.origin, "https://api.openai.com");
    assert.equal(url.pathname, "/v1/organization/projects/proj_fixture/rate_limits");
    assert.equal(options.redirect, "error");
    assert.equal(options.method ?? "GET", "GET");
    if (url.searchParams.get("after") === "rl_first") {
      return Response.json({ has_more: false, data: [{ id: "rl_second", model: "model-a", max_requests_per_1_day: 100 }] });
    }
    return Response.json({ has_more: true, last_id: "rl_first", data: [{
      id: "rl_first", model: "model-b", max_requests_per_1_minute: 0, max_tokens_per_1_minute: 1000,
    }] });
  });
  const result = await readOpenAiRateLimits("test-key", "proj_fixture");
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(result?.windows, []);
  assert.deepEqual(result?.modelLimits, [
    { id: "rl_second", model: "model-a", limits: ["100 requests/day"] },
    { id: "rl_first", model: "model-b", limits: ["0 requests/min", "1,000 tokens/min"] },
  ]);
});

test("rejects invalid projects, authorization failures and repeated cursors", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    const auth = (options.headers as Record<string, string>).Authorization;
    if (auth === "Bearer wrong-key") return new Response(null, { status: 403 });
    return Response.json({ has_more: true, last_id: "repeat", data: [] });
  });
  assert.equal(await readOpenAiRateLimits("test-key", "https://example.invalid"), null);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await readOpenAiRateLimits("wrong-key", "proj_fixture"), null);
  assert.equal(await readOpenAiRateLimits("test-key", "proj_fixture"), null);
  assert.equal(fetch.mock.callCount(), 3);
});

test("switching projects never reuses the previous project's response", async t => {
  const read = t.mock.fn(async () => null);
  const cached = createCachedQuotaReader(read);
  await cached("test-key", "proj_first");
  await cached("test-key", "proj_first");
  await cached("test-key", "proj_second");
  assert.equal(read.mock.callCount(), 2);
});
