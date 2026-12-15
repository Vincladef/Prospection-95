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
