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

export function parseGoUsage(raw: unknown): QuotaCard | null {
  const result = goSchema.safeParse(raw);
  if (!result.success) return null;
  const { rolling, weekly, monthly } = result.data.usage;
  const windows = [
    { label: "5h", meter: rolling }, { label: "7d", meter: weekly }, { label: "Monthly", meter: monthly },
  ].map(({ label, meter }) => ({ label, usedPercent: meter.percent, resetsAt: meter.resetsAt }));
  return { id: "opencode-go", label: "OpenCode Go", detail: null, windows };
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

export function createQuotaReader(url: string, parse: (raw: unknown) => QuotaCard | null) {
  let cached: { key: string; expiresAt: number; request: Promise<QuotaCard | null> } | undefined;
  return async (key: string | undefined): Promise<QuotaCard | null> => {
    if (!key) {
      cached = undefined;
      return null;
    }
    if (cached?.key === key && cached.expiresAt > Date.now()) return cached.request;
    const request = fetch(url, {
      headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    }).then(async response => response.ok ? parse(await response.json()) : null).catch(() => null);
    cached = { key, expiresAt: Date.now() + 60_000, request };
    return request;
  };
}
