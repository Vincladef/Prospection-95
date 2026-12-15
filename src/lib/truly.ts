export const metricLabels = {
  sent: "Envois",
  spam: "Spams détectés",
  delivered: "Livrés",
  bounced: "Rebonds",
  spam_pct: "Spam (%)",
  inbox_pct: "Boîte de réception (%)",
  health: "Santé sur 100",
  deliverability_pct: "Délivrabilité (%)",
};
export const periods = { "7d": "7 jours", "30d": "30 jours", all: "Depuis le début", unknown: "Non précisée" };
export const reportStates = {
  pending: "Relevé réservé",
  observed: "Relevé enregistré",
  expired: "Session expirée",
  wrong_account: "Adresse à vérifier",
  restricted: "Accès restreint",
  plugin_missing: "Connecteur indisponible",
  unavailable: "Service indisponible",
  no_data: "Aucune mesure visible",
};
export type ReportState = keyof typeof reportStates;
export interface TrulyReport {
  id: string;
  account_id: string;
  at: string;
  source: "manual" | "kernel";
  state: ReportState;
  period: keyof typeof periods | null;
  metrics: Partial<Record<keyof typeof metricLabels, number>>;
}
