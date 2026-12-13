import { useState, type FormEvent } from "react";
import type { GmailAccount, TrulyReading } from "../types";
import { api } from "../lib/api";
import { kernelLabel } from "./KernelSetup";
import { statusLabels } from "./DeliverySetup";

export function TrulyHistory({
  account,
  rows,
  refresh,
}: {
  account: GmailAccount;
  rows: TrulyReading[];
  refresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const active = account.deliveryMode === "trulyinbox";
  const automatic = new Set(rows.filter((r) => r.source === "api").map((r) => r.day));
  const included = rows.filter((r) => r.source === "api" || !automatic.has(r.day));
  const sent = included.reduce((sum, r) => sum + r.sent, 0);
  const spam = included.reduce((sum, r) => sum + r.spam, 0);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const date = String(form.get("date"));
    const input = { date, sent: Number(form.get("sent")), spam: Number(form.get("spam")) };
    if (input.spam > input.sent) {
      setMessage("Le nombre de spams dépasse les envois.");
      return;
    }
    if (
      rows.some((r) => r.day === date && r.source === "manual") &&
      !window.confirm("Remplacer le relevé manuel de cette journée ?")
    )
      return;
    setBusy(true);
    try {
      await api.saveTrulyReading(account.id, input);
      setMessage("Relevé manuel enregistré.");
      refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Impossible d’enregistrer le relevé.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h4>Préchauffage TrulyInbox · Journées UTC</h4>
      {active ? (
        <p>
          {account.trulyLinked
            ? `API · ${statusLabels[account.trulyStatus ?? "unknown"] ?? "État inconnu"}`
            : kernelLabel(account)}
          {account.trulyAt
            ? ` · Dernière synchronisation le ${new Date(account.trulyAt).toLocaleString("fr-FR")}`
            : ""}
        </p>
      ) : null}
      {active && account.trulyError ? (
        <p role="alert">
          {account.trulyError === "truly_quota"
            ? "Quota atteint. Reprise différée."
            : account.trulyError === "truly_plan"
              ? "API indisponible sur cette offre. Le suivi manuel reste disponible."
              : "Synchronisation impossible. Vérifie la clé et l’adresse dans Comptes Gmail."}
        </p>
      ) : null}
      <p>
        {sent
          ? `${spam} spams détectés sur ${sent} envois (${((spam * 100) / sent).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} %)`
          : "Aucun envoi mesuré"}{" "}
        · {included.length} jours renseignés
      </p>
      <small>
        Journées UTC terminées. En cas de doublon, le total utilise le relevé API. Les volumes de préchauffage
        couvrent un autre échantillon que les boîtes témoins.
      </small>
      {active ? (
        <details className="placement-automation">
          <summary>Ajouter un relevé manuel</summary>
          <form className="placement-toolbar" onSubmit={submit}>
            <label className="field">
              <span>Jour UTC</span>
              <input name="date" type="date" defaultValue={yesterday} max={yesterday} required />
            </label>
            <label className="field">
              <span>Envois TrulyInbox</span>
              <input name="sent" type="number" min={0} max={1000000} required />
            </label>
            <label className="field">
              <span>Spams détectés</span>
              <input name="spam" type="number" min={0} max={1000000} required />
            </label>
            <button className="win-button" disabled={busy}>
              Enregistrer le relevé
            </button>
          </form>
          {message ? <p role="status">{message}</p> : null}
        </details>
      ) : null}
      {rows.length ? (
        <div className="placement-table-scroll">
          <table className="placement-table">
            <thead>
              <tr>
                <th>Jour UTC</th>
                <th>Source</th>
                <th>Envois</th>
                <th>Spam</th>
                <th>Livrés</th>
                <th>Rebonds</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.day + row.source}>
                  <td>{row.day.split("-").reverse().join("/")}</td>
                  <td>
                    {row.source === "api" ? "API" : automatic.has(row.day) ? "Manuel · hors total" : "Manuel"}
                  </td>
                  <td>{row.sent}</td>
                  <td>{row.spam}</td>
                  <td>{row.delivered ?? "—"}</td>
                  <td>{row.bounced ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
