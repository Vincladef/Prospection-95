import { z } from "zod";
import { HttpError } from "./http.mts";

export const trulyAccess = z.object({
  workspace: z.string().regex(/^[1-9][0-9]{0,14}$/),
  key: z
    .string()
    .trim()
    .min(8)
    .max(512)
    .regex(/^ti_(?:ws|pk)_[!-~]+$/),
});
export type Access = z.infer<typeof trulyAccess>;
const id = z.number().int().positive();
const count = z.number().int().min(0).max(1_000_000);
const day = z
  .object({
    date: z.iso.date(),
    sent: count,
    spamDetected: count,
    delivered: count,
    bounced: count,
  })
  .refine((row) => Math.max(row.delivered, row.bounced, row.spamDetected) <= row.sent);
const stats = z.object({
  accountId: id,
  emailAddress: z.string(),
  warmupStatus: z.string(),
  dailyBreakdown: z.array(day).max(30),
});
const invalid = () => new HttpError(502, "truly_invalid", "Relevé TrulyInbox incomplet ou invalide.");
const mismatch = () =>
  new HttpError(409, "truly_mismatch", "Vérifie que cette adresse exacte est connectée à cet espace TrulyInbox.");

async function call(access: Access, path: string, method: "GET" | "POST" = "GET") {
  const { workspace, key } = trulyAccess.parse(access);
  const response = await fetch(`https://lynx-api.trulyinbox.com/v2/workspaces/${workspace}/accounts${path}`, {
    method,
    redirect: "error",
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  }).catch(() => {
    throw new HttpError(503, "truly_network", "TrulyInbox est temporairement inaccessible.");
  });
  const body = await response.json().catch(() => null);
  if (response.status === 429) {
    const header = response.headers.get("retry-after");
    const seconds = Number(header ?? body?.error?.retry_after);
    const retry = Number.isFinite(seconds) && seconds > 0 ? Date.now() + seconds * 1000 : Date.parse(header ?? "");
    const retryAt = Number.isFinite(new Date(retry).getTime()) ? retry : Date.now() + 3600000;
    throw new HttpError(429, "truly_quota", "Quota TrulyInbox atteint. Réessaie plus tard.", { retryAt });
  }
  if (response.status === 403 && body?.error?.code === "api_access_not_in_plan")
    throw new HttpError(
      403,
      "truly_plan",
      "Cette offre TrulyInbox exclut l’API. Efface la clé pour utiliser le suivi manuel gratuit.",
    );
  if ([401, 403, 404].includes(response.status))
    throw new HttpError(
      422,
      "truly_access",
      "Vérifie la clé, l’espace et les droits de lecture des comptes et des statistiques.",
    );
  if (!response.ok) throw new HttpError(502, "truly_unavailable", "TrulyInbox n’a pas pu fournir le relevé.");
  if (!body?.data) throw invalid();
  return body.data as unknown;
}

export async function readTruly(access: Access, email: string, remoteId?: number) {
  const expected = email.trim().toLowerCase();
  if (remoteId === undefined) {
    const accounts = z
      .array(z.object({ id, emailAddress: z.string() }))
      .safeParse(await call(access, `?q=${encodeURIComponent(expected)}&limit=25`));
    if (!accounts.success) throw invalid();
    const matches = accounts.data.filter((a) => a.emailAddress.toLowerCase() === expected);
    if (matches.length !== 1) throw mismatch();
    remoteId = matches[0].id;
  }
  const result = stats.safeParse(await call(access, `/${id.parse(remoteId)}/analytics/stats?days=30`));
  if (!result.success) throw invalid();
  const data = result.data;
  if (data.accountId !== remoteId || data.emailAddress.toLowerCase() !== expected) throw mismatch();
  const days = data.dailyBreakdown;
  const today = new Date().toISOString().slice(0, 10);
  if (new Set(days.map((row) => row.date)).size !== days.length || days.some((row) => row.date >= today))
    throw invalid();
  const status = [
    "active",
    "paused",
    "inactive",
    "suspended",
    "throttled",
    "cooldown",
    "disconnected",
    "maintenance",
    "enabled",
    "disabled",
  ].includes(data.warmupStatus)
    ? data.warmupStatus
    : "unknown";
  return { remoteId, status, days };
}

export async function pauseTruly(access: Access, email: string, remoteId: number) {
  const target = id.parse(remoteId);
  const existing = await readTruly(access, email, target);
  if (["paused", "disabled", "inactive"].includes(existing.status)) return true;
  const data = await call(access, `/${target}/warmup/pause`, "POST");
  const result = z.object({ id, emailAddress: z.string(), warmupStatus: z.string() }).safeParse(data);
  return (
    result.success &&
    result.data.id === target &&
    result.data.emailAddress.toLowerCase() === email.toLowerCase() &&
    result.data.warmupStatus === "paused"
  );
}
