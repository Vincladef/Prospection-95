import { beforeEach, expect, it, vi } from "vitest";
import handler from "../../functions/api.mts";

const mocks = vi.hoisted(() => ({ one: vi.fn(), store: vi.fn(), retire: vi.fn(), audit: vi.fn() }));
vi.mock("../db.mts", () => ({ sqlOne: mocks.one, sqlQuery: vi.fn() }));
vi.mock("../auth.mts", () => ({ requireAdmin: async () => ({ email: "owner@example.invalid" }) }));
vi.mock("../audit.mts", () => ({ auditEvent: mocks.audit }));
vi.mock("../credentials.mts", () => ({ storeCredential: mocks.store, retireCredential: mocks.retire }));
vi.mock("../worker-idle.mts", () => ({ workerGovernor: { noteActivity: vi.fn() } }));

const id = "11111111-1111-4111-8111-111111111111";
const base = {
  email: "sender@example.invalid",
  displayName: "Sender",
  provider: "zimbra",
  role: "sender",
  dailyLimit: 10,
  warmupDailyLimit: null,
  sendDays: [1, 3],
  sendStart: "09:00",
  sendEnd: "18:00",
  timezone: "Europe/Paris",
  randomizeSendTimes: true,
  progressiveRampEnabled: true,
  deliveryMode: "trulyinbox",
  trulyStatus: "connected",
};
const stored = { email: base.email, mail_provider: "zimbra", role: "sender", version: 3, credential_id: "old" };
function call(path: string, value: object, method = "POST") {
  return handler(
    new Request("https://example.invalid/api/" + path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(value),
    }),
    {} as never,
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.retire.mockResolvedValue(undefined);
  mocks.store.mockResolvedValue({ id: "credential" });
});

