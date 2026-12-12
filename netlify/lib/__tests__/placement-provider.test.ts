import { describe, expect, it, vi } from "vitest";
import { emailSpamTester, inboxCheck, placementSeedKey, quotaRetryAt } from "../placement-provider.mts";

const sendBy = "2026-12-12T14:30:00Z";
const expires = "2027-01-11T14:00:00Z";

describe("placement provider contracts", () => {
  it("uses the availability endpoint and requires consent before reserving Email Spam Tester seeds", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ providers: ["yahoo", "outlook", "outlook"] }))
      .mockResolvedValueOnce(Response.json({
        slug: "placement-a", marker: "est-abcd", deadline: sendBy, expires_at: expires, status: "waiting",
        results: [
          { address: "gmail+test@example.test", provider: "gmail", kind: "Gmail" },
          { address: "workspace@example.test", provider: "gmail", kind: "Google Workspace" },
        ],
        fleet: { status: "observing", results: [
          { address: "outlook@example.test", provider: "outlook", available: true },
          { address: "unavailable@example.test", provider: "yahoo", available: false },
        ] },
      }, { status: 201 }));
    const provider = emailSpamTester(fetcher);
    await expect(provider.availability()).resolves.toEqual(["outlook", "yahoo"]);
    await expect(provider.reserve("sender@example.test", false)).rejects.toMatchObject({ status: 403 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const reserved = await provider.reserve("sender@example.test", true);
    expect(reserved.seeds.map(seed => seed.address)).toEqual(["gmail+test@example.test", "workspace@example.test", "outlook@example.test"]);
    expect(fetcher.mock.calls[1][1]?.body).toBe('{"public_results_accepted":true}');
    expect(reserved.marker).toBe("est-abcd");
  });

  it("accepts a fleet-only reservation and waits for fleet even when Gmail has finished", async () => {
    const fleet = { status: "settling", results: [
      { address: "outlook@example.test", provider: "outlook", placement: "spam", available: true },
      { address: "yahoo@example.test", provider: "yahoo", placement: "not_observed", available: true },
    ] };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      slug: "fleet-only", marker: "est-fleet", deadline: sendBy, expires_at: expires,
      status: "complete", results: [], fleet,
    })).mockResolvedValueOnce(Response.json({ status: "complete", results: [], fleet }))
      .mockResolvedValueOnce(Response.json({ status: "complete", results: [
        { address: "gmail@example.test", provider: "gmail", placement: "promotions" },
      ], fleet: { ...fleet, status: "finished" } }));
    const provider = emailSpamTester(fetcher);
    expect((await provider.reserve("sender@example.test", true)).seeds).toHaveLength(2);
    const partial = await provider.report("fleet-only");
    expect(partial.terminal).toBe(false);
    expect(partial.observations[1].outcome).toBe("unknown");
    const complete = await provider.report("fleet-only");
    expect(complete.terminal).toBe(true);
    expect(complete.observations).toEqual([
      expect.objectContaining({ seed_key: placementSeedKey("gmail@example.test"), outcome: "inbox", category: "promotions" }),
      expect.objectContaining({ outcome: "spam" }),
      expect.objectContaining({ outcome: "not_received" }),
    ]);
  });

  it("matches the guest Inbox Check report by provider when result emails are hidden", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      token: "inbox-a", expires_at: expires,
      send_to: [{ email: "seed+gmail@example.test", provider: "Gmail" }, { email: "seed+outlook@example.test", provider: "Outlook" }],
    })).mockResolvedValueOnce(Response.json({
      status: "done", results: [{ provider_id: "gmail", provider: "Gmail", placement: "inbox", received_at: sendBy },
        { provider_id: "outlook", provider: "Outlook", placement: "not_received" }],
    }));
    const provider = inboxCheck(fetcher);
    expect((await provider.reserve("sender@example.test", false)).seeds[0].address).toContain("+gmail");
    expect((await provider.report("inbox-a")).observations).toEqual([
      expect.objectContaining({ seed_key: "gmail", outcome: "inbox" }),
      expect.objectContaining({ seed_key: "outlook", outcome: "not_received" }),
    ]);
  });

  it("honors the later provider reset and avoids immediate retries without a reset", () => {
    const now = Date.parse("2026-12-12T13:00:00Z");
    expect(quotaRetryAt("60", { detail: { reset_at: "2026-12-12T14:00:00Z" } }, now)).toBe(now + 3_600_000);
    expect(quotaRetryAt(null, {}, now)).toBe(now + 1_800_000);
  });
});
