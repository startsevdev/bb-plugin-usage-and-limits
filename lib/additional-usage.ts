import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const windowSchema = z.object({
  label: z.string().min(1),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
});

export const quotaCardSchema = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.string().nullable(),
  windows: z.array(windowSchema),
  modelLimits: z.array(z.object({ id: z.string(), model: z.string(), limits: z.array(z.string()) })).optional(),
});
export type QuotaCard = z.infer<typeof quotaCardSchema>;

type Usage = Awaited<ReturnType<BbPluginApi["sdk"]["system"]["usageLimits"]>>;
const isAntigravity = (id: string) => id.split("-").includes("antigravity");
const listMethod = "provider-usage.v1.listResources";
const getMethod = "provider-usage.v1.getResource";
const inventorySchema = z.object({ resources: z.array(z.object({
  id: z.string(), providerId: z.string(), label: z.string(),
})) });
const observationSchema = z.object({ usage: z.object({
  status: z.string(), planLabel: z.string().nullable().optional(), windows: z.array(windowSchema).optional(),
}) });

export async function readAntigravity(bb: BbPluginApi, native: Usage): Promise<QuotaCard[]> {
  const nativeCards = Object.entries(native).flatMap(([id, account]) =>
    isAntigravity(id) && account.status === "ok"
      ? [{ id, label: "Antigravity", detail: account.planLabel, windows: account.windows }]
      : [],
  );
  const methods = await bb.sdk.plugins.experimental_discoverRpc({ method: listMethod }).catch(() => []);
  const groups = await Promise.all(methods.filter(method => isAntigravity(method.pluginId)).map(async ({ pluginId }) => {
    const inventory = await bb.sdk.plugins.callRpc({
      pluginId, method: listMethod, input: {}, outputSchema: inventorySchema,
    }).catch(() => null);
    return Promise.all((inventory?.resources ?? []).filter(resource =>
      isAntigravity(resource.providerId) && native[resource.providerId]?.status !== "ok",
    ).map(async resource => {
      const result = await bb.sdk.plugins.callRpc({
        pluginId, method: getMethod, input: { resourceId: resource.id, refresh: false }, outputSchema: observationSchema,
      }).catch(() => null);
      if (result?.usage.status !== "ok") return [];
      return [{
        id: `${pluginId}/${resource.id}`, label: "Antigravity", detail: resource.label,
        windows: result.usage.windows ?? [],
      }];
    }));
  }));
  return [...nativeCards, ...groups.flat(2)];
}

const meterSchema = z.object({
  status: z.enum(["ok", "rate-limited"]),
  percent: z.number().min(0).max(100),
  resetsAt: z.iso.datetime({ offset: true }).nullable(),
});
const goSchema = z.object({ usage: z.object({ rolling: meterSchema, weekly: meterSchema, monthly: meterSchema }) });
const routerSchema = z.object({ data: z.object({
  limit: z.number().nullable(), limit_remaining: z.number().nullable(), usage: z.number(),
}) });
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

type GoMeter = { percent: number; resetsAt: string | null };
const localMeterSchema = z.object({
  percent: z.number().min(0).max(100),
  resetsAt: z.number().int().min(0).max(8_640_000_000_000_000),
}).transform(meter => ({ percent: meter.percent, resetsAt: new Date(meter.resetsAt).toISOString() }));
const localGoSchema = z.object({ data: z.object({
  go: z.object({ rolling: localMeterSchema, weekly: localMeterSchema, monthly: localMeterSchema }).optional(),
}).nullable() });

function goCard({ rolling, weekly, monthly }: { rolling: GoMeter; weekly: GoMeter; monthly: GoMeter }): QuotaCard {
  const windows = [
    { label: "5h", meter: rolling }, { label: "7d", meter: weekly }, { label: "Monthly", meter: monthly },
  ].map(({ label, meter }) => ({ label, usedPercent: meter.percent, resetsAt: meter.resetsAt }));
  return { id: "opencode-go", label: "OpenCode Go", detail: null, windows };
}

export function parseGoUsage(raw: unknown): QuotaCard | null {
  const result = goSchema.safeParse(raw);
  return result.success ? goCard(result.data.usage) : null;
}

export function parseLocalGoUsage(raw: unknown): QuotaCard | null {
  const result = localGoSchema.safeParse(raw);
  return result.success && result.data.data?.go ? goCard(result.data.data.go) : null;
}

