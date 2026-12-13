import { randomUUID } from "node:crypto";
import { getDeployStore } from "@netlify/blobs";

const defaultIdleMs = 4 * 60 * 60_000;

interface WakeHint { until: number; revision: string }
interface HintStore {
  getWithMetadata(key: string, options: { type: "json" }): Promise<{ data: unknown; etag?: string } | null>;
  setJSON(key: string, value: WakeHint, options?: { onlyIfNew: true } | { onlyIfMatch: string }): Promise<{ modified: boolean }>;
}

interface Cursor {
  skip: boolean;
  condition?: { onlyIfNew: true } | { onlyIfMatch: string };
}

export function createPlacementWake(store: () => HintStore, now = Date.now, key = "next-placement-work", maxIdleMs = defaultIdleMs) {
  const warn = () => console.warn("placement_wake_hint_unavailable");
  return {
    async read(): Promise<Cursor> {
      try {
        const row = await store().getWithMetadata(key, { type: "json" });
        if (!row) return { skip: false, condition: { onlyIfNew: true } };
        const hint = row.data as Partial<WakeHint> | null;
        const at = now();
        return {
          skip: typeof hint?.until === "number" && hint.until > at && hint.until <= at + maxIdleMs,
          condition: row.etag ? { onlyIfMatch: row.etag } : undefined,
        };
      } catch {
        warn();
        return { skip: false };
      }
    },
    async remember(cursor: Cursor, nextDue: string | null | undefined): Promise<void> {
      if (!cursor.condition) return;
      const maximum = now() + maxIdleMs;
      const parsed = nextDue ? Date.parse(nextDue) : maximum;
      const until = Number.isFinite(parsed) ? Math.min(parsed, maximum) : now();
      try {
        await store().setJSON(key, { until, revision: randomUUID() }, cursor.condition);
      } catch { warn(); }
    },
    async wake(): Promise<void> {
      // Conditional worker writes cannot hide a request committed while a worker was running.
      try {
        await store().setJSON(key, { until: 0, revision: randomUUID() });
      } catch { warn(); }
    },
  };
}

const hintStore = () => getDeployStore({
  name: "prospection95-worker-idle",
  consistency: "strong",
  region: "eu-central-1",
});

export const placementWake = createPlacementWake(hintStore);
export const warmupWake = createPlacementWake(hintStore, Date.now, "next-warmup-read", 24 * 3600000);
