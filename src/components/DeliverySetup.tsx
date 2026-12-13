import { KernelSetup } from "./KernelSetup";
import { profilePattern, parisDay } from "../lib/truly-kernel";
import { useState } from "react";
import { api } from "../lib/api";
import { modeLabels, stopToCheck, type DeliveryMode, type Warmup } from "../lib/delivery-mode";
import type { GmailAccount } from "../types";

export interface DeliveryDraft {
  mode: DeliveryMode;
  stopped?: Warmup;
  bobworkSetupConfirmed: boolean;
  workspace: string;
  key: string;
  removeKey: boolean;
  profile:string;
  confirmed:boolean;
  until:string;
  reconnected:boolean;
}

export function initialDelivery(account?: GmailAccount | null): DeliveryDraft {
  return {
    mode: account?.deliveryMode ?? "email_spam_tester",
    bobworkSetupConfirmed: account?.bobworkSetupConfirmed ?? false,
    profile: account?.kernelProfile??"",
    confirmed: !!account?.kernelUntil && account.kernelUntil>=parisDay(),
    until:account?.kernelUntil??"",
    reconnected:false,
    workspace: "",
    key: "",
    removeKey: false,
  };
}

const links = { bobwork: "https://emailwarmup.bobwork.ai/app", trulyinbox: "https://my.trulyinbox.com/" };
export const statusLabels: Record<string, string> = {
  active: "Actif",
  enabled: "Activé",
  inactive: "Inactif",
  paused: "En pause",
  suspended: "Suspendu",
  disconnected: "Déconnecté",
  disabled: "Désactivé",
  throttled: "Limité",
  cooldown: "En attente",
  maintenance: "Maintenance",
  unknown: "État inconnu",
};

export function deliveryError(draft: DeliveryDraft, account: GmailAccount | null) {
  const stop = stopToCheck(account?.deliveryMode ?? "off", account?.stopPending ?? null, draft.mode);
  if (stop && draft.stopped !== stop && (draft.mode === "bobwork" || draft.mode === "trulyinbox"))
    return `Confirme d’abord l’arrêt chez ${modeLabels[stop]}.`;
  if (
    draft.mode === "trulyinbox" &&
    (draft.workspace || draft.key) &&
    (!/^[1-9]\d{0,14}$/.test(draft.workspace) || !/^ti_(?:ws|pk)_[!-~]{2,506}$/.test(draft.key))
  )
    return "Renseigne l’identifiant numérique de l’espace et la clé API, ou laisse les deux champs vides.";
  if(draft.mode==="trulyinbox" && draft.profile){
    if(!profilePattern.test(draft.profile))return "Colle uniquement l’identifiant du profil Kernel. Les liens et les clés sont refusés.";
    if(draft.confirmed && !draft.key && (!account?.trulyLinked||draft.removeKey) && draft.until<parisDay())
      return "Indique la date de fin de l’autorisation TrulyInbox.";
  }
  return null;
}

