import { describe, expect, it } from "vitest";
import { createPlacementWake } from "../placement-wake.mts";

function fixture() {
  let at = Date.parse("2026-12-13T10:00:00Z");
  let value: unknown;
  let revision = 0;
  const hints = createPlacementWake(() => ({
    async getWithMetadata() {
      return revision ? { data: value, etag: String(revision) } : null;
    },
    async setJSON(_key, next, condition) {
      if (condition && ("onlyIfNew" in condition ? revision > 0 : condition.onlyIfMatch !== String(revision))) {
        return { modified: false };
      }
      value = next;
      revision++;
      return { modified: true };
    },
  }), () => at);
  return { hints, hoursLater(hours: number) { at += hours * 60 * 60_000; } };
}

describe("placement wake hint", () => {
  it("skips idle slots until the next due time with a bounded fallback", async () => {
    const { hints, hoursLater } = fixture();
    const cursor = await hints.read();
    expect(cursor.skip).toBe(false);
    await hints.remember(cursor, "2026-12-14T08:00:00Z");
    hoursLater(3);
    expect((await hints.read()).skip).toBe(true);
    hoursLater(1);
    expect((await hints.read()).skip).toBe(false);
  });

  it("keeps a concurrent manual request actionable", async () => {
    const { hints } = fixture();
    await hints.wake();
    const cursor = await hints.read();
    await hints.wake();
    await hints.remember(cursor, "2026-12-13T12:00:00Z");
    expect((await hints.read()).skip).toBe(false);
  });
});