it("stores only the mailbox password with a provider-bound kind and omits it from logs and responses", async () => {
  mocks.one.mockResolvedValue({ id });
  const appPassword = "demo value with spaces";
  const response = await call("mail-accounts", { ...base, appPassword });
  expect(response.status).toBe(201);
  expect(mocks.store).toHaveBeenCalledWith({ kind: "zimbra", label: base.email, secret: appPassword });
  expect(JSON.stringify(mocks.audit.mock.calls) + (await response.text())).not.toContain(appPassword);
  expect(mocks.one.mock.calls[0][1]).toContain("connected");
});
it.each([
  { role: "primary" },
  { trulyStatus: "disconnected", kernelDaily: true },
  { deliveryMode: "off", trulyStatus: "unknown", kernelDaily: true },
  { kernelDaily: true, kernelProfile: "other-profile" },
  { role: "test_inbox" },
  { role: "test_inbox", deliveryMode: "off", trulyStatus: "unknown" },
  { stopped: "bobwork" },
  { deliveryMode: "off", trulyStatus: "active" },
  { deliveryMode: "bobwork" },
  { deliveryMode: "email_spam_tester" },
  { truly: { key: "test" } },
  { provider: "custom" },
  { sendEnd: "08:00" },
])("rejects invalid setup before writing credentials %o", async (change) => {
  expect((await call("mail-accounts", { ...base, appPassword: "demo value", ...change })).status).toBe(422);
  expect(mocks.store).not.toHaveBeenCalled();
});
it("never reuses a saved secret across providers or identities", async () => {
  mocks.one.mockResolvedValue(stored);
  for (const change of [{ provider: "gmail" }, { email: "other@example.invalid" }, { version: 2 }]) {
    expect((await call("mail-accounts/" + id, { ...base, version: 3, ...change }, "PATCH")).status).toBe(409);
  }
  expect(mocks.store).not.toHaveBeenCalled();
});
it("enables local tracking without a legacy acknowledgement or credential rotation", async () => {
  mocks.one.mockResolvedValueOnce(stored).mockResolvedValueOnce({ id });
  expect((await call("mail-accounts/" + id, { ...base, version: 3 }, "PATCH")).status).toBe(200);
  expect(mocks.one.mock.calls[1][1].slice(13)).toEqual(["trulyinbox", "connected", null, id, 3]);
  expect(mocks.store).not.toHaveBeenCalled();
});
it("derives the profile from the mailbox only on opt-in and clears it on revocation", async () => {
  mocks.one.mockResolvedValueOnce({ id });
  expect((await call("mail-accounts", { ...base, email: "Ops.Test+1@example.invalid", kernelDaily: true, appPassword: "demo password" })).status).toBe(201);
  expect(mocks.one.mock.calls[0][1][15]).toBe("ops.test_2b_1_at_example.invalid");
  mocks.one.mockResolvedValueOnce({ ...stored, kernel_enabled: true }).mockResolvedValueOnce({ id });
  expect((await call("mail-accounts/" + id, { ...base, version: 3, kernelDaily: false }, "PATCH")).status).toBe(200);
  expect(mocks.one.mock.calls[2][1][15]).toBeNull();
});
it("rejects obsolete receiver destinations", async () => {
  const request = { providerId: id, senderAccountId: id, testInboxId: id, idempotencyKey: "test-once" };
  expect((await call("diagnostics", request)).status).toBe(422);
  expect(mocks.one).not.toHaveBeenCalled();
});
it("passes an explicit diagnostic destination within the SQL contract", async () => {
  const request = { providerId: id, senderAccountId: id, destinationAddress: base.email, idempotencyKey: "test-once" };
  for (const change of [{ priority: 1001 }, { idempotencyKey: "x".repeat(201) }]) {
    expect((await call("diagnostics", { ...request, ...change })).status).toBe(422);
  }
  expect(mocks.one).not.toHaveBeenCalled();
  mocks.one.mockResolvedValueOnce({ id });
  expect((await call("diagnostics", request)).status).toBe(201);
  expect(mocks.one.mock.calls[0][1]).toEqual([id, id, base.email, 100, "test-once"]);
});
it("retires only the uncommitted secret if the configuration changes mid-edit", async () => {
  mocks.one.mockResolvedValueOnce(stored).mockResolvedValueOnce(null);
  expect(
    (await call("mail-accounts/" + id, { ...base, version: 3, appPassword: "new value" }, "PATCH")).status,
  ).toBe(409);
  expect(mocks.retire.mock.calls).toEqual([["credential"]]);
});
it.each(["placement", "bobwork/sync", "gmail-accounts/" + id + "/pause-warmup"])("retires %s", async (path) => {
  expect((await call(path, {})).status).toBe(404);
  expect(mocks.one).not.toHaveBeenCalled();
});
it.each([{ health: 101 }, { spam: 5, sent: 3 }, { bounced: 1.5 }, { other: 0 }, {}])(
  "validates snapshot metrics %o",
  async (metrics) => {
    expect((await call("trulyinbox/" + id + "/report", { metrics, id, period: "7d" })).status).toBe(422);
    expect(mocks.one).not.toHaveBeenCalled();
  },
);
it("accepts a measured zero and no profile, deduplicating only a matching retry", async () => {
  mocks.one.mockResolvedValueOnce(null).mockResolvedValueOnce({ id });
  const response = await call("trulyinbox/" + id + "/report", { metrics: { health: 0 }, period: "7d", id });
  expect(response.status).toBe(200);
  expect(mocks.one.mock.calls[1][1]).toEqual([id, id, "7d", '{"health":0}']);
});
it("excludes open days and inconsistent daily volumes", async () => {
  for (const payload of [
    { date: "2999-01-01" },
    { date: "2025-01-01", spam: 11 },
    { date: "2025-01-01", delivered: 11 },
  ]) {
    expect((await call("trulyinbox/" + id, { sent: 10, spam: 0, ...payload })).status).toBe(422);
  }
  expect(mocks.one).not.toHaveBeenCalled();
});
