import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "@netlify/functions";

vi.mock("../worker-idle.mts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../worker-idle.mts")>(),
  workerGovernor: { shouldRun: vi.fn(), shouldProbe: vi.fn(), claimRoutineWindow: vi.fn(), rest: vi.fn(), keepActive: vi.fn(), quotaFailure: vi.fn(), isInteractive: vi.fn(), noteActivity: vi.fn() },
}));
vi.mock("../db.mts", () => ({ sqlOne: vi.fn(), sqlQuery: vi.fn(), sqlTransaction: vi.fn(), pingDatabase: vi.fn() }));
vi.mock("../auth.mts", () => ({ isProductionOutboundEnabled: vi.fn(() => true) }));
vi.mock("../mail.mts", () => ({ createMailDraft: vi.fn(), sendMailMessage: vi.fn() }));
vi.mock("../imap.mts", () => ({ fetchMailboxDelta: vi.fn() }));
vi.mock("../mailbox-sync.mts", () => ({ recordMailboxMessages: vi.fn(), refreshConversation: vi.fn() }));
vi.mock("../unified-mailbox-sync.mts", () => ({
  processMailboxJob: vi.fn(), refreshMailboxThread: vi.fn(), refreshUnifiedConversation: vi.fn(),
}));
vi.mock("../reply-content-recovery.mts", () => ({ recoverReplyContent: vi.fn() }));
vi.mock("../draft-recovery.mts", () => ({ recoverFalseSentDraft: vi.fn() }));
vi.mock("../tracking.mts", () => ({ prepareTrackedMessage: vi.fn(), trackingBaseUrl: vi.fn() }));
vi.mock("node:crypto", () => ({ randomUUID: vi.fn(() => "worker-test"), randomInt: vi.fn(() => 0) }));
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));

import { randomInt } from "node:crypto";
import { sqlOne, sqlQuery } from "../db.mts";
import { isProductionOutboundEnabled } from "../auth.mts";
import { workerGovernor } from "../worker-idle.mts";
import { fetchMailboxDelta } from "../imap.mts";
import { recordMailboxMessages } from "../mailbox-sync.mts";
import { recoverReplyContent } from "../reply-content-recovery.mts";
import { recoverFalseSentDraft } from "../draft-recovery.mts";
import { processMailboxJob, refreshMailboxThread } from "../unified-mailbox-sync.mts";
import { sendMailMessage, createMailDraft } from "../mail.mts";
import dispatch from "../../functions/dispatch-outbox.mts";
import mailboxes from "../../functions/sync-mailboxes.mts";
import unified from "../../functions/sync-unified-mailbox.mts";
import drafts from "../../functions/sync-drafts.mts";

const context = {} as Context;
const request = () => new Request("https://test.invalid/worker", { method: "POST" });
const box = (id: string) => ({ account_id: id, email: id + "@example.test", credential_id: "credential-" + id,
  mailbox_name: "INBOX", uidvalidity: "1", last_uid: 0, recent_since: "2026-11-01T00:00:00Z" });

