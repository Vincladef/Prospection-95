import { beforeEach, expect, it, vi } from "vitest";
import { createMailDraft, sendMailDiagnostic, verifyMail } from "../mail.mts";
import { fetchMailboxDelta } from "../imap.mts";
import { mailConnection } from "../mail-connection.mts";
import { mailThreadState } from "../mailbox-imap.mts";

const m = vi.hoisted(() => ({
  read: vi.fn(),
  imap: vi.fn(),
  smtp: vi.fn(),
  search: vi.fn(),
  list: vi.fn(),
  status: vi.fn(),
  fetch: vi.fn(),
  append: vi.fn(),
  move: vi.fn(),
  lock: vi.fn(),
  fetchOne: vi.fn(),
  send: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({ lookup: async () => ({ address: "127.0.0.1" }) }));
vi.mock("../credentials.mts", () => ({ readCredential: m.read }));
vi.mock("../auth.mts", () => ({ isProductionOutboundEnabled: () => true }));
vi.mock("nodemailer", () => ({
  default: {
    createTransport: (config: unknown) => {
      m.smtp(config);
      return { verify: async () => true, close: vi.fn(), sendMail: m.send };
    },
  },
}));
vi.mock("imapflow", () => ({
  ImapFlow: class {
    constructor(config: unknown) {
      m.imap(config);
    }
    usable = true;
    mailbox = {};
    search = m.search;
    list = m.list;
    status = m.status;
    fetch = m.fetch;
    append = m.append;
    messageMove = m.move;
    getMailboxLock = m.lock;
    fetchOne = m.fetchOne;
    async connect() {}
    async logout() {}
    close() {}
  },
}));
const email = "mail@example.invalid";
const account = { email, credentialId: "id" };
const auth = { user: email, pass: "  demo with spaces " };
beforeEach(() => {
  vi.resetAllMocks();
  m.read.mockResolvedValue({ kind: "zimbra", secret: auth.pass });
  m.list.mockResolvedValue([{ path: "INBOX" }, { path: "Sent" }, { path: "Drafts" }, { path: "Archive" }]);
  m.status.mockResolvedValue({ uidNext: 3, uidValidity: 2 });
  m.lock.mockResolvedValue({ release: vi.fn() });
  m.search.mockResolvedValue([]);
});

it("uses the same exact password on both SSL endpoints and never guesses the provider from the domain", async () => {
  expect(await verifyMail(account)).toMatchObject({ imap: true, smtp: true });
  expect(m.imap).toHaveBeenCalledWith(
    expect.objectContaining({ auth, host: "imap.mail.ovh.net", port: 993, secure: true }),
  );
  expect(m.smtp).toHaveBeenCalledWith(
    expect.objectContaining({ auth, host: "smtp.mail.ovh.net", port: 465, secure: true }),
  );
  m.send.mockResolvedValue({ accepted: ["recipient@example.invalid"] });
  await sendMailDiagnostic({ ...account, recipient: "recipient@example.invalid" });
  expect(m.smtp).toHaveBeenLastCalledWith(expect.objectContaining({ auth, host: "smtp.mail.ovh.net" }));
  m.read.mockResolvedValueOnce({ kind: "gmail_sender", secret: auth.pass });
  expect(await mailConnection("gmail")).toMatchObject({ smtp: "smtp.gmail.com", password: "demowithspaces" });
  m.read.mockResolvedValueOnce({ kind: "trulyinbox", secret: "other" });
  await expect(mailConnection("invalid")).rejects.toMatchObject({ code: "wrong_credential_kind" });
});
it("checks separate Sent and Archive folders before sending and distinguishes drafts and warm-up", async () => {
  const mime = Buffer.from(
    "From: mail@example.invalid\r\nTo: client@example.invalid\r\nX-TrulyInbox-Warmup: yes\r\nMessage-ID: <a@example.invalid>\r\n\r\nTest",
  );
  m.search.mockResolvedValueOnce([]).mockResolvedValueOnce([1, 2]);
  m.fetch.mockImplementationOnce(async function* () {
    yield { uid: 1, source: mime, flags: new Set(["\\Draft"]) };
    yield { uid: 2, source: mime, flags: new Set() };
  });
  const result = await fetchMailboxDelta({
    ...account,
    correspondent: "client@example.invalid",
    cursor: { mailbox: "__LIVE_ALL__", lastUid: 0 },
  });
  expect(m.status.mock.calls.map((c) => c[0])).toEqual(["INBOX", "Sent", "Archive"]);
  expect(result.messages).toHaveLength(1);
  expect(result.messages[0]).toMatchObject({ sent: true, mailbox: "__LIVE_SENT__", warmup: true });
  expect(m.imap).toHaveBeenCalledWith(expect.objectContaining({ auth, servername: "imap.mail.ovh.net" }));
  m.list.mockResolvedValueOnce([{ path: "INBOX" }]);
  await expect(
    fetchMailboxDelta({
      ...account,
      correspondent: "client@example.invalid",
      cursor: { mailbox: "__LIVE_ALL__", lastUid: 0 },
    }),
  ).rejects.toThrow("imap_sent_missing");
});
it("reads back the Zimbra draft flag without Gmail labels or an invented Gmail thread", async () => {
  m.send.mockResolvedValue({ message: Buffer.from("MIME") });
  m.append.mockResolvedValue({ uid: 3 });
  m.fetchOne.mockResolvedValue({ flags: new Set(["\\Draft"]) });
  const result = await createMailDraft({
    ...account,
    fromEmail: email,
    recipient: "client@example.invalid",
    text: "Message",
    subject: "Objet",
    messageId: "<test@example.invalid>",
  });
  expect(result).toMatchObject({ mailbox: "Drafts", uid: 3, threadingVerified: false, gmailThreadId: null });
  expect(m.append).toHaveBeenCalledTimes(1);
});
it("archives exact message IDs only without Gmail labels", async () => {
  m.search.mockResolvedValueOnce([1, 2]);
  m.fetch.mockImplementationOnce(async function* () {
    yield { uid: 1, flags: new Set(), envelope: { messageId: "<one@example.invalid>" } };
    yield { uid: 2, flags: new Set(), envelope: { messageId: "<other@example.invalid>" } };
  });
  m.move.mockResolvedValue(true);
  await mailThreadState({
    ...account,
    identifiers: ["<one@example.invalid>"],
    threadId: null,
    action: "archive",
    value: true,
  });
  expect(m.move).toHaveBeenCalledWith([1], "Archive", { uid: true });
});
