import { lookup } from "node:dns/promises";
import { ImapFlow } from "imapflow";
import { providers, type MailProvider } from "../../src/lib/mail.ts";
import { readCredential } from "./credentials.mts";
import { HttpError } from "./http.mts";

// Route according to the encrypted secret's immutable kind, never a request host or domain.
export async function mailConnection(id: string) {
  const { kind, secret } = await readCredential(id);
  if (!["gmail_sender", "gmail_primary", "test_inbox", "zimbra"].includes(kind))
    throw new HttpError(409, "wrong_credential_kind", "Cet identifiant ne correspond pas à une boîte mail.");
  const provider: MailProvider = kind === "zimbra" ? "zimbra" : "gmail";
  return {
    provider,
    ...providers[provider],
    password: provider === "gmail" ? secret.replace(/\s+/g, "") : secret,
  };
}

export function mailFolder<T extends { specialUse?: string; path: string }>(
  boxes: T[],
  kind: "Sent" | "Drafts" | "Archive",
  provider: MailProvider,
) {
  return (
    boxes.find((box) => box.specialUse === "\\" + kind) ??
    (provider === "zimbra" ? boxes.find((box) => box.path.toLowerCase() === kind.toLowerCase()) : undefined)
  );
}

// Bound worker claims even when TLS negotiation or an IMAP command stalls.
export async function withMailboxClient<T>(
  email: string,
  credentialId: string,
  run: (client: ImapFlow, provider: MailProvider) => Promise<T>,
): Promise<T> {
  const { provider, imap, password } = await mailConnection(credentialId);
  const address = await lookup(imap, { family: 4 });
  const client = new ImapFlow({
    host: address.address,
    servername: imap,
    port: 993,
    secure: true,
    auth: { user: email, pass: password },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 20_000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
  const operationDeadline = setTimeout(() => client.close(), 45_000);
  try {
    await client.connect();
    return await run(client, provider);
  } finally {
    clearTimeout(operationDeadline);
    client.close();
  }
}
