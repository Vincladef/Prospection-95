import { afterEach, describe, it, expect, vi } from "vitest";
import { prepareMode, type StoredMode } from "../delivery-mode.mts";
import { readTruly, pauseTruly } from "../trulyinbox.mts";
import { pauseBobwork } from "../bobwork.mts";

const email = "example+one@example.test";
const access = { workspace: "42", key: "ti_ws_fixture_only" };
const before: StoredMode = {
  email,
  role: "sender",
  delivery_mode: "bobwork",
  stop_pending: null,
  truly_credential_id: null,
  version: 3,
};
const report = {
  accountId: 7,
  emailAddress: email,
  warmupStatus: "active",
  dailyBreakdown: [{ date: "2025-01-02", sent: 10, spamDetected: 2, delivered: 7, bounced: 1, ignored: "private" }],
};
const response = (data: unknown) => Response.json({ data });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Exclusive per-sender delivery mode", () => {
  it("keeps local opt-out independent from remote status and blocks a second warm-up", async () => {
    await expect(prepareMode({ deliveryMode: "off" }, before)).resolves.toMatchObject({
      mode: "off",
      pending: "bobwork",
    });
    await expect(prepareMode({ deliveryMode: "trulyinbox" }, before)).rejects.toMatchObject({
      code: "stop_required",
    });
    const off = { ...before, delivery_mode: "off" as const, stop_pending: "bobwork" as const };
    await expect(prepareMode({ deliveryMode: "trulyinbox", stopped: "trulyinbox" }, off)).rejects.toMatchObject({
      code: "stop_required",
    });
    await expect(prepareMode({ deliveryMode: "trulyinbox", stopped: "bobwork" }, off)).resolves.toMatchObject({
      mode: "trulyinbox",
      pending: null,
      linked: null,
    });
  });
  it("never moves a linked key to a new address or enrolls a receiver", async () => {
    await expect(
      prepareMode(
        { email: "other@example.test" },
        { ...before, delivery_mode: "trulyinbox", truly_credential_id: "id" },
      ),
    ).rejects.toMatchObject({ code: "stop_before_edit" });
    await expect(prepareMode({ deliveryMode: "bobwork", role: "test_inbox" })).resolves.toMatchObject({
      mode: "off",
    });
  });
});

describe("TrulyInbox v2", () => {
  it("resolves the exact address and allowlists daily counts", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        response([
          { id: 7, emailAddress: email },
          { id: 9, emailAddress: "other@example.test" },
        ]),
      )
      .mockResolvedValueOnce(response(report));
    vi.stubGlobal("fetch", fetcher);
    const result = await readTruly(access, email);
    expect(fetcher.mock.calls[0][0]).toContain("accounts?q=example%2Bone%40example.test");
    expect(fetcher.mock.calls[1][0]).toBe(
      "https://lynx-api.trulyinbox.com/v2/workspaces/42/accounts/7/analytics/stats?days=30",
    );
    expect(fetcher.mock.calls[1][1]).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: { authorization: "Bearer " + access.key },
    });
    expect(result.days[0]).toMatchObject({ sent: 10, spamDetected: 2 });
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it("refuses a different remote mailbox or malformed report", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response({ ...report, accountId: 8 }))
      .mockResolvedValueOnce(response({ ...report, emailAddress: "other@example.test" }))
      .mockResolvedValueOnce(
        response({ ...report, dailyBreakdown: [...report.dailyBreakdown, ...report.dailyBreakdown] }),
      );
    vi.stubGlobal("fetch", fetcher);
    for (const code of ["truly_mismatch", "truly_mismatch", "truly_invalid"])
      await expect(readTruly(access, email, 7)).rejects.toMatchObject({ code });
  });
  it("handles excluded plans and quota delays without reflecting upstream secrets", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ error: { code: "api_access_not_in_plan", message: access.key } }, { status: 403 }),
        )
        .mockResolvedValueOnce(Response.json({ error: { retry_after: 120 } }, { status: 429 })),
    );
    const at = Date.now();
    const error = await readTruly(access, email).catch((e) => e);
    expect(error.code).toBe("truly_plan");
    expect(error.message).not.toContain(access.key);
    const quota = await readTruly(access, email).catch((e) => e);
    expect(quota.details.retryAt).toBeGreaterThanOrEqual(at + 120000);
  });
  it("only accepts a matching pause response", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response(report))
      .mockResolvedValueOnce(response({ id: 9, emailAddress: email, warmupStatus: "paused" }));
    vi.stubGlobal("fetch", fetcher);
    await expect(pauseTruly(access, email, 7)).resolves.toBe(false);
    expect(fetcher.mock.calls[1][0]).toMatch(/accounts\/7\/warmup\/pause$/);
    expect(fetcher.mock.calls[1][1].method).toBe("POST");
  });
  it("does not transmit a Gmail password", async () => {
    vi.stubGlobal("fetch", vi.fn());
    await expect(readTruly({ ...access, key: "abcdefghijklmnop" }, email)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

it("checks BobWork status after pausing and avoids re-sending a pause", async () => {
  vi.stubEnv("BOBWORK_API", "fixture");
  const boxes = (status: string) => Response.json({ mailboxes: [{ email, status }] });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(boxes("active"))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(boxes("active"))
    .mockResolvedValueOnce(boxes("paused"));
  vi.stubGlobal("fetch", fetcher);
  expect(await pauseBobwork(email)).toBe(false);
  expect(await pauseBobwork(email)).toBe(true);
  expect(fetcher.mock.calls.filter((call) => call[1].method === "POST")).toHaveLength(1);
});
