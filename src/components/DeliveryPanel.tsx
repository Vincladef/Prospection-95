import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { providers, trulyStatuses } from "../lib/mail";
import { metricLabels, periods } from "../lib/truly";
import type { DeliveryHistory, MailAccount } from "../types";
import { TrulyHistory } from "./TrulyHistory";
import { TrulyReports } from "./TrulyReports";
import { BobworkHistoryChart } from "./BobworkHistoryChart";

const labels: Record<string, string> = {
  bobwork: "BobWork",
  email_spam_tester: "Email Spam Tester",
  inbox_check: "Inbox Check",
  trulyinbox: "TrulyInbox",
  off: "Suivi désactivé",
};
const date = (at: string) =>
  new Date(at).toLocaleString("fr-FR", {
    timeZone: "Europe/Paris",
    dateStyle: "short",
    timeStyle: "short",
  });

export function DeliveryPanel({
  accounts,
  initialAccount,
  onMutated,
}: {
  accounts: MailAccount[];
  initialAccount?: string;
  onMutated: () => Promise<void>;
}) {
  const sources = accounts.filter((a) => a.role !== "test_inbox");
  const [selected, setSelected] = useState(initialAccount);
  const [days, setDays] = useState(30);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: DeliveryHistory; error?: string }>();
  const account = sources.find((a) => a.id === selected) ?? sources[0];
  const id = account?.id;
  const key = [id, days, revision].join("/");
  const history = key === result?.key ? result.data : undefined;
  const latest = history?.reports.find((report) => report.state === "observed");
  const reload = () => setRevision((n) => n + 1);
  function refresh() {
    reload();
    void onMutated();
  }
  useEffect(() => {
    if (!id) return;
    let active = true;
    api.deliveryHistory(id, days).then(
      (data) => {
        if (active) setResult({ key, data });
      },
      () => {
        if (active) setResult({ key, error: "Historique indisponible." });
      },
    );
    return () => {
      active = false;
    };
  }, [key, id, days]);

  return (
    <section className="placement-panel">
      <div className="panel-heading">
        <h2>Délivrabilité · TrulyInbox</h2>
        <a className="win-link" href="https://my.trulyinbox.com/" target="_blank" rel="noopener noreferrer">
          Ouvrir TrulyInbox
        </a>
      </div>
      {!account ? (
        <p>Ajoute une adresse d’envoi dans Comptes mail pour suivre sa délivrabilité.</p>
      ) : (
        <>
          <div className="placement-toolbar">
            <label className="field">
              Expéditeur
              <select value={id} onChange={(e) => setSelected(e.target.value)}>
                {sources.map((a) => (
                  <option value={a.id} key={a.id}>
                    {a.email} · {providers[a.provider].name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Période de consultation
              <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
                {[7, 30, 90, 180].map((n) => (
                  <option value={n} key={n}>
                    {n} jours
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="truly-summary">
            <div>
              <small>État déclaré</small>
              <strong>
                {account.deliveryMode === "off" ? "Suivi désactivé" : trulyStatuses[account.trulyStatus]}
              </strong>
              {account.trulyDeclaredAt && <small>{date(account.trulyDeclaredAt)}</small>}
            </div>
            <div>
              <small>Dernier relevé connu</small>
              <strong>{account.trulyAt ? date(account.trulyAt) : "Aucun relevé"}</strong>
            </div>
            <div>
              <small>Plafond de prospection</small>
              <strong>{account.effectiveDailyLimit ?? account.dailyLimit} emails / jour</strong>
            </div>
          </div>
          {account.deliveryMode === "off" ? (
            <p>Active le suivi depuis Comptes mail pour saisir des relevés. Les archives restent consultables.</p>
          ) : (
            <p>
              Les mesures de préchauffage sont saisies manuellement. Elles ne modifient pas les plafonds de
              prospection.
            </p>
          )}
          {key === result?.key && result.error ? (
            <p role="alert">
              {result.error}{" "}
              <button className="win-button" onClick={reload}>
                Réessayer
              </button>
            </p>
          ) : null}
          {key !== result?.key ? <p role="status">Chargement des relevés…</p> : null}
          {history && (
            <div key={id} className="truly-sections">
              {latest?.period && (
                <section>
                  <h4>Dernières mesures sur la période · {periods[latest.period]}</h4>
                  <small>
                    {date(latest.at)} · {latest.source === "manual" ? "Saisie manuelle" : "Import"}
                  </small>
                  <div className="truly-summary">
                    {Object.entries(latest.metrics).map(([name, value]) => (
                      <div key={name}>
                        <small>{metricLabels[name as keyof typeof metricLabels]}</small>
                        <strong>{value.toLocaleString("fr-FR")}</strong>
                      </div>
                    ))}
                  </div>
                </section>
              )}
              <TrulyReports reports={history.reports} account={account} refresh={refresh} />
              <TrulyHistory rows={history.readings} account={account} refresh={refresh} />
              <details className="delivery-archive">
                <summary>Archives et changements de suivi</summary>
                {history.bobwork.length > 0 && (
                  <BobworkHistoryChart accountEmail={account.email} points={history.bobwork} period={Infinity} />
                )}
                {history.tests.length > 0 && (
                  <div className="placement-table-scroll">
                    <table className="placement-table">
                      <caption>Anciens tests de placement · toutes dates</caption>
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Service</th>
                          <th>État</th>
                          <th>Spam / classés</th>
                        </tr>
                      </thead>
                      <tbody>
                        {history.tests.map((t) => (
                          <tr key={t.id}>
                            <td>{date(t.requested_at)}</td>
                            <td>{labels[t.service] ?? t.service}</td>
                            <td>
                              {t.status === "complete" ? "Terminé" : t.status === "failed" ? "Échec" : t.status}
                            </td>
                            <td>{t.classified ? `${t.spam} / ${t.classified}` : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <ul>
                  {history.changes.map((h) => (
                    <li key={h.changed_at}>
                      {date(h.changed_at)} · {labels[h.mode] ?? h.mode}
                      {h.stop_pending ? " · arrêt à confirmer à cette date chez " + labels[h.stop_pending] : ""}
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          )}
        </>
      )}
    </section>
  );
}
