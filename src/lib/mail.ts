export const providers = {
  gmail: { name: "Gmail", smtp: "smtp.gmail.com", imap: "imap.gmail.com" },
  zimbra: { name: "Zimbra OVHcloud", smtp: "smtp.mail.ovh.net", imap: "imap.mail.ovh.net" },
} as const;
export type MailProvider = keyof typeof providers;

export const trulyStatuses = {
  unknown: "À vérifier",
  disconnected: "Non connectée",
  connected: "Connectée · préchauffage à vérifier",
  active: "Préchauffage actif",
  paused: "Préchauffage en pause",
} as const;
export type TrulyStatus = keyof typeof trulyStatuses;

// Escape underscores too so two addresses never share a profile (e.g. '+' and '_2b_').
export function kernelProfileName(email: string) {
  return email.trim().toLowerCase().replace(/[^a-z0-9.-]/g, char =>
    char === "@" ? "_at_" : "_" + char.charCodeAt(0).toString(16) + "_",
  );
}

export function canCollect(status: TrulyStatus | "off") {
  return status === "connected" || status === "active" || status === "paused";
}
