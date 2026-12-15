import type { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { readableMailText } from "./mail-content.mts";
import { withMailboxClient, mailFolder } from "./mail-connection.mts";

export interface MailboxCursor {
  mailbox: string;
  uidValidity?: string | null;
  lastUid: number;
}

export interface SyncedMessage {
  uid: number;
  uidValidity: string;
  mailbox: string;
  internetMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: string[];
  to: string[];
  subject: string;
  text: string;
  html: string | null;
  date: string | null;
  autoSubmitted: string | null;
  precedence: string | null;
  isBounce: boolean;
  isPermanentBounce: boolean;
  gmailThreadId?: string | null;
  draftRequestId?: string | null;
  prospectionMessageId?: string | null;
  sent?: boolean;
  isDraft?: boolean;
  gmailMessageId?: string | null;
  unread?: boolean;
  archived?: boolean;
  warmup?: boolean;
  listId?: string | null;
}

export interface MailboxDelta {
  uidValidity: string;
  lastUid: number;
  messages: SyncedMessage[];
  resetRequired: boolean;
  hasMore: boolean;
}

export function hasDraftEvidence(flags?: Set<string>, labels?: Set<string>): boolean {
  return [...(flags ?? []), ...(labels ?? [])].some((value) => /^\\drafts?$/i.test(value));
}

export function isPermanentBounceDiagnostic(isBounce: boolean, subject: string, text: string): boolean {
  if (!isBounce) return false;
  const diagnostic = `${subject}\n${text}`;
  return (
    /(?:^|\n)\s*status\s*:\s*5\.\d{1,3}\.\d{1,3}\b/im.test(diagnostic) ||
    /\b5\d\d[ -]+5\.\d{1,3}\.\d{1,3}\b/i.test(diagnostic)
  );
}

async function mailboxPath(client: ImapFlow, requested: string, provider: "gmail" | "zimbra"): Promise<string> {
  if (requested === "__LIVE_ALL__" || requested === "__UNIFIED_ALL__") {
    if (provider === "zimbra") return "INBOX";
    const mailboxes = await client.list();
    const all = mailboxes.find((mailbox) => mailbox.specialUse === "\\All");
    if (!all) throw new Error("gmail_all_mailbox_not_found");
    return all.path;
  }
  if (requested !== "__SENT__" && requested !== "__LIVE_SENT__") return requested;
  const mailboxes = await client.list();
  const sent = mailFolder(mailboxes, "Sent", provider);
  if (!sent) throw new Error("gmail_sent_mailbox_not_found");
  return sent.path;
}

interface DeltaInput {
  email: string;
  credentialId: string;
  cursor: MailboxCursor;
  maxMessages?: number;
  bootstrapSince?: Date;
  correspondent?: string;
  identifiers?: string[];
  threadId?: string;
}

export async function fetchMailboxDelta(input: DeltaInput): Promise<MailboxDelta> {
  return withMailboxClient(input.email, input.credentialId, async (client, provider) => {
    // A one-off pre-send scan must cover Sent as well as incoming replies.
    // Never combine folder cursors or advance a background cursor here.
    if (provider === "zimbra" && input.correspondent && input.cursor.lastUid === 0 && !input.cursor.uidValidity) {
      const boxes = await client.list();
      const sent = mailFolder(boxes, "Sent", provider);
      if (!sent) throw new Error("imap_sent_missing");
      const archive = mailFolder(boxes, "Archive", provider);
      const inbox = await readFolder(
        client,
        { ...input, cursor: { mailbox: "INBOX", lastUid: 0 } },
        provider,
        "INBOX",
      );
      for (const box of [sent, archive]) {
        if (!box) continue;
        const delta = await readFolder(
          client,
          {
            ...input,
            cursor: {
              mailbox: box === sent ? "__LIVE_SENT__" : box.path,
              lastUid: 0,
            },
          },
          provider,
          box.path,
        );
        inbox.messages.push(...delta.messages);
        inbox.hasMore ||= delta.hasMore;
      }
      return inbox;
    }
    const path = await mailboxPath(client, input.cursor.mailbox, provider);
    return await readFolder(client, input, provider, path);
  });
}

async function readFolder(
  client: ImapFlow,
  input: DeltaInput,
  provider: "gmail" | "zimbra",
  selectedMailbox: string,
): Promise<MailboxDelta> {
  const status = await client.status(selectedMailbox, { uidNext: true, uidValidity: true });
  if (!status || status.uidValidity === undefined) throw new Error("IMAP mailbox status is unavailable");
  const uidValidity = String(status.uidValidity);
  const resetRequired = !!input.cursor.uidValidity && input.cursor.uidValidity !== uidValidity;
  const startUid = resetRequired ? 1 : Math.max(1, input.cursor.lastUid + 1);
  const maxMessages = input.maxMessages ?? 25;
  const mailboxLastUid = Math.max(0, Number(status.uidNext ?? 1) - 1);
  let lastUid = resetRequired ? 0 : input.cursor.lastUid;
  if (mailboxLastUid < startUid) {
    return { uidValidity, lastUid, messages: [], resetRequired, hasMore: false };
  }

  const lock = await client.getMailboxLock(selectedMailbox, { readOnly: true });
  try {
    if (!client.mailbox) throw new Error("IMAP mailbox was not selected");
    // Gmail interprets an open range whose start is already past the last UID
    // as a reversed range. Besides re-reading the last message, that query can
    // take longer than Netlify's scheduled-function request window. UIDNEXT is
    // part of the mailbox STATUS, so an empty delta can be returned
    // immediately and non-empty searches can be bounded to a real UID.
    const found = await client.search(
      {
        draft: false,
        deleted: false,
        ...(provider === "gmail" && input.threadId ? { threadId: input.threadId } : {}),
        ...(input.correspondent
          ? {
              or: [
                { from: input.correspondent },
                { to: input.correspondent },
                ...(input.identifiers ?? []).flatMap((id) =>
                  ["In-Reply-To", "References"].map((key) => ({ header: { [key]: id } })),
                ),
              ],
            }
          : {}),
        uid: `${startUid}:${mailboxLastUid}`,
        ...(input.bootstrapSince && (resetRequired || !input.cursor.lastUid)
          ? { since: input.bootstrapSince }
          : {}),
      },
      { uid: true },
    );
    if (!Array.isArray(found)) throw new Error("imap_search_unconfirmed");
    const eligibleUids = found
      .filter((uid) => uid >= startUid && uid <= mailboxLastUid)
      .sort((left, right) => left - right);
    const candidateUids = eligibleUids.slice(0, maxMessages);
    const messages: SyncedMessage[] = [];
    const fetchedUids = new Set<number>();
    if (!candidateUids.length)
      return { uidValidity, lastUid: mailboxLastUid, messages, resetRequired, hasMore: false };
    for await (const item of client.fetch(
      candidateUids.join(","),
      {
        uid: true,
        flags: true,
        labels: true,
        emailId: true,
        threadId: true,
        internalDate: true,
        source: { start: 0, maxLength: 512_000 },
      },
      { uid: true },
    )) {
      if (item.uid < startUid) continue;
      // A missing source must not silently advance a cursor past an unread mail.
      if (!item.source) throw new Error("imap_message_source_missing");
      fetchedUids.add(item.uid);
      if (hasDraftEvidence(item.flags, item.labels) || item.flags?.has("\\Deleted")) {
        lastUid = Math.max(lastUid, item.uid);
        continue;
      }
      const parsed = await simpleParser(item.source, { skipImageLinks: true });
      const text = await readableMailText(parsed);
      const headers = parsed.headers;
      const references = Array.isArray(parsed.references)
        ? parsed.references
        : parsed.references
          ? [parsed.references]
          : [];
      const isBounce =
        /mailer-daemon|postmaster/i.test(parsed.from?.text ?? "") ||
        /delivery status notification|undeliverable|mail delivery subsystem/i.test(parsed.subject ?? "");
      messages.push({
        uid: item.uid,
        uidValidity,
        mailbox: provider === "zimbra" && selectedMailbox === "INBOX" ? "INBOX" : input.cursor.mailbox,
        internetMessageId: parsed.messageId ?? null,
        inReplyTo: parsed.inReplyTo ?? null,
        references,
        from: parsed.from?.value.map((entry) => entry.address).filter((value): value is string => !!value) ?? [],
        to:
          parsed.to && "value" in parsed.to
            ? parsed.to.value.map((entry) => entry.address).filter((value): value is string => !!value)
            : [],
        subject: parsed.subject ?? "",
        text,
        html: typeof parsed.html === "string" ? parsed.html : null,
        date: parsed.date?.toISOString() ?? (item.internalDate ? new Date(item.internalDate).toISOString() : null),
        gmailThreadId: provider === "gmail" ? (item.threadId ?? null) : null,
        gmailMessageId: provider === "gmail" ? (item.emailId ?? null) : null,
        unread: !(item.flags?.has("\\Seen") ?? true),
        archived: item.labels ? !item.labels.has("\\Inbox") : selectedMailbox !== "INBOX",
        warmup: [...headers.keys()].some((key) =>
          /^(?:x-.*(?:warmup|warm-up|trulyinbox|bobwork)|x-warmup)/i.test(key),
        ),
        listId: headers.get("list-id")?.toString() ?? null,
        draftRequestId:
          headers
            .get("x-prospection95-draft")
            ?.toString()
            .match(/draft-([0-9a-f-]{36})@/i)?.[1] ?? null,
        prospectionMessageId: headers.get("x-prospection95-message-id")?.toString() ?? null,
        sent:
          provider === "zimbra"
            ? ["__SENT__", "__LIVE_SENT__"].includes(input.cursor.mailbox)
            : (item.labels?.has("\\Sent") ?? false),
        autoSubmitted: headers.get("auto-submitted")?.toString() ?? null,
        precedence: headers.get("precedence")?.toString() ?? null,
        isBounce,
        // RFC 3463: la classe 5.x.x est un échec permanent. Les classes 4.x.x
        // restent temporaires et ne doivent pas interrompre les relances.
        isPermanentBounce: isPermanentBounceDiagnostic(isBounce, parsed.subject ?? "", text),
      });
      lastUid = Math.max(lastUid, item.uid);
    }
    // Every selected UID must have been read before committing the batch cursor.
    if (candidateUids.some((uid) => !fetchedUids.has(uid))) {
      throw new Error("imap_batch_incomplete");
    }
    messages.sort((a, b) => a.uid - b.uid);
    const hasMore = eligibleUids.length > candidateUids.length;
    return { uidValidity, lastUid: hasMore ? lastUid : mailboxLastUid, messages, resetRequired, hasMore };
  } finally {
    lock.release();
  }
}

export function classifyOperationalMessage(
  message: SyncedMessage,
): "bounce" | "automatic_reply" | "human_or_unknown" {
  if (message.isBounce) return "bounce";
  if (
    (message.autoSubmitted && !/^no$/i.test(message.autoSubmitted)) ||
    /^(?:bulk|list|junk)$/i.test(message.precedence ?? "") ||
    message.warmup ||
    message.listId
  )
    return "automatic_reply";
  return "human_or_unknown";
}
