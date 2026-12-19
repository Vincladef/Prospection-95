import { getDeployStore } from "@netlify/blobs";

export const IDLE_CHECK_MINUTES = 30;
export const IDLE_CHECK_MS = IDLE_CHECK_MINUTES * 60_000;
export const IDLE_CHECK_INTERVAL = `${IDLE_CHECK_MINUTES} minutes`;
const QUOTA_BACKOFF_MS = 15 * 60_000;
const ACTIVE_MS = 3 * 60_000;
export type IdleWorker = "dispatch" | "mailboxes" | "unified" | "drafts";
type Hint = { kind: "quiet" | "active" | "quota"; until: number; at: number };
interface HintStore {
  get(key: string, options: { type: "json" }): Promise<unknown>;
  getWithMetadata(key: string, options: { type: "json" }): Promise<{ data: unknown; etag?: string } | null>;
  setJSON(key: string, value: Hint, options?: { onlyIfNew: true } | { onlyIfMatch: string }): Promise<{ modified: boolean }>;
}

export function isQuotaFailure(error: unknown): boolean {
  const detail = error as { code?: unknown; message?: unknown };
  return detail?.code === "53000" || /your (?:account|project|account or project) has exceeded the quota/i.test(String(detail?.message ?? ""));
}

/** Hints control polling only. They never authorize an operation or replace a DB lease. */
export function createWorkerGovernor(store: () => HintStore, now = Date.now) {
  const nextBoundary = (at: number) => (Math.floor(at / IDLE_CHECK_MS) + 1) * IDLE_CHECK_MS;
  function valid(value: unknown, maxAge: number): value is Hint {
    if (!value || typeof value !== "object") return false;
    const hint = value as Partial<Hint>;
    return ["quiet", "active", "quota"].includes(hint.kind ?? "")
      && Number.isFinite(hint.at) && Number.isFinite(hint.until)
      && hint.at! <= now() && now() - hint.at! <= maxAge
      && hint.until! <= hint.at! + maxAge;
  }
  const warning = () => console.warn("worker_idle_cache_unavailable");
  async function write(key: string, kind: Hint["kind"], until: number) {
    try { await store().setJSON(key, { kind, until, at: now() }); }
    catch { warning(); }
  }
  return {
    async shouldRun(worker: IdleWorker): Promise<boolean> {
      try {
        const state = await store().get(worker, { type: "json" });
        if (!valid(state, IDLE_CHECK_MS) || state.until <= now()) return true;
        if (state.kind === "active") return true;
        if (state.kind === "quota") return false;
        // Separate key: publishing an idle hint cannot overwrite a concurrent UI wake-up.
        const activity = await store().get("interactive", { type: "json" });
        return valid(activity, ACTIVE_MS) && activity.kind === "active" && activity.until > now();
      } catch { warning(); return true; }
    },
    async shouldProbe(worker: IdleWorker): Promise<boolean> {
      try {
        const [state, activity] = await Promise.all([
          store().get(worker, { type: "json" }),
          store().get("interactive", { type: "json" }),
        ]);
        if (valid(activity, ACTIVE_MS) && activity.kind === "active" && activity.until > now()) return false;
        return !(valid(state, IDLE_CHECK_MS) && state.kind === "active" && state.until > now());
      } catch { warning(); return false; }
    },
    async isInteractive(): Promise<boolean> {
      try {
        const value = await store().get("interactive", { type: "json" });
        return valid(value, ACTIVE_MS) && value.kind === "active" && value.until > now();
      } catch { warning(); return true; }
    },
    async claimRoutineWindow(worker: IdleWorker, windowMs = IDLE_CHECK_MS): Promise<boolean> {
      try {
        const blobs = store();
        const key = `${worker}-routine`;
        const previous = await blobs.getWithMetadata(key, { type: "json" });
        const at = now();
        if (valid(previous?.data, windowMs) && previous.data.until > at) return false;
        if (previous && !previous.etag) return true;
        const options = previous?.etag ? { onlyIfMatch: previous.etag } : { onlyIfNew: true as const };
        const until = (Math.floor(at / windowMs) + 1) * windowMs;
        const result = await blobs.setJSON(key, { kind: "active", at, until }, options);
        return result.modified;
      } catch { warning(); return true; }
    },
    rest(worker: IdleWorker, nextDueAt?: number) {
      const boundary = nextBoundary(now());
      const until = nextDueAt !== undefined && Number.isFinite(nextDueAt) && nextDueAt > now()
        ? Math.min(boundary, nextDueAt) : boundary;
      console.info("worker_idle_until", { worker, until: new Date(until).toISOString() });
      return write(worker, "quiet", until);
    },
    keepActive(worker: IdleWorker) { return write(worker, "active", now() + ACTIVE_MS); },
    noteActivity() { return write("interactive", "active", now() + ACTIVE_MS); },
    async quotaFailure(worker: IdleWorker, error: unknown) {
      if (isQuotaFailure(error)) {
        await write(worker, "quota", now() + QUOTA_BACKOFF_MS);
      }
    },
  };
}

// Per-deploy scope isolates previews and naturally discards hints when deploying or rolling back.
// No CRM data, account settings, credentials or commercial eligibility is cached here.
export const workerGovernor = createWorkerGovernor(() => getDeployStore({
  name: "prospection95-worker-idle",
  consistency: "strong",
  region: "eu-central-1",
}));
