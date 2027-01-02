import { describe, expect, it, vi } from "vitest";
import { collectTruly, normalizeReading } from "../truly-rest.mts";
import { trulyReader } from "../truly-rest-reader.mts";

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
  it("copies visible evidence without interpreting the legend or exposing history", async () => {
    const overview = "Reputation score\n97\nOutreach ready\nNot ready\nWarming up\nThis mailbox is ready for outreach.\nLast 7 days\nSent\n50\nReplies\n4\nSpam\n0%\nRecent mailbox history\nPRIVATE SUBJECT\nPRIVATE SNIPPET\nReputation score over time\nLast 30 days\nSetup & authentication\nDKIM record\nValid";
    const original = Object.getOwnPropertyDescriptor(globalThis, "document");
    const body = { innerText: overview };
    Object.defineProperty(globalThis, "document", { configurable: true, value: { body, querySelector: () => body } });
    let url = "https://my.trulyinbox.com/";
    const fakePage = {
      url: () => url, goto: async (target: string) => { url = target; },
      waitForTimeout: async () => {},
      getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
      evaluate: (f: () => unknown, arg?: unknown) => arg ? { href: "/email-accounts/7", measures: {} } : f(),
    };
    try {
      const reading = await new Function("page", "email", "return (async()=>{" + trulyReader + "})()")(fakePage, claim.email);
      expect(reading.state).toBe("mailbox_verified");
      expect(reading.snapshot).toContain("Outreach ready\nNot ready\nWarming up");
      expect(reading.snapshot).toContain("Spam\n0%");
      expect(reading.snapshot).not.toContain("PRIVATE");
      expect(reading.report).toBeNull(); // 0% isn't a count; Replies=4 must not become Spam.
      expect(reading).not.toHaveProperty("ready");
    } finally {
      if (original) Object.defineProperty(globalThis, "document", original);
      else Reflect.deleteProperty(globalThis, "document");
    }
  });
  it("reads Analytics, then reopens an incomplete Overview without mixing the texts", async () => {
    const initial = "Reputation score\nNot ready\nWarming up\nOutreach ready\nLast 7 days\nSent\n50\nSpam";
    const second = "Reputation score\n97\nOutreach ready\nLast 7 days\nSent\n50\nSpam\n0%";
    const analytics = "Email placement\nLast 7 days\nInbox\n50\nSpam\n0%";
    let view="Overview", returned=false, url="https://my.trulyinbox.com/";
    const clicks: string[]=[];
    const original = Object.getOwnPropertyDescriptor(globalThis,"document");
    const body = {get innerText(){return view==="Analytics"?analytics:returned?second:initial}};
    Object.defineProperty(globalThis,"document",{configurable:true,value:{body,querySelector:()=>body}});
    const page = {
      url:()=>url, goto:async(u:string)=>{url=u},waitForTimeout:async()=>{},
      getByRole:(role:string,options:{name?:unknown})=>{
        const name=options.name;
        return {count:async()=>1,first:()=>({isVisible:async()=>role==="tab"&&typeof name==="string",
          click:async()=>{if(typeof name==="string"){clicks.push(name);view=name;returned=returned||name==="Overview";}}})};
      },
      evaluate:(f:()=>unknown,arg?:unknown)=>arg?{href:"/email-accounts/7",measures:{}}:f(),
    };
    try {
      const reading = await new Function("page","email","return (async()=>{"+trulyReader+"})()")(page,claim.email);
      expect(clicks).toEqual(["Analytics","Overview"]);
      expect(reading.snapshot).toContain("[Overview 7d visible]\n[Overview]\n"+second);
      expect(reading.snapshot).toContain("[Analytics]\n"+analytics);
    } finally {
      if(original)Object.defineProperty(globalThis,"document",original);
      else Reflect.deleteProperty(globalThis,"document");
    }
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
