import { useState, useRef, type FormEvent } from "react";
import { metricLabels, periods, kernelStates, type KernelReport } from "../lib/truly-kernel";
import { api } from "../lib/api";
import type { GmailAccount } from "../types";

export function KernelReports({
  account,
  reports,
  refresh,
}: {
  account: GmailAccount;
  reports: KernelReport[];
  refresh: () => void;
}) {
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const pending = useRef<{ scope: string; id: string } | null>(null);
  const linked = account.deliveryMode === "trulyinbox" && account.kernelProfile;
  if (!linked && !reports.length) return null;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const period = String(values.get("period"));
    const metrics = Object.fromEntries(
      Object.keys(metricLabels).flatMap((name) => (values.get(name) ? [[name, Number(values.get(name))]] : [])),
    );
    if (!Object.keys(metrics).length) {
      setMessage("Indique au moins une mesure affichée.");
      return;
    }
    const scope = JSON.stringify([account.id, period, metrics]);
    if (pending.current?.scope !== scope) pending.current = { scope, id: crypto.randomUUID() };
    setSaving(true);
    try {
      await api.saveKernelReport(account.id, { period, metrics, id: pending.current.id });
      pending.current = null;
      form.reset();
      setMessage("Relevé enregistré.");
      refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Enregistrement impossible.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="kernel-history">
      <h4>Tableau de bord TrulyInbox · Kernel</h4>
      <small>
        Ces relevés peuvent couvrir des périodes qui se chevauchent. Ils restent séparés des totaux journaliers.
      </small>
      {linked ? (
        <details className="placement-automation">
          <summary>Saisir les statistiques visibles</summary>
          <form onSubmit={submit}>
            <p>Recopie les données d’une même période pour {account.email}. Laisse les autres champs vides.</p>
            <div className="kernel-metrics">
              <label className="field">
                <span>Période affichée</span>
                <select name="period" defaultValue="unknown">
                  {Object.entries(periods).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {Object.entries(metricLabels).map(([id, label]) => {
                const rate = id.endsWith("_pct") || id === "health";
                return (
                  <label className="field" key={id}>
                    <span>{label}</span>
                    <input name={id} type="number" step={rate ? "any" : 1} min={0} max={rate ? 100 : 1000000} />
                  </label>
                );
              })}
            </div>
            <button className="win-button" disabled={saving}>
              Enregistrer les statistiques
            </button>
            {message ? <p role="status">{message}</p> : null}
          </form>
        </details>
      ) : null}
      {reports.length ? (
        <div className="placement-table-scroll">
          <table className="placement-table">
            <thead>
              <tr>
                <th>Observation</th>
                <th>Source</th>
                <th>Période</th>
                <th>Mesures affichées</th>
              </tr>
            </thead>
            <tbody>
              {reports.map((r) => (
                <tr key={r.id}>
                  <td>
                    {new Date(r.at).toLocaleString("fr-FR", {
                      timeZone: "Europe/Paris",
                      dateStyle: "short",
                      timeStyle: "short",
                    })}
                  </td>
                  <td>{r.source === "manual" ? "Manuel" : "Kernel"}</td>
                  <td>{r.period ? periods[r.period] : "—"}</td>
                  <td>
                    {r.state === "observed"
                      ? Object.entries(r.metrics)
                          .map(
                            ([k, v]) =>
                              metricLabels[k as keyof typeof metricLabels] + " " + v.toLocaleString("fr-FR"),
                          )
                          .join(" · ")
                      : r.state === "pending" && Date.parse(r.at) < Date.now() - 7200000
                        ? "Relevé interrompu"
                        : kernelStates[r.state]}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>Aucun relevé du tableau de bord sur cette période.</p>
      )}
    </section>
  );
}
