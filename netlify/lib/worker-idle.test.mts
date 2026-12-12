import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerGovernor, IDLE_CHECK_MS } from "./worker-idle.mts";

describe("worker sleep hints", () => {
  const start = Date.parse("2026-11-19T08:00:00Z");
  afterEach(() => vi.restoreAllMocks());
  function fixture() {
    let time = start;
    const records = new Map<string, unknown>();
    const etags = new Map<string, string>();
    const storage = {
      get: vi.fn(async (key: string) => records.get(key) ?? null),
      getWithMetadata: vi.fn(async (key: string) => records.has(key)
        ? { data: records.get(key), etag: etags.get(key) } : null),
      setJSON: vi.fn(async (key: string, value: unknown, options?: { onlyIfNew?: true; onlyIfMatch?: string }) => {
        if (options?.onlyIfNew && records.has(key)) return { modified: false };
        if (options?.onlyIfMatch && options.onlyIfMatch !== etags.get(key)) return { modified: false };
        records.set(key, value);
        etags.set(key, String(Number(etags.get(key) ?? 0) + 1));
        return { modified: true };
      }),
    };
    return { records, storage, governor: createWorkerGovernor(() => storage, () => time),
      advance: (ms: number) => { time += ms; } };
  }
  it("runs a cold worker, then avoids SQL wakeups until a shared half-hour boundary", async () => {
    const f = fixture();
    expect(await f.governor.shouldRun("dispatch")).toBe(true);
    await f.governor.rest("dispatch");
    for (let minute = 1; minute < IDLE_CHECK_MS / 60_000; minute++) {
      f.advance(60_000);
      expect(await f.governor.shouldRun("dispatch")).toBe(false);
    }
    f.advance(60_000);
    expect(await f.governor.shouldRun("dispatch")).toBe(true);
  });
  it("wakes immediately on authenticated activity even if an idle hint was written afterwards", async () => {
    const f = fixture();
    await f.governor.noteActivity();
    await f.governor.rest("unified");
    expect(await f.governor.shouldRun("unified")).toBe(true);
    f.advance(180_000);
    expect(await f.governor.shouldRun("unified")).toBe(false);
  });
  it("keeps a backlog responsive without waking unrelated workers", async () => {
    const f = fixture();
    await f.governor.rest("mailboxes");
    await f.governor.keepActive("unified");
    expect(await f.governor.shouldRun("unified")).toBe(true);
    expect(await f.governor.shouldRun("mailboxes")).toBe(false);
  });
  it("fails open on missing, malformed, future or excessively long hints", async () => {
    const f = fixture();
    for (const value of [null, {}, { kind: "quiet", at: start + 1, until: start + 90_000 },
      { kind: "quiet", at: start, until: start + IDLE_CHECK_MS * 2 }]) {
      f.records.set("drafts", value);
      expect(await f.governor.shouldRun("drafts")).toBe(true);
    }
    f.storage.get.mockRejectedValueOnce(new Error("unavailable"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await f.governor.shouldRun("drafts")).toBe(true);
  });
  it("backs off a quota failure without changing business settings, then retries automatically", async () => {
    const f = fixture();
    await f.governor.quotaFailure("dispatch", new Error("Your account or project has exceeded the quota."));
    await f.governor.noteActivity();
    expect(await f.governor.shouldRun("dispatch")).toBe(false);
    f.advance(IDLE_CHECK_MS);
    expect(await f.governor.shouldRun("dispatch")).toBe(true);
  });
  it("wakes for an already known due date before the next idle boundary", async () => {
    const f = fixture();
    await f.governor.rest("dispatch", start + 120_000);
    f.advance(60_000);
    expect(await f.governor.shouldRun("dispatch")).toBe(false);
    f.advance(60_000);
    expect(await f.governor.shouldRun("dispatch")).toBe(true);
  });
  it("does not treat an unrelated error as a quota suspension", async () => {
    const f = fixture();
    await f.governor.quotaFailure("dispatch", new Error("account_daily_quota_exceeded"));
    expect(f.storage.setJSON).not.toHaveBeenCalled();
  });
  it("groups idle probes instead of waking the database once per minute", async () => {
    const f = fixture();
    let probes = 0;
    for (let minute = 0; minute < 60; minute++) {
      for (const worker of ["dispatch", "mailboxes", "unified", "drafts"] as const) {
        if (await f.governor.shouldRun(worker)) { probes++; await f.governor.rest(worker); }
      }
      f.advance(60_000);
    }
    expect(probes).toBe(8); // Two shared wakes/hour, four worker probes at each wake.
  });
  it("probes an idle dispatcher but leaves active SMTP pacing alone", async () => {
    const f = fixture();
    expect(await f.governor.shouldProbe("dispatch")).toBe(true);
    await f.governor.keepActive("dispatch");
    expect(await f.governor.shouldProbe("dispatch")).toBe(false);
    f.advance(180_000);
    expect(await f.governor.shouldProbe("dispatch")).toBe(true);
    await f.governor.noteActivity();
    expect(await f.governor.shouldProbe("dispatch")).toBe(false);
  });
  it("allows only one routine batch per idle window, including concurrent starts and renewals", async () => {
    const f = fixture();
    for (let window = 0; window < 2; window++) {
      const results = await Promise.all([
        f.governor.claimRoutineWindow("unified"), f.governor.claimRoutineWindow("unified"),
      ]);
      expect(results).toEqual([true, false]);
      expect(await f.governor.shouldRun("unified")).toBe(true);
      f.advance(IDLE_CHECK_MS);
    }
  });

});
