import { useEffect, useRef, useState } from "react";
import { modeLabels } from "../lib/delivery-mode";
import { BobworkHistoryChart } from "./BobworkHistoryChart";
import { DeliveryComparison } from "./DeliveryComparison";
import { KernelReports } from "./KernelReports";
import { TrulyHistory } from "./TrulyHistory";
import { api } from "../lib/api";
import type { GmailAccount, PlacementCadence, PlacementDashboard } from "../types";

const time = (value: string) => new Date(value).toLocaleString("fr-FR", {
  timeZone: "Europe/Paris", dateStyle: "short", timeStyle: "short",
});
const percent = (value: number | null) => value === null
  ? "—" : new Intl.NumberFormat("fr-FR", { style: "percent", maximumFractionDigits: 1 }).format(value);
const states: Record<string, string> = {
  queued: "Planifié", allocating: "Réservation", sending: "Envoi du diagnostic", observing: "Résultats en attente",
  complete: "Terminé", failed: "Échec", creation_unknown: "Réservation incertaine",
};
const cadenceStates: Record<string, string> = {
  service_disabled: "Planification du service désactivée",
  account_disabled: "Tests récurrents suspendus pour ce compte",
  account_unavailable: "Compte indisponible pour les tests récurrents",
  sending_disabled: "Envois suspendus",
  provider_delayed: "Réservations différées par le fournisseur",
};

function CadenceControl({ cadence, disabled, save }: {
  cadence: PlacementCadence;
  disabled: boolean;
  save: (target: number | null) => Promise<void>;
}) {
  const [target, setTarget] = useState(cadence.owner_target);
  const state = cadenceStates[cadence.state] ?? states[cadence.state];
  const due = cadence.due_on ? new Date(cadence.due_on + "T12:00:00Z").toLocaleDateString("fr-FR", {
    timeZone: "Europe/Paris", weekday: "long", day: "numeric", month: "long",
  }) : null;
  return <div className="placement-automation">
    <div className="placement-toolbar">
      <label className="field"><span>Tests par semaine pour ce compte</span>
        <select value={target ?? ""} disabled={disabled}
          onChange={event => setTarget(event.target.value === "" ? null : Number(event.target.value))}>
          <option value="">Automatique · 3 par défaut</option>
          <option value={0}>Suspendus</option>
          {[1, 2, 3, 4, 5, 6, 7].map(count => <option key={count} value={count}>{count}</option>)}
        </select>
      </label>
      <button className="win-button" type="button" disabled={disabled || target === cadence.owner_target}
        onClick={() => void save(target)}>Enregistrer la fréquence</button>
    </div>
    {state ? <p>{state}{cadence.state === "queued" && cadence.next_action_at ? ` · ${time(cadence.next_action_at)}` : ""}</p>
      : <p>{due ? `Prochaine échéance · ${due}` : "Échéance calculée au prochain passage."}</p>}
    {cadence.adjusted_until && cadence.adjustment_reason
      ? <p>{cadence.target_per_week} tests par semaine jusqu’au {time(cadence.adjusted_until)} · {cadence.adjustment_reason}</p> : null}
  </div>;
}

