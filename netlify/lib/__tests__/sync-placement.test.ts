import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "@netlify/functions";
import { sqlOne, sqlTransaction } from "../db.mts";
import { sendGmailMessage } from "../gmail.mts";
import { placementProviders } from "../placement-provider.mts";
import { placementWake } from "../placement-wake.mts";
import worker from "../../functions/sync-placement.mts";

vi.mock("../db.mts", () => ({ sqlOne: vi.fn(), sqlTransaction: vi.fn() }));
vi.mock("../auth.mts", () => ({ isProductionOutboundEnabled: () => true }));
vi.mock("../gmail.mts", () => ({ sendGmailMessage: vi.fn() }));
vi.mock("../worker-idle.mts", () => ({
  workerGovernor: { shouldRun: async () => true, claimRoutineWindow: async () => true, quotaFailure: async () => {} },
}));
vi.mock("../placement-wake.mts", () => ({ placementWake: { read: vi.fn(), remember: vi.fn() } }));
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));
vi.mock("../placement-provider.mts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../placement-provider.mts")>(),
  placementProviders: { email_spam_tester: { reserve: vi.fn(), report: vi.fn() } },
}));

const context = {} as Context;
const request = new Request("https://test.example");
const adapter = placementProviders.email_spam_tester;

describe("scheduled placement work", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(placementWake.read).mockResolvedValue({ skip: false });
  });

  it("skips Neon and the provider when the next due time is known", async () => {
    vi.mocked(placementWake.read).mockResolvedValue({ skip: true });
    const response = await worker(request, context);
    expect(await response.json()).toMatchObject({ ok: true, skipped: "idle" });
    expect(sqlOne).not.toHaveBeenCalled();
    expect(adapter.reserve).not.toHaveBeenCalled();
  });

  it("plans, claims and remembers the next due time without provider work in an empty slot", async () => {
    vi.mocked(sqlOne).mockResolvedValue(null);
    const response = await worker(request, context);
    expect(await response.json()).toMatchObject({ ok: true, processed: 0 });
    expect(sqlOne).toHaveBeenCalledTimes(3);
    expect(placementWake.remember).toHaveBeenCalledOnce();
    expect(adapter.reserve).not.toHaveBeenCalled();
    expect(adapter.report).not.toHaveBeenCalled();
    expect(sendGmailMessage).not.toHaveBeenCalled();
  });

  it("sends one marked message and groups one first report read in the same slot", async () => {
    const at = Date.now();
    const task = { id: "fixture", service: "email_spam_tester", status: "allocating",
      email: "sender@example.test", credential_id: "fixture-credential", lease_token: "fixture-lease",
      public_results_accepted: true };
    const seeds = [
      { address: "gmail+test@example.test", provider: "gmail", mailboxType: "Gmail" },
      { address: "outlook@example.test", provider: "outlook", mailboxType: null },
    ];
    vi.mocked(sqlOne).mockResolvedValueOnce({ queued: 1 }).mockResolvedValueOnce(task).mockResolvedValueOnce({ ready: true })
      .mockResolvedValueOnce(null).mockResolvedValueOnce({
        ...task, status: "observing", report_token: "fixture-token", expires_at: new Date(at + 86400000).toISOString(),
        smtp_at: new Date(at).toISOString(), poll_attempts: 0,
      }).mockResolvedValue(null);
    vi.mocked(sqlTransaction).mockResolvedValueOnce([[], [{ ready: true }]]).mockResolvedValueOnce([[{ saved: true }], []]);
    vi.mocked(adapter.reserve).mockResolvedValue({
      token: "fixture-token", marker: "est-fixture", sendDeadline: new Date(at + 1800000).toISOString(),
      expiresAt: new Date(at + 86400000).toISOString(), firstReadAfter: at + 20000, seeds,
    });
    vi.mocked(sendGmailMessage).mockResolvedValue({
      state: "accepted", response: "fixture", messageId: "fixture", accepted: seeds.map(seed => seed.address), rejected: [],
    });
    vi.mocked(adapter.report).mockResolvedValue({
      terminal: false, status: "waiting", error: null, nextPollAt: at + 60000, observations: [],
    });

    const response = await worker(request, context);
    expect(await response.json()).toMatchObject({ ok: true, processed: 2 });
    expect(sendGmailMessage).toHaveBeenCalledOnce();
    expect(sendGmailMessage).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: seeds.map(seed => seed.address), subject: expect.stringContaining("est-fixture") }),
      expect.any(Function),
    );
    expect(adapter.report).toHaveBeenCalledExactlyOnceWith("fixture-token");
  });
});
