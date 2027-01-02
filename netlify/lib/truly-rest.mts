import { trulyReader } from "./truly-rest-reader.mts";

type Claim = { ticket: string; profile_id: string; email: string };
type Metrics = { sent: number; spam: number; spam_pct?: number };
type Result = { state: "observed" | "unavailable" | "no_data" | "expired" | "restricted"; metrics: Metrics | Record<string, never>; snapshot: string | null; closed: boolean };
type Api = (path: string, method?: "GET" | "POST" | "DELETE", payload?: object, ms?: number) => Promise<Response>;

const dashboard = "https://my.trulyinbox.com/";
const noReading = (state: Result["state"] = "unavailable"): Result => ({ state, metrics: {}, snapshot: null, closed: true });
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export function normalizeReading(raw: unknown): Result {
  const x = object(raw);
  if (x.state === "site_challenge") return noReading("restricted");
  if (x.state === "site_login_required") return noReading("expired");
  if (x.state !== "mailbox_verified") return noReading();
  const snapshot = typeof x.snapshot === "string" && x.snapshot.trim() ? x.snapshot.slice(0, 12000) : null;
  const r = object(x.report);
  if (typeof r.sent !== "number" || typeof r.spam !== "number" ||
      !Number.isInteger(r.sent) || !Number.isInteger(r.spam) || r.sent < 0 ||
      r.sent > 1e6 || r.spam < 0 || r.spam > r.sent) return { ...noReading("no_data"), snapshot };
  const metrics: Metrics = { sent: r.sent, spam: r.spam };
  if (r.sent > 0) metrics.spam_pct = Math.round(r.spam / r.sent * 10_000) / 100;
  return { state: "observed", metrics, snapshot, closed: true };
}

export function kernelApi(key: string): Api {
  return (path, method = "GET", payload, ms = 8000) => fetch("https://api.onkernel.com" + path, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      accept: "application/json",
      ...(payload ? { "content-type": "application/json" } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(ms),
  });
}

async function resolveProfile(api: Api, profile: string): Promise<string | null> {
  if (!/^[a-z0-9._-]{8,255}$/i.test(profile)) return null;
  if (!profile.includes("_at_")) {
    const response = await api("/profiles/" + encodeURIComponent(profile));
    if (!response.ok) return null;
    const match = object(await response.json());
    return match.id === profile ? profile : null;
  }
  const response = await api("/profiles?name=" + encodeURIComponent(profile) + "&limit=10");
  if (!response.ok) return null;
  const raw: unknown = await response.json();
  const obj = object(raw);
  const items = Array.isArray(raw) ? raw : obj.items ?? obj.profiles ?? obj.data;
  if (!Array.isArray(items)) return null;
  const matches = items.map(object).filter(x => x.name === profile);
  return matches.length === 1 && typeof matches[0].id === "string" ? matches[0].id : null;
}

export async function collectTruly(api: Api, claim: Claim, includeTrend = false): Promise<Result> {
  let session = "";
  let result = noReading();
  try {
    const id = await resolveProfile(api, claim.profile_id);
    if (!id) return result;
    const browser = await api("/browsers", "POST", {
      headless: true,
      start_url: dashboard,
      profile: { id, save_changes: false },
      start_replay: false,
      challenge_handling: { enabled: false },
      timeout_seconds: 90,
    }, 14000);
    if (!browser.ok) return result;
    const b = object(await browser.json());
    session = typeof b.session_id === "string" ? b.session_id : "";
    if (!session) return result;
    const response = await api("/browsers/" + encodeURIComponent(session) + "/playwright/execute", "POST", {
      code: "const email=" + JSON.stringify(claim.email) + ";\nconst includeTrend="+String(includeTrend)+";\n" + trulyReader,
      timeout_sec: includeTrend ? 56 : 43,
    }, includeTrend ? 59000 : 46000);
    if (response.ok) {
      const reading = object(await response.json());
      if (reading.success !== false) {
        result = normalizeReading(typeof reading.result === "string" ? JSON.parse(reading.result) : reading.result);
      }
    }
  } catch {
    // Never log provider payloads, private URLs, headers, addresses, or keys.
    result = noReading();
  } finally {
    if (session) {
      try {
        const closed = await api("/browsers/" + encodeURIComponent(session), "DELETE", undefined, 6000);
        result.closed = closed.ok || closed.status === 404;
      } catch {
        result.closed = false;
      }
    }
  }
  return result;
}