export function PlacementPanel({ accounts, initialAccount }: { accounts: GmailAccount[]; initialAccount?:string }) {
  const senders = accounts.filter(account => account.role !== "test_inbox");
  const eligible = senders.filter(account => account.hasCredential && account.status === "active" && !account.pausedAt);
  const [accountId, setAccountId] = useState(initialAccount??"");
  const [serviceCode, setServiceCode] = useState("");
  const [days, setDays] = useState<7 | 30 | 90 | 180>(30);
  const [data, setData] = useState<PlacementDashboard | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [automaticConsent, setAutomaticConsent] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const pendingRequest = useRef<{ scope: string; key: string } | null>(null);

  const sender = senders.find(account => account.id === accountId) ?? eligible[0] ?? senders[0];
  const mode=sender?.deliveryMode??"email_spam_tester";
  const source=serviceCode || (mode==="off"?"email_spam_tester":mode);
  const service=data?.services.find(item=>item.code===source);
  const changes=data?.changes?.filter(row=>row.account_id===sender?.id)??[];
  const canSend = eligible.some(account => account.id === sender?.id);
  const summary = data?.summary.filter(row => row.account_id === sender?.id && row.service === service?.code) ?? [];
  const tests = data?.tests.filter(row => row.account_id === sender?.id && row.service === service?.code) ?? [];
  const cadence = data?.cadence?.find(row => row.account_id === sender?.id && row.service === service?.code);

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

  async function saveCadence(target: number | null) {
    if (!cadence) return;
    setBusy(true);
    setMessage(null);
    try {
      await api.setPlacementTarget(cadence.service, cadence.account_id, target);
      setMessage("Fréquence enregistrée.");
      setRevision(value => value + 1);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Fréquence non enregistrée.");
    } finally { setBusy(false); }
  }

  return <section className="placement-panel" aria-labelledby="placement-title">
    <h3 id="placement-title">Mesures de délivrabilité</h3>
    <div className="placement-toolbar">
      <label className="field"><span>Compte Gmail</span><select value={sender?.id ?? ""} onChange={event => {
        setAccountId(event.target.value); setServiceCode(""); setAutomaticConsent(false); setConsent(false); setMessage(null);
      }}>
        {!senders.length ? <option value="">Aucun compte</option> : null}
        {senders.map(account => <option key={account.id} value={account.id}>{account.email}</option>)}
      </select></label>
      <label className="field"><span>Historique du service</span><select value={source} onChange={event => {
        setServiceCode(event.target.value); setConsent(false); setAutomaticConsent(false); setMessage(null);
      }}>
        {!data ? <option value="email_spam_tester">Chargement…</option> : null}
        {data?.services.map(item => <option key={item.code} value={item.code}>{item.name}</option>)}
        <option value="bobwork">BobWork</option><option value="trulyinbox">TrulyInbox</option>
      </select></label>
      <label className="field"><span>Période</span><select value={days} onChange={event => setDays(Number(event.target.value) as 7 | 30 | 90 | 180)}>
        <option value={7}>7 jours</option><option value={30}>30 jours</option><option value={90}>90 jours</option><option value={180}>180 jours</option>
      </select></label>
      <button className="win-button" type="button" disabled={loading} onClick={() => setRevision(value => value + 1)}>Actualiser</button>
    </div>
    {message ? <p className="win-alert info" role="status">{message}</p> : null}
    {sender?<p>Mode de cette adresse · <strong>{modeLabels[mode]}</strong>{sender.stopPending?` · Arrêt à confirmer chez ${modeLabels[sender.stopPending]}`:""}</p>:null}
    {sender && data?<DeliveryComparison account={sender} data={data} days={days}/>:null}
    {changes.length?<details><summary>Changements de mode</summary><ul>{changes.map(row=><li key={row.changed_at}>{time(row.changed_at)} · {modeLabels[row.mode]}{row.stop_pending?` · Arrêt à confirmer chez ${modeLabels[row.stop_pending]}`:""}</li>)}</ul></details>:null}
    {sender && source==="trulyinbox"?<KernelReports key={"reports-"+sender.id} account={sender}
      reports={data?.kernelReports?.filter(r=>r.account_id===sender.id)??[]} refresh={()=>setRevision(v=>v+1)}/>:null}
    {sender && source==="trulyinbox"?<TrulyHistory key={sender.id} account={sender} rows={data?.readings?.filter(r=>r.account_id===sender.id)??[]} refresh={()=>setRevision(v=>v+1)}/>:null}
    {sender && source==="bobwork"?<BobworkHistoryChart key={sender.id} points={sender.bobworkHistory??[]} accountEmail={sender.email} period={days}/>:null}
    {sender && service && mode==="email_spam_tester" ? <>
      <p>Boîtes témoins · Budget partagé de {service.daily_test_budget} tests par jour.</p>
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
        <summary>Tests récurrents · {service.automatic_enabled ? "autorisés" : "désactivés"} · Réglage global</summary>
        {service.publishes_results && !service.automatic_enabled ? <label className="check-field">
          <input type="checkbox" checked={automaticConsent} onChange={event => setAutomaticConsent(event.target.checked)} />
          Autoriser cette publication pour les prochains tests techniques récurrents.
        </label> : null}
        <button className="win-button" type="button"
          disabled={busy || loading || !service.automatic_enabled && service.publishes_results && !automaticConsent}
          onClick={() => void setAutomation()}>{service.automatic_enabled ? "Désactiver la planification" : "Autoriser la planification"}</button>
      </details>
      {cadence ? <CadenceControl key={`${cadence.account_id}:${cadence.owner_target}`} cadence={cadence}
        disabled={busy || loading} save={saveCadence} /> : null}
    </> : null}
    {service ? <>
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
        <time dateTime={test.started_at??test.requested_at}>{time(test.started_at??test.requested_at)}</time> · {test.error_code==="placement_mode_changed"?"Annulé après changement de mode":states[test.status] ?? test.status}
        {test.classified?` · ${test.spam} spam(s) sur ${test.classified} copies classées`:""}
        {test.error_code && test.error_code!=="placement_mode_changed" ? ` · ${test.error_code}` : ""}
      </li>)}</ul>
    </details> : null}
    </>:null}
  </section>;
}
