import { describe, expect, it, vi } from "vitest";
import { collectTruly, normalizeReading } from "../truly-rest.mts";

const claim = { ticket: "fixture-ticket", profile_id: "fixture_at_example.org", email: "fixture@example.org" };

describe("TrulyInbox REST Kernel collection", () => {
  it("uses the literal counts and preserves literal counts and keeps interpretation separate", () => {
    expect(normalizeReading({ state: "mailbox_verified", report: { sent: 49, spam: 0, ready: null } }))
      .toEqual({ state: "observed", metrics: { sent: 49, spam: 0, spam_pct: 0 }, snapshot: null, closed: true });
    expect(normalizeReading({ state: "mailbox_verified", report: { sent: 0, spam: 0, ready: true } }).metrics)
      .toEqual({ sent: 0, spam: 0 });
  });
  it("passes the verified overview through even if numeric parsing failed", () => {
    const snapshot = "Reputation score\n97\nOutreach ready\nNot ready\nWarming up\nThis mailbox is ready for outreach.\nLast 7 days\nSent\n50\nSpam\n0%";
    expect(normalizeReading({ state: "mailbox_verified", snapshot, report: null }))
      .toEqual({ state: "no_data", metrics: {}, snapshot, closed: true });
    expect(normalizeReading({ state: "mailbox_verified", snapshot, report: { sent: 50, spam: 0 } }))
      .toEqual({ state: "observed", metrics: { sent: 50, spam: 0, spam_pct: 0 }, snapshot, closed: true });
    expect(normalizeReading({ state: "site_login_required", snapshot }).snapshot).toBeNull();
  });
  it("does not infer spam from deliverability or accept bad denominators", () => {
    expect(normalizeReading({ state: "mailbox_verified", measures: { Deliverability: "93%" } }).state).toBe("no_data");
    expect(normalizeReading({ state: "mailbox_verified", report: { sent: 1, spam: 2 } }).state).toBe("no_data");
    expect(normalizeReading({ state: "site_challenge" }).state).toBe("restricted");
  });
  it("never opens a browser when the authorized profile does not match", async () => {
    const api = vi.fn(async () => Response.json([{ id: "another-profile", name: "unrelated" }]));
    expect((await collectTruly(api, claim)).state).toBe("unavailable");
    expect(api).toHaveBeenCalledTimes(1);
  });
  it("opens the exact profile headless, closes it and returns only clean metrics", async () => {
    const api = vi.fn(async (_path: string, method?: string) => {
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (_path.startsWith("/profiles?")) return Response.json([{ id: "verified-profile", name: claim.profile_id }]);
      if (_path === "/browsers") return Response.json({ session_id: "verified-session" });
      return Response.json({ success: true, result: { state: "mailbox_verified", report: { sent: 79, spam: 16, ready: false } } });
    });
    const result = await collectTruly(api, claim);
    expect(result).toEqual({ state: "observed", metrics: { sent: 79, spam: 16, spam_pct: 20.25 }, snapshot: null, closed: true });
    expect(api.mock.calls[0]?.[0]).toContain("name=fixture_at_example.org");
    expect(api).toHaveBeenCalledWith("/browsers", "POST", expect.objectContaining({ headless: true, profile: { id: "verified-profile", save_changes: false }, challenge_handling: { enabled: false } }), expect.any(Number));
    expect(api).toHaveBeenLastCalledWith("/browsers/verified-session", "DELETE", undefined, expect.any(Number));
  });
  it("closes after a provider failure and discloses cleanup failure only as a boolean", async () => {
    const api = vi.fn(async (path: string, method?: string) => {
      if (path.startsWith("/profiles?")) return Response.json([{ id: "verified-profile", name: claim.profile_id }]);
      if (path === "/browsers") return Response.json({ session_id: "verified-session" });
      if (method === "DELETE") return new Response(null, { status: 502 });
      throw new Error("private provider response");
    });
    expect(await collectTruly(api, claim)).toEqual({ state: "unavailable", metrics: {}, snapshot: null, closed: false });
    expect(api).toHaveBeenLastCalledWith("/browsers/verified-session", "DELETE", undefined, expect.any(Number));
  });
});