describe("idle workers and bounded catch-up", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(isProductionOutboundEnabled).mockReturnValue(true);
    vi.mocked(workerGovernor.shouldRun).mockResolvedValue(true);
    vi.mocked(workerGovernor.isInteractive).mockResolvedValue(false);
    vi.mocked(workerGovernor.shouldProbe).mockResolvedValue(false);
    vi.mocked(workerGovernor.claimRoutineWindow).mockResolvedValue(true);
    vi.mocked(recoverReplyContent).mockResolvedValue(0);
    vi.mocked(recoverFalseSentDraft).mockResolvedValue(undefined as never);
    vi.mocked(sqlQuery).mockResolvedValue([]);
  });
  it.each([["dispatch", dispatch], ["mailboxes", mailboxes], ["unified", unified], ["drafts", drafts]] as const)(
    "%s performs no SQL, recovery scan or Gmail request during an idle interval", async (_name, handler) => {
      vi.mocked(workerGovernor.shouldRun).mockResolvedValue(false);
      const response = await handler(request(), context);
      expect(await response.json()).toMatchObject({ ok: true, skipped: "idle" });
      for (const action of [sqlOne, sqlQuery, recoverReplyContent, recoverFalseSentDraft,
        fetchMailboxDelta, processMailboxJob, refreshMailboxThread, sendMailMessage, createMailDraft]) {
        expect(action).not.toHaveBeenCalled();
      }
    });
  it("checks another account when the first mailbox is empty", async () => {
    vi.mocked(sqlOne).mockResolvedValueOnce(box("a")).mockResolvedValueOnce(box("b")).mockResolvedValueOnce(null);
    vi.mocked(fetchMailboxDelta)
      .mockResolvedValueOnce({ uidValidity: "1", lastUid: 1, messages: [], resetRequired: false, hasMore: false })
      .mockResolvedValueOnce({ uidValidity: "1", lastUid: 2, messages: [], resetRequired: false, hasMore: false });
    await mailboxes(request(), context);
    expect(fetchMailboxDelta).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetchMailboxDelta).mock.calls[1][0].email).toBe("b@example.test");
    expect(recordMailboxMessages).toHaveBeenCalledTimes(2);
    expect(workerGovernor.rest).toHaveBeenCalledWith("mailboxes");
    expect(vi.mocked(sqlOne).mock.calls[1][1]).toEqual([false, ["a:INBOX"]]);
  });
  it("isolates rejected logins, finishes healthy folders and rests even on partial failure", async () => {
    vi.mocked(sqlOne).mockResolvedValueOnce(box("a")).mockResolvedValueOnce(box("b"))
      .mockResolvedValueOnce(null).mockResolvedValueOnce({ next_page_at: null });
    vi.mocked(fetchMailboxDelta).mockRejectedValueOnce(Object.assign(new Error("redacted"), { authenticationFailed: true }))
      .mockResolvedValueOnce({ uidValidity: "1", lastUid: 2, messages: [], resetRequired: false, hasMore: false });
    const result = await mailboxes(request(), context);
    expect(await result.json()).toMatchObject({ ok: false, code: "imap_auth_failed", failures: 1, claimed: 2, catchup: false });
    expect(sqlQuery).toHaveBeenCalledWith(expect.stringContaining("with failed as"), ["a", "INBOX", "imap_auth_failed"]);
    expect(sqlQuery).toHaveBeenCalledWith(expect.stringContaining("with synced as"), ["b", "INBOX", "1", 2, true]);
    expect(recordMailboxMessages).toHaveBeenCalledTimes(1);
    expect(workerGovernor.rest).toHaveBeenCalledWith("mailboxes");
    expect(workerGovernor.keepActive).not.toHaveBeenCalled();
  });
  it.each([true, false])("waits for the earliest pending page, including overlapping batches (owned=%s)", async ownPage => {
    const due = Date.now() + 95_000;
    if (ownPage) {
      vi.mocked(sqlOne).mockResolvedValueOnce(box("a"));
      vi.mocked(fetchMailboxDelta).mockResolvedValueOnce({ uidValidity: "1", lastUid: 2, messages: [], resetRequired: false, hasMore: true });
    }
    vi.mocked(sqlOne).mockResolvedValueOnce(null).mockResolvedValueOnce({ next_page_at: new Date(due).toISOString() });
    expect(await (await mailboxes(request(), context)).json()).toMatchObject({ catchup: true });
    expect(workerGovernor.rest).toHaveBeenCalledWith("mailboxes", due);
    expect(workerGovernor.keepActive).not.toHaveBeenCalled();
  });
  it("stops immediately on a Neon quota failure without marking the account or overwriting the backoff", async () => {
    const quota = { code: "53000" };
    vi.mocked(sqlOne).mockResolvedValueOnce(box("a"));
    vi.mocked(fetchMailboxDelta).mockRejectedValueOnce(quota);
    await mailboxes(request(), context);
    expect(workerGovernor.quotaFailure).toHaveBeenCalledWith("mailboxes", quota);
    expect(sqlQuery).not.toHaveBeenCalled();
    expect(workerGovernor.rest).not.toHaveBeenCalled();
    expect(workerGovernor.keepActive).not.toHaveBeenCalled();
  });
  it("does not spin every minute when a claim cannot be read", async () => {
    vi.mocked(sqlOne).mockRejectedValueOnce(new Error("offline"));
    expect(await (await mailboxes(request(), context)).json()).toMatchObject({ ok: false });
    expect(workerGovernor.rest).toHaveBeenCalledWith("mailboxes");
    expect(fetchMailboxDelta).not.toHaveBeenCalled();
  });
  it("continues on the minute schedule while an IMAP history still has pages", async () => {
    vi.mocked(sqlOne).mockResolvedValueOnce(box("a")).mockResolvedValueOnce(null);
    vi.mocked(fetchMailboxDelta).mockResolvedValue({ uidValidity: "1", lastUid: 1, messages: [], resetRequired: false, hasMore: true });
    await mailboxes(request(), context);
    expect(workerGovernor.keepActive).toHaveBeenCalledWith("mailboxes");
    expect(workerGovernor.rest).not.toHaveBeenCalled();
  });
  it("does not put a partially imported conversation history to sleep", async () => {
    vi.mocked(processMailboxJob).mockResolvedValue(false);
    vi.mocked(refreshMailboxThread).mockImplementationOnce(async (_interactive, _allowRoutine, onPending) => { onPending(); return "routine"; }).mockResolvedValue(null);
    await unified(request(), context);
    expect(workerGovernor.keepActive).toHaveBeenCalledWith("unified");
    expect(workerGovernor.rest).not.toHaveBeenCalled();
  });
  it.each([["routine", false], ["priority", true]] as const)(
    "sets the next poll after a full batch of %s threads", async (kind, catchup) => {
      vi.mocked(processMailboxJob).mockResolvedValue(false);
      vi.mocked(refreshMailboxThread).mockResolvedValue(kind);
      const response = await unified(request(), context);
      expect(await response.json()).toMatchObject({ ok: true, refreshed: 15, catchup });
      expect(refreshMailboxThread).toHaveBeenCalledWith(false, true, expect.any(Function));
      expect(workerGovernor[catchup ? "keepActive" : "rest"]).toHaveBeenCalledWith("unified");
      expect(workerGovernor[catchup ? "rest" : "keepActive"]).not.toHaveBeenCalled();
    },
  );
  it("allows an overlapping invocation to process priority work only", async () => {
    vi.mocked(workerGovernor.claimRoutineWindow).mockResolvedValue(false);
    vi.mocked(processMailboxJob).mockResolvedValue(false);
    vi.mocked(refreshMailboxThread).mockResolvedValueOnce("priority").mockResolvedValue(null);
    await unified(request(), context);
    expect(processMailboxJob).toHaveBeenCalled();
    expect(refreshMailboxThread).toHaveBeenCalledWith(false, false, expect.any(Function));
  });
  it("stops claiming routine threads after the first minute of a background batch", async () => {
    const time = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      vi.mocked(processMailboxJob).mockResolvedValue(false);
      vi.mocked(refreshMailboxThread).mockImplementationOnce(async () => {
        time.mockReturnValue(60_000);
        return "routine";
      }).mockResolvedValue(null);
      await unified(request(), context);
      expect(refreshMailboxThread).toHaveBeenNthCalledWith(1, false, true, expect.any(Function));
      expect(refreshMailboxThread).toHaveBeenNthCalledWith(2, false, false, expect.any(Function));
      expect(workerGovernor.rest).toHaveBeenCalledWith("unified");
    } finally { time.mockRestore(); }
  });
  it("keeps the existing interactive limit and prioritises queued operations", async () => {
    vi.mocked(workerGovernor.isInteractive).mockResolvedValue(true);
    vi.mocked(processMailboxJob).mockResolvedValue(true);
    vi.mocked(refreshMailboxThread).mockResolvedValue("routine");
    const response = await unified(request(), context);
    expect(await response.json()).toMatchObject({ ok: true, operations: 3, refreshed: 1, catchup: true });
    expect(refreshMailboxThread).toHaveBeenCalledOnce();
    expect(refreshMailboxThread).toHaveBeenCalledWith(true, true, expect.any(Function));
    expect(workerGovernor.claimRoutineWindow).not.toHaveBeenCalled();
    expect(workerGovernor.keepActive).toHaveBeenCalledWith("unified");
  });
  it("groups checks of existing drafts into one idle invocation", async () => {
    const existing = (id: string) => ({
      id, state: "created", conversation_id: id, lease_token: id,
      sender_email: "sender@example.test", recipient: "recipient@example.test", source_references: [],
    });
    vi.mocked(sqlOne).mockResolvedValueOnce(existing("one")).mockResolvedValueOnce({ id: "one" })
      .mockResolvedValueOnce(existing("two")).mockResolvedValueOnce({ id: "two" })
      .mockResolvedValueOnce(null);
    vi.mocked(createMailDraft).mockResolvedValue({ mailbox: "Drafts", threadingVerified: false });
    expect(await (await drafts(request(), context)).json()).toMatchObject({ ok: true, checked: 2 });
    expect(createMailDraft).toHaveBeenCalledTimes(2);
    expect(createMailDraft).toHaveBeenCalledWith(expect.objectContaining({ checkOnly: true }));
    expect(recoverFalseSentDraft).toHaveBeenCalledOnce();
    expect(workerGovernor.rest).toHaveBeenCalledWith("drafts");
    expect(workerGovernor.keepActive).not.toHaveBeenCalled();
  });

  it("still processes a new draft when another worker owns the routine window", async () => {
    vi.mocked(workerGovernor.claimRoutineWindow).mockResolvedValue(false);
    vi.mocked(sqlOne).mockResolvedValueOnce({
      id: "new", state: "requested", conversation_id: "new", lease_token: "new",
      sender_email: "sender@example.test", recipient: "recipient@example.test", source_references: [],
    }).mockResolvedValueOnce({ id: "new" });
    vi.mocked(createMailDraft).mockResolvedValue({ mailbox: "Drafts", threadingVerified: false });
    expect(await (await drafts(request(), context)).json()).toMatchObject({ ok: true, draftId: "new" });
    expect(sqlOne).toHaveBeenNthCalledWith(1, expect.any(String), [false, false]);
    expect(createMailDraft).toHaveBeenCalledWith(expect.objectContaining({ checkOnly: false }));
    expect(recoverFalseSentDraft).not.toHaveBeenCalled();
    expect(workerGovernor.keepActive).toHaveBeenCalledWith("drafts");
  });

  it("does not let random SMTP pacing stagger an empty idle probe", async () => {
    vi.mocked(workerGovernor.shouldProbe).mockResolvedValue(true);
    vi.mocked(sqlOne).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ ready: false, at: null });
    expect(await (await dispatch(request(), context)).json()).toMatchObject({ ok: true, leased: 0 });
    expect(workerGovernor.rest).toHaveBeenCalledWith("dispatch", undefined);
    expect(randomInt).not.toHaveBeenCalled();
    expect(sqlOne).toHaveBeenCalledTimes(2);
    expect(sendMailMessage).not.toHaveBeenCalled();
  });
  it("retains the random SMTP lottery after discovering due work", async () => {
    vi.mocked(workerGovernor.shouldProbe).mockResolvedValue(true);
    vi.mocked(randomInt).mockReturnValue(4 as never);
    vi.mocked(sqlOne).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ ready: true, at: null });
    expect(await (await dispatch(request(), context)).json()).toMatchObject({ skipped: "random_pacing" });
    expect(workerGovernor.keepActive).toHaveBeenCalledWith("dispatch");
    expect(vi.mocked(sqlOne).mock.calls.some(([query]) => query.includes("app.lease_outbox_jobs"))).toBe(false);
    expect(sendMailMessage).not.toHaveBeenCalled();
  });

});
