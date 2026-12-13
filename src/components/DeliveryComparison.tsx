import type { GmailAccount, PlacementDashboard } from "../types";

// One timeline with each provider's own denominator. Never average across services.
export function DeliveryComparison({
  account,
  data,
  days,
}: {
  account: GmailAccount;
  data: PlacementDashboard;
  days: number;
}) {
  const values = new Map<string, { placement?: string; bobwork?: string; truly?: string }>();
  function row(day: string) {
    if (!values.has(day)) values.set(day, {});
    return values.get(day)!;
  }
  for (const test of data.tests) {
    if (test.account_id !== account.id || test.service !== "email_spam_tester" || !test.classified) continue;
    const day = new Date(test.started_at ?? test.requested_at).toISOString().slice(0, 10);
    row(day).placement = `${test.spam} / ${test.classified}`;
  }
  const since = Date.now() - days * 86400000;
  for (const point of account.bobworkHistory ?? []) {
    if (Date.parse(point.at) < since || point.spamRate7d == null) continue;
    const day = point.at.slice(0, 10);
    row(day).bobwork =
      `${point.spamRate7d.toLocaleString("fr-FR")} %${point.sent7d == null ? "" : ` · ${point.sent7d} envois`}`;
  }
  for (const item of data.readings ?? []) {
    if (item.account_id !== account.id) continue;
    const current = row(item.day);
    if (!current.truly || item.source === "api")
      current.truly = `${item.sent ? `${item.spam} / ${item.sent}` : "Aucun envoi"} · ${item.source === "api" ? "API" : "manuel"}`;
  }
  if (!values.size) return null;
  return (
    <details className="placement-automation">
      <summary>Comparer les relevés par date</summary>
      <p>
        Les colonnes couvrent des populations différentes. Pour comparer le placement avant et après un changement,
        utilise les tests sur boîtes témoins.
      </p>
      <div className="placement-table-scroll">
        <table className="placement-table">
          <thead>
            <tr>
              <th>Jour UTC</th>
              <th>Email Spam Tester · Spam / classés</th>
              <th>BobWork · Spam sur 7 j</th>
              <th>TrulyInbox · Spam / envois</th>
            </tr>
          </thead>
          <tbody>
            {[...values.keys()]
              .sort()
              .reverse()
              .map((day) => {
                const item = values.get(day)!;
                return (
                  <tr key={day}>
                    <th scope="row">{day.split("-").reverse().join("/")}</th>
                    <td>{item.placement ?? "—"}</td>
                    <td>{item.bobwork ?? "—"}</td>
                    <td>{item.truly ?? "—"}</td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>
      <small>— indique une mesure absente. BobWork affiche le dernier relevé chiffré du jour.</small>
    </details>
  );
}
