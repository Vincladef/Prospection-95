import { useRef, useState } from "react";
import { kernelProfileName, kernelPrompt, kernelStates, parisDay } from "../lib/truly-kernel";
import type { GmailAccount } from "../types";
import type { DeliveryDraft } from "./DeliverySetup";

export function kernelLabel(account: GmailAccount) {
  if (!account.kernelProfile) return "Suivi manuel";
  if (
    account.kernelState &&
    ["expired", "restricted", "wrong_account", "plugin_missing"].includes(account.kernelState)
  )
    return kernelStates[account.kernelState] + " · Suivi suspendu";
  if (!account.kernelUntil) return "Profil Kernel · Suivi manuel";
  if (account.kernelUntil < parisDay()) return "Autorisation expirée · Suivi suspendu";
  if (account.kernelState === "pending" && account.kernelAt && Date.parse(account.kernelAt) < Date.now() - 7200000)
    return "Relevé interrompu";
  return account.kernelState ? kernelStates[account.kernelState] : "Profil associé · Session à vérifier";
}

export function KernelSetup({
  email,
  account,
  value,
  patch,
}: {
  email: string;
  account: GmailAccount | null;
  value: DeliveryDraft;
  patch: (input: Partial<DeliveryDraft>) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [message, setMessage] = useState("");
  const sameEmail = account?.email.trim().toLowerCase() === email.trim().toLowerCase();
  const existing = sameEmail ? account?.kernelProfile ?? null : null;
  const name = kernelProfileName(email);
  const prompt = kernelPrompt(email, existing);
  const api = !!value.key || (!!account?.trulyLinked && !value.removeKey);
  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt);
      setMessage("Prompt copié. Colle-le dans une conversation privée ChatGPT.");
    } catch {
      if (field.current) {
        field.current.closest("details")!.open = true;
        field.current.focus();
        field.current.select();
      }
      setMessage("Copie automatique indisponible. Copie le texte sélectionné.");
    }
  }
  return (
    <div className="v15-panel kernel-config">
      <b>Profil Kernel-TrulyInbox</b>
      <p>
        {existing
          ? "Rouvre ce profil pour renouveler la session si nécessaire."
          : "Copie le prompt dans ChatGPT, connecte-toi à TrulyInbox et confirme dans le chat. Le nom du profil est déterminé automatiquement par ton adresse."}
      </p>
      <div className="kernel-actions">
        <button type="button" className="win-button" onClick={() => void copy()} disabled={!email.trim()}>
          Copier le prompt
        </button>
        <a className="win-link" href="https://chatgpt.com/" target="_blank" rel="noopener noreferrer">
          Ouvrir ChatGPT ↗
        </a>
      </div>
      {message ? <small role="status">{message}</small> : null}
      <details>
        <summary>Voir le prompt pour {email}</summary>
        <textarea aria-label="Prompt Kernel-TrulyInbox" readOnly rows={7} value={prompt} ref={field} />
      </details>
      <small>Profil Kernel : <strong>{existing || name}</strong>. Aucun identifiant à recopier.</small>
      {existing ? (
        <>
          <strong>{kernelLabel(account!)}</strong>
          {account?.kernelState &&
          ["expired", "wrong_account", "plugin_missing", "restricted"].includes(account.kernelState) ? (
            <label className="v15-check">
              <input
                type="checkbox"
                checked={value.reconnected}
                onChange={(event) => patch({ reconnected: event.target.checked })}
              />
              J’ai rétabli l’accès et vérifié cette adresse dans Kernel.
            </label>
          ) : null}
        </>
      ) : null}
      <small>
        Les{" "}
        <a href="https://www.trulyinbox.com/terms/" target="_blank" rel="noopener noreferrer">
          conditions TrulyInbox (§ 5)
        </a>{" "}
        réservent l’accès automatisé à l’API. Par défaut, saisis les relevés dans Tests &amp; réception.
      </small>
      {email.trim() && !api ? (
        <details open={value.confirmed}>
          <summary>Lecture hebdomadaire sur dérogation</summary>
          <label className="v15-check">
            <input
              type="checkbox"
              checked={value.confirmed}
              onChange={(e) => patch({ confirmed: e.target.checked, until: "" })}
            />
            Je confirme avoir obtenu de TrulyInbox une autorisation explicite de lecture automatisée par navigateur
            pour cette adresse.
          </label>
          {value.confirmed ? (
            <label className="v15-field">
              <span>Autorisation valable jusqu’au</span>
              <input
                type="date"
                min={parisDay()}
                value={value.until}
                onChange={(e) => patch({ until: e.target.value })}
              />
            </label>
          ) : null}
        </details>
      ) : null}
      {api ? <small>L’API est prioritaire. Les lectures automatiques Kernel sont désactivées.</small> : null}
    </div>
  );
}
