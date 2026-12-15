import { useState, type FormEvent } from "react";
import type { MailAccount, TrulyReading } from "../types";
import { api } from "../lib/api";
export function TrulyHistory({
  account,
  rows,
  refresh,
}: {
  account: MailAccount;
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
    const optional = (name: string) => (form.get(name) ? Number(form.get(name)) : null);
    const input = {
      date,
      sent: Number(form.get("sent")),
      spam: Number(form.get("spam")),
      delivered: optional("delivered"),
      bounced: optional("bounced"),
      replace: rows.some((r) => r.day === date && r.source === "manual"),
    };
    if (input.spam > input.sent) {
      setMessage("Le nombre de spams dépasse les envois.");
      return;
    }
    if (input.replace && !window.confirm("Remplacer le relevé manuel de cette journée ?")) return;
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
      <p>
        {sent
          ? `${spam} spams détectés sur ${sent} envois (${((spam * 100) / sent).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} %)`
          : included.length
            ? "0 envoi mesuré"
            : "Aucune donnée journalière"}{" "}
        · {included.length} jours renseignés
      </p>
      <small>Journées UTC terminées. En cas de doublon, le total utilise le relevé API.</small>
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
            <label className="field">
              Livrés (facultatif)
              <input name="delivered" type="number" min={0} />
            </label>
            <label className="field">
              Rebonds (facultatif)
              <input name="bounced" type="number" min={0} />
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