export function DeliverySetup({
  value,
  account,
  email,
  onChange,
  receiver,
}: {
  value: DeliveryDraft;
  account: GmailAccount | null;
  email: string;
  receiver: boolean;
  onChange: (draft: DeliveryDraft) => void;
}) {
  const [pauseNote, setPauseNote] = useState<string | null>(null);
  const [verification, setVerification] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mode = receiver ? "off" : value.mode;
  const stop = stopToCheck(account?.deliveryMode ?? "off", account?.stopPending ?? null, mode);
  const blocked = stop && stop !== value.stopped && (mode === "bobwork" || mode === "trulyinbox");
  function patch(changes: Partial<DeliveryDraft>) {
    setPauseNote(null);
    setVerification(null);
    onChange({ ...value, ...changes });
  }
  async function pause() {
    if (
      !stop ||
      !account ||
      !window.confirm(
        `Mettre immédiatement en pause ${modeLabels[stop]} pour ${account.email} ? Cette action reste effective si tu quittes ensuite la configuration.`,
      )
    )
      return;
    setBusy(true);
    try {
      const data = await api.pauseWarmup(account.id, stop, account.version);
      if (data.paused) {
        patch({ stopped: stop });
        setPauseNote("Pause confirmée par le fournisseur. Enregistre le mode choisi.");
      }
    } catch (error) {
      setPauseNote(error instanceof Error ? error.message : "Vérifie la pause chez le fournisseur.");
    } finally {
      setBusy(false);
    }
  }
  async function verify() {
    setBusy(true);
    try {
      const data = await api.verifyTruly({ email: email.trim(), workspace: value.workspace, key: value.key });
      setVerification(
        `Adresse vérifiée · ${statusLabels[data.status] ?? "État inconnu"} · ${data.days} jours de relevés. Enregistre pour associer la clé.`,
      );
    } catch (error) {
      setVerification(error instanceof Error ? error.message : "Vérification impossible.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="delivery-setup">
      <div className="v15-copy">
        <h3>Délivrabilité</h3>
        <p>{receiver ? "Une boîte réceptrice ne lance aucun test." : email}</p>
      </div>
      {!receiver ? (
        <label className="v15-field">
          <span>Mode de délivrabilité</span>
          <select
            value={mode}
            disabled={busy}
            onChange={(event) =>
              patch({
                mode: event.target.value as DeliveryMode,
                stopped: undefined,
                key: "",
                workspace: "",
                removeKey: false,
              })
            }
          >
            {Object.entries(modeLabels).map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {stop ? (
        <div className="win-alert warning">
          <strong>
            {value.stopped === stop ? "Arrêt confirmé" : "Arrêt à confirmer"} · {modeLabels[stop]}
          </strong>
          <p>
            Changer de mode arrête le suivi local. Vérifie la pause sur le site avant d’utiliser un autre
            préchauffage.
          </p>
          {account && (stop === "bobwork" || account.trulyLinked) && value.stopped !== stop ? (
            <button className="win-button" type="button" disabled={busy} onClick={() => void pause()}>
              Mettre en pause chez {modeLabels[stop]}
            </button>
          ) : null}
          {pauseNote ? <p role="status">{pauseNote}</p> : null}
          <a className="win-link" href={links[stop]} target="_blank" rel="noopener noreferrer">
            Vérifier sur {modeLabels[stop]} ↗
          </a>
          <label className="v15-check">
            <input
              type="checkbox"
              disabled={busy}
              checked={value.stopped === stop}
              onChange={(e) => patch({ stopped: e.target.checked ? stop : undefined })}
            />
            Je confirme que {modeLabels[stop]} ne préchauffe plus cette adresse.
          </label>
        </div>
      ) : null}
      {mode === "off" ? (
        <p>
          Les historiques restent consultables. Aucun nouveau diagnostic ou relevé automatique pour cette adresse.
        </p>
      ) : null}
      {mode === "email_spam_tester" ? (
        <div className="v15-panel">
          <b>Placement sur boîtes témoins</b>
          <p>
            Trois tests par semaine par défaut, week-end compris. La fréquence et les résultats sont dans Tests
            &amp; réception.
          </p>
          <small>
            La planification suit l’autorisation globale. GMass peut publier le sujet technique, le nom d’expéditeur
            et le classement.
          </small>
        </div>
      ) : null}
      {!blocked && mode === "bobwork" ? (
        <div className="v15-panel">
          <b>Préchauffage BobWork</b>
          <p>Vérifie les places gratuites disponibles dans ton espace avant de connecter cette adresse.</p>
          <a className="win-link" href={links.bobwork} target="_blank" rel="noopener noreferrer">
            Ouvrir le dashboard BobWork ↗
          </a>
          <label className="v15-check">
            <input
              type="checkbox"
              checked={value.bobworkSetupConfirmed}
              onChange={(e) => patch({ bobworkSetupConfirmed: e.target.checked })}
            />
            <span>
              Oui, j’ai connecté cette boîte mail à BobWork
              <small>La synchronisation confirmera l’état remonté par BobWork.</small>
            </span>
          </label>
        </div>
      ) : null}
      {!blocked && mode === "trulyinbox" ? (
        <>
          <div className="v15-panel">
            <b>Préchauffage TrulyInbox</b>
            <p>
              Offre gratuite annoncée pour une boîte et 10 messages par jour. Saisis les relevés dans Tests &amp;
              réception.
            </p>
            <a
              className="win-link"
              href="https://my.trulyinbox.com/register"
              target="_blank"
              rel="noopener noreferrer"
            >
              Créer un compte TrulyInbox ↗
            </a>
            <p>
              Connecte Gmail avec Google sur{" "}
              <a href={links.trulyinbox} target="_blank" rel="noopener noreferrer">
                TrulyInbox ↗
              </a>
              . Le mot de passe d’application reste réservé à Prospection 95.
            </p>
            <a
              className="win-link"
              href="https://myaccount.google.com/apppasswords"
              target="_blank"
              rel="noopener noreferrer"
            >
              Créer un mot de passe d’application Google ↗
            </a>
          </div>
          <KernelSetup value={value} account={account} email={email} patch={patch}/>
          <details className="v15-panel" open={account?.trulyLinked || Boolean(value.key || value.workspace)}>
            <summary>
              Synchronisation API facultative · {account?.trulyLinked ? "clé enregistrée" : "hors offre gratuite"}
            </summary>
            <p>
              Clé chiffrée propre à cette adresse. Utilise une clé v2 avec accounts:read et analytics:read. La pause
              à distance nécessite warmup:manage.
            </p>
            {account?.trulyLinked ? (
              <label className="v15-check">
                <input
                  type="checkbox"
                  checked={value.removeKey}
                  onChange={(e) => patch({ removeKey: e.target.checked, key: "", workspace: "" })}
                />
                Retirer la clé et revenir au suivi manuel
              </label>
            ) : null}
            {!value.removeKey ? (
              <>
                <div className="v15-two">
                  <label className="v15-field">
                    <span>Identifiant de l’espace</span>
                    <input
                      inputMode="numeric"
                      disabled={busy}
                      value={value.workspace}
                      onChange={(e) => patch({ workspace: e.target.value.trim() })}
                    />
                  </label>
                  <label className="v15-field">
                    <span>Clé API TrulyInbox</span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={value.key}
                      disabled={busy}
                      placeholder={account?.trulyLinked ? "Vide pour conserver la clé" : "ti_ws_… ou ti_pk_…"}
                      onChange={(e) => patch({ key: e.target.value.trim() })}
                    />
                  </label>
                </div>
                <button
                  type="button"
                  className="win-button"
                  disabled={busy || !value.key || !!deliveryError(value, account)}
                  onClick={() => void verify()}
                >
                  {busy ? "Vérification…" : "Vérifier la connexion"}
                </button>
                {verification ? <p role="status">{verification}</p> : null}
              </>
            ) : null}
          </details>
        </>
      ) : null}
      {mode === "trulyinbox" || mode === "bobwork" ? (
        <small>Le démarrage et le volume du préchauffage se règlent directement chez le fournisseur.</small>
      ) : null}
      {account?.trulyLinked && mode !== "trulyinbox" ? (
        <label className="v15-check">
          <input
            type="checkbox"
            checked={value.removeKey}
            onChange={(e) => patch({ removeKey: e.target.checked })}
          />
          Retirer aussi la clé TrulyInbox
        </label>
      ) : null}
    </div>
  );
}