export function createLocalGoReader() {
  const run = promisify(execFile);
  const args = ["api", "GET", "/api/experimental/usage/limits"];
  const options = { cwd: homedir(), timeout: 8_000, maxBuffer: 1024 * 1024, windowsHide: true };
  let pending: { expiresAt: number; request: Promise<QuotaCard | null> } | undefined;
  return () => {
    if (pending && pending.expiresAt > Date.now()) return pending.request;
    const request = run("opencode", args, options).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return run(join(homedir(), ".local", "bin", "opencode"), args, options);
    }).then(({ stdout }) => parseLocalGoUsage(JSON.parse(stdout))).catch(() => null);
    pending = { expiresAt: Date.now() + 60_000, request };
    return request;
  };
}

export function parseOpenRouterUsage(raw: unknown): QuotaCard | null {
  const result = routerSchema.safeParse(raw);
  if (!result.success) return null;
  const { limit, limit_remaining: remaining, usage } = result.data.data;
  const windows = limit !== null && limit > 0 && remaining !== null
    ? [{ label: "Key budget", usedPercent: (1 - remaining / limit) * 100, resetsAt: null }]
    : [];
  const detail = remaining === null ? `${usd.format(usage)} spent` : `${usd.format(Math.max(0, remaining))} left on key`;
  return { id: "openrouter", label: "OpenRouter", detail, windows };
}

export async function readQuotaJson(url: string | URL, key: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${key}` },
    redirect: "error",
    signal,
  });
  return response.ok ? response.json() : null;
}

export function createCachedQuotaReader(
  read: (key: string, scope: string) => Promise<QuotaCard | null>, ttl = 60_000,
) {
  let cached: { key: string; scope: string; expiresAt: number; request: Promise<QuotaCard | null> } | undefined;
  return async (key: string | undefined, scope = ""): Promise<QuotaCard | null> => {
    if (!key) {
      cached = undefined;
      return null;
    }
    if (cached?.key === key && cached.scope === scope && cached.expiresAt > Date.now()) return cached.request;
    const request = read(key, scope).catch(() => null);
    cached = { key, scope, expiresAt: Date.now() + ttl, request };
    return request;
  };
}

export function createQuotaReader(url: string, parse: (raw: unknown) => QuotaCard | null) {
  return createCachedQuotaReader(async key => parse(await readQuotaJson(url, key, AbortSignal.timeout(8_000))));
}

const limit = z.number().int().nonnegative().nullish();
const pageSchema = z.object({
  data: z.array(z.object({
    id: z.string().min(1),
    model: z.string().min(1),
    max_requests_per_1_minute: limit,
    max_tokens_per_1_minute: limit,
    max_requests_per_1_day: limit,
    max_images_per_1_minute: limit,
    max_audio_megabytes_per_1_minute: limit,
    batch_1_day_max_input_tokens: limit,
  })),
  last_id: z.string().nullish(),
  has_more: z.boolean(),
});
const number = new Intl.NumberFormat("en-US");

export async function readOpenAiRateLimits(key: string, projectId: string): Promise<QuotaCard | null> {
  if (!/^proj_[\w-]+$/.test(projectId)) return null;
  const url = new URL(`https://api.openai.com/v1/organization/projects/${projectId}/rate_limits`);
  url.searchParams.set("limit", "100");
  const signal = AbortSignal.timeout(8_000);
  const modelLimits: NonNullable<QuotaCard["modelLimits"]> = [];
  const seenCursors = new Set<string>();
  while (true) {
    const page = pageSchema.safeParse(await readQuotaJson(url, key, signal));
    if (!page.success) return null;
    for (const row of page.data.data) {
      const metrics = [
        [row.max_requests_per_1_minute, "requests/min"],
        [row.max_tokens_per_1_minute, "tokens/min"],
        [row.max_requests_per_1_day, "requests/day"],
        [row.max_images_per_1_minute, "images/min"],
        [row.max_audio_megabytes_per_1_minute, "audio MB/min"],
        [row.batch_1_day_max_input_tokens, "batch input tokens/day"],
      ] as const;
      const limits = metrics.flatMap(([value, unit]) => value == null ? [] : [`${number.format(value)} ${unit}`]);
      if (limits.length) modelLimits.push({ id: row.id, model: row.model, limits });
    }
    if (!page.data.has_more) break;
    const cursor = page.data.last_id ?? page.data.data.at(-1)?.id;
    if (!cursor || seenCursors.has(cursor)) return null;
    seenCursors.add(cursor);
    url.searchParams.set("after", cursor);
  }
  modelLimits.sort((a, b) => a.model.localeCompare(b.model));
  return { id: "openai-api", label: "OpenAI API", detail: "Project rate limits", windows: [], modelLimits };
}
