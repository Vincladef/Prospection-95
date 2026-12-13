export const modeLabels = {
  email_spam_tester: "Email Spam Tester",
  bobwork: "BobWork",
  trulyinbox: "TrulyInbox",
  off: "Désactivé",
} as const;
export type DeliveryMode = keyof typeof modeLabels;
export type Warmup = "bobwork" | "trulyinbox";

export function stopToCheck(previous: DeliveryMode, pending: Warmup | null, next: DeliveryMode) {
  const service = previous === "bobwork" || previous === "trulyinbox" ? previous : pending;
  return service === next ? null : service;
}
