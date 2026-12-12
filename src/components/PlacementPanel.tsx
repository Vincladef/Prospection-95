import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { GmailAccount, PlacementDashboard } from "../types";

const time = (value: string) => new Date(value).toLocaleString("fr-FR", {
  timeZone: "Europe/Paris", dateStyle: "short", timeStyle: "short",
});
const percent = (value: number | null) => value === null
  ? "—" : new Intl.NumberFormat("fr-FR", { style: "percent", maximumFractionDigits: 1 }).format(value);
const states: Record<string, string> = {
  queued: "Planifié", allocating: "Réservation", sending: "Envoi du diagnostic", observing: "Résultats en attente",
  complete: "Terminé", failed: "Échec", creation_unknown: "Réservation incertaine",
};

export function PlacementPanel({ accounts }: { accounts: GmailAccount[] }) {
  const senders = accounts.filter(account => account.role !== "test_inbox");
  const eligible = senders.filter(account => account.hasCredential && account.status === "active" && !account.pausedAt);
  const [accountId, setAccountId] = useState("");
  const [serviceCode, setServiceCode] = useState("");
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [data, setData] = useState<PlacementDashboard | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [automaticConsent, setAutomaticConsent] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const pendingRequest = useRef<{ scope: string; key: string } | null>(null);
  const service = data?.services.find(item => item.code === serviceCode) ?? data?.services[0];
  const sender = senders.find(account => account.id === accountId) ?? eligible[0] ?? senders[0];
  const canSend = eligible.some(account => account.id === sender?.id);
  const summary = data?.summary.filter(row => row.account_id === sender?.id && row.service === service?.code) ?? [];
  const tests = data?.tests.filter(row => row.account_id === sender?.id && row.service === service?.code) ?? [];

  useEffect(() => {
    let current = true;
    setLoading(true);
    void api.placement(days).then(result => {
      if (current) setData(result);
    }).catch(error => {
      if (current) setMessage(error instanceof Error ? error.message : "Lecture des tests impossible.");
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [days, revision]);

  async function queue() {
    if (!sender || !service) return;
    const scope = `${sender.id}:${service.code}`;
    if (pendingRequest.current?.scope !== scope) pendingRequest.current = { scope, key: crypto.randomUUID() };
    setBusy(true);
    setMessage(null);
    try {
      await api.requestPlacement({ accountId: sender.id, service: service.code,
        requestKey: pendingRequest.current.key, publicResultsAccepted: consent });
      pendingRequest.current = null;
      setConsent(false);
      setMessage("Test planifié au prochain passage de contrôle.");
      setRevision(value => value + 1);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Demande non enregistrée.");
    } finally { setBusy(false); }
  }

  async function setAutomation() {
    if (!service) return;
    setBusy(true);
    setMessage(null);
    try {
      await api.setPlacementAutomation(service.code, !service.automatic_enabled, automaticConsent);
      setAutomaticConsent(false);
      setRevision(value => value + 1);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Préférence non enregistrée.");
    } finally { setBusy(false); }
  }

  return <section className="placement-panel" aria-labelledby="placement-title">
    <h3 id="placement-title">Placement sur boîtes témoins</h3>
    <div className="placement-toolbar">
      <label className="field"><span>Compte Gmail</span><select value={sender?.id ?? ""} onChange={event => {
        setAccountId(event.target.value); setConsent(false); setMessage(null);
      }}>
        {!senders.length ? <option value="">Aucun compte</option> : null}
        {senders.map(account => <option key={account.id} value={account.id}>{account.email}</option>)}
      </select></label>
      <label className="field"><span>Service</span><select value={service?.code ?? ""} onChange={event => {
        setServiceCode(event.target.value); setConsent(false); setAutomaticConsent(false); setMessage(null);
      }}>
        {!data ? <option value="">Chargement…</option> : null}
        {data?.services.map(item => <option key={item.code} value={item.code}>{item.name}</option>)}
      </select></label>
      <label className="field"><span>Période</span><select value={days} onChange={event => setDays(Number(event.target.value) as 7 | 30 | 90)}>
        <option value={7}>7 jours</option><option value={30}>30 jours</option><option value={90}>90 jours</option>
      </select></label>
      <button className="win-button" type="button" disabled={loading} onClick={() => setRevision(value => value + 1)}>Actualiser</button>
    </div>
    {message ? <p className="win-alert info" role="status">{message}</p> : null}
    {service ? <>
      {service.create_blocked_until && Date.parse(service.create_blocked_until) > Date.now()
        ? <p>Réservation suspendue jusqu’au {time(service.create_blocked_until)}.</p> : null}
      {service.last_available_count !== null && service.last_available_at
        ? <p>{service.last_available_count} boîtes témoins lors de la dernière réservation, le {time(service.last_available_at)}.</p> : null}
      {service.publishes_results ? <label className="check-field">
        <input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />
        Autoriser GMass à publier le sujet, le nom d’expéditeur et le classement de ce message technique.
      </label> : null}
      <button className="win-button primary" type="button" disabled={busy || loading || !data?.enabled || !canSend || service.publishes_results && !consent}
        onClick={() => void queue()}>Planifier un test</button>
      <details className="placement-automation">
        <summary>Planification par l’agent · {service.automatic_enabled ? "autorisée" : "désactivée"}</summary>
        {service.publishes_results && !service.automatic_enabled ? <label className="check-field">
          <input type="checkbox" checked={automaticConsent} onChange={event => setAutomaticConsent(event.target.checked)} />
          Autoriser cette publication pour les prochains tests techniques de l’agent.
        </label> : null}
        <button className="win-button" type="button"
          disabled={busy || loading || !service.automatic_enabled && service.publishes_results && !automaticConsent}
          onClick={() => void setAutomation()}>{service.automatic_enabled ? "Désactiver la planification" : "Autoriser la planification"}</button>
      </details>
    </> : null}
    {summary.length ? <>
      <div className="placement-table-scroll">
        <table className="placement-table">
          <thead><tr><th>Messagerie</th><th>Tests mesurés</th><th>Boîte reçue</th><th>Spam</th><th>Autre dossier</th>
            <th>Non reçu</th><th>En attente</th><th>Inconnu</th><th>Non envoyé</th><th>Taux spam</th><th>Intervalle à 95 %</th></tr></thead>
          <tbody>{summary.map(row => <tr key={row.mailbox_provider ?? "all"}>
            <th scope="row">{row.mailbox_provider ?? "Toutes"}</th><td>{row.measured_checks}/{row.checks}</td>
            <td>{row.inbox}</td><td>{row.spam}</td><td>{row.other}</td><td>{row.not_received}</td><td>{row.pending}</td>
            <td>{row.unknown}</td><td>{row.not_sent}</td><td>{percent(row.spam_rate)}</td>
            <td>{row.lower_bound === null ? "—" : `${percent(row.lower_bound)} à ${percent(row.upper_bound)}`}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>Le taux est la moyenne des taux par test parmi les copies reçues et classées. L’intervalle indicatif suppose des tests indépendants. Les boîtes témoins couvrent un échantillon de messageries.</p>
    </> : !loading && data ? <p>Aucun placement mesuré sur cette période.</p> : null}
    {tests.length ? <details>
      <summary>Historique des tests</summary>
      <ul>{tests.map(test => <li key={test.id}>
        <time dateTime={test.requested_at}>{time(test.requested_at)}</time> · {states[test.status] ?? test.status}
        {test.error_code ? ` · ${test.error_code}` : ""}
      </li>)}</ul>
    </details> : null}
  </section>;
}
