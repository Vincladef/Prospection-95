import { FormEvent, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import type { AppSettings, DeliverabilityProvider, MailAccount, ImportPreview, InstructionAttachment, Prospect } from "../types";
import { InstructionAttachments } from "./InstructionAttachments";
import { DeliveryPanel } from "./DeliveryPanel";
import { BlacklistTable } from "./BlacklistTable";
import { providers as mailProviders, trulyStatuses, type TrulyStatus, type MailProvider } from "../lib/mail";

type SettingsTab = "instructions" | "accounts" | "deliverability" | "prospects";

interface SettingsViewProps {
  settings: AppSettings;
  accounts: MailAccount[];
  providers: DeliverabilityProvider[];
  attachments: InstructionAttachment[];
  prospects: Prospect[];
  onMutated: () => Promise<void>;
}

interface MailEditorDraft {
  provider: MailProvider;
  tracking: boolean;
  status: TrulyStatus;
  stopped: boolean;
  email: string;
  displayName: string;
  role: MailAccount["role"];
  appPassword: string;
  dailyLimit: string;
  warmupDailyLimit: string;
  sendDays: number[];
  sendStart: string;
  sendEnd: string;
  timezone: string;
  randomizeSendTimes: boolean;
  progressiveRampEnabled: boolean;
}

const mailSetupSteps = [
  ["✉", "Messagerie"],
  ["⚙", "Limites d’envoi"],
  ["♨", "TrulyInbox"],
] as const;

function mailEditorDraft(account?: MailAccount | null): MailEditorDraft {
  return {
    provider: account?.provider ?? "gmail",
    tracking: account ? account.deliveryMode === "trulyinbox" : true,
    status: account?.trulyStatus ?? "unknown",
    stopped: false,
    email: account?.email ?? "",
    displayName: account?.displayName ?? "",
    role: account?.role ?? "sender",
    appPassword: "",
    dailyLimit: String(account?.dailyLimit ?? 10),
    warmupDailyLimit: account?.warmupDailyLimit == null ? "" : String(account.warmupDailyLimit),
    sendDays: account?.sendDays ?? [1, 2, 3, 4, 5],
    sendStart: account?.sendStart ?? "08:00",
    sendEnd: account?.sendEnd ?? "18:00",
    timezone: account?.timezone ?? "Europe/Paris",
    randomizeSendTimes: account?.randomizeSendTimes ?? true,
    progressiveRampEnabled: account?.progressiveRampEnabled ?? true,
  };
}

const storageKeys = [
  "crm-maquette-v5-targets",
  "prospection95-v9-general-guidance",
  "prospection95-v9-sender-accounts",
  "prospection95-v10-target-folders",
  "prospection95-v11-delivery-tests",
  "prospection95-v16-shared-diagnostics",
  "prospection95-v34-test-assignments",
  "prospection95-v49-tracking-defaults",
  "crm-maquette-v7-blacklist",
  "prospection95-v51-explicit-exclusions",
  "prospection95-v51-prior-contact-history",
  "prospection95-v23-prospect-drafts",
];

function InstructionsPanel({ settings, attachments, onMutated }: { settings: AppSettings; attachments: InstructionAttachment[]; onMutated: () => Promise<void> }) {
  const [text, setText] = useState(settings.generalWritingInstructions);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      await api.updateSettings({ generalWritingInstructions: text, version: settings.version });
      await onMutated();
      setMessage("Instructions enregistrées dans Neon.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Enregistrement impossible");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="settings-panel" onSubmit={submit}>
      <div className="panel-heading"><div><h2>Instructions générales de rédaction</h2><p>Règles communes, appliquées avant les consignes propres aux campagnes et variantes.</p></div><span className="panel-stamp">COMMUN À TOUTES LES CAMPAGNES</span></div>
      <div className="win-alert info">Les agents ChatGPT lisent ces instructions dans Neon. Le backend n’appelle aucune API OpenAI.</div>
      <label className="field full-field"><span>Consignes globales</span><textarea rows={18} value={text} onChange={(event) => setText(event.target.value)} placeholder="Ton, longueur, signature, informations à ne jamais inventer…" /></label>
      <InstructionAttachments attachments={attachments} scope="global" fieldKey="general" />
      <div className="settings-actions"><span>{message || `Version ${settings.version}`}</span><div><button type="button" className="win-button" onClick={() => setText(settings.generalWritingInstructions)}>Annuler</button><button className="win-button primary" disabled={saving || text === settings.generalWritingInstructions}>{saving ? "Enregistrement…" : "Enregistrer"}</button></div></div>
    </form>
  );
}

function MailPanel({ accounts, vaultConfigured, onMutated, onOpenDeliverability }: { accounts: MailAccount[]; vaultConfigured: boolean; onMutated: () => Promise<void>; onOpenDeliverability: (id?:string) => void }) {
  const [editorId, setEditorId] = useState<string | null>(null);
  const [editorVersion, setEditorVersion] = useState<number>();
  const [editorStep, setEditorStep] = useState(0);
  const [editorDraft, setEditorDraft] = useState<MailEditorDraft | null>(null);
  const [editorSaving, setEditorSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [messageTone, setMessageTone] = useState<"info" | "success" | "error">("info");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [verifiedFlashId, setVerifiedFlashId] = useState<string | null>(null);
  const editing = editorId && editorId !== "new" ? accounts.find((account) => account.id === editorId) ?? null : null;

  function openEditor(account?: MailAccount, step = 0) {
    setEditorVersion(account?.version);
    setEditorId(account?.id ?? "new");
    setEditorStep(step);
    setEditorDraft(mailEditorDraft(account));
    setMessage(null);
  }

  function closeEditor() {
    setEditorId(null);
    setEditorDraft(null);
    setEditorStep(0);
  }

  function validateEditorStep(step: number): boolean {
    if (!editorDraft) return false;
    if (step === 0) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(editorDraft.email.trim())) {
        setMessageTone("error");
        setMessage("Indique une adresse mail valide.");
        return false;
      }
      if ((!editing?.hasCredential || editorDraft.appPassword) &&
        (editorDraft.provider === "gmail" ? editorDraft.appPassword.replace(/\s+/g, "") : editorDraft.appPassword).length < 8) {
        setMessageTone("error");
        setMessage("Vérifie le mot de passe de cette boîte (8 caractères minimum).");
        return false;
      }
    }
    if (step === 2 && tracking && editing?.stopPending && !editorDraft.stopped) {
      setMessageTone("error");
      setMessage("Confirme l’arrêt du précédent préchauffage avant d’activer le suivi.");
      return false;
    }
    if (step === 1) {
      const dailyLimit = Number(editorDraft.dailyLimit);
      const warmupLimit = editorDraft.warmupDailyLimit === "" ? null : Number(editorDraft.warmupDailyLimit);
      if (!Number.isInteger(dailyLimit) || dailyLimit < 0 || dailyLimit > 2_000 ||
          (warmupLimit !== null && (!Number.isInteger(warmupLimit) || warmupLimit < 0 || warmupLimit > dailyLimit))) {
        setMessageTone("error");
        setMessage("Vérifie le plafond quotidien et la limite de préchauffage.");
        return false;
      }
      if (!editorDraft.sendDays.length) {
        setMessageTone("error");
        setMessage("Sélectionne au moins un jour d’envoi.");
        return false;
      }
      if (editorDraft.sendStart >= editorDraft.sendEnd) {
        setMessageTone("error");
        setMessage("L’heure de fin doit être postérieure à l’heure de début.");
        return false;
      }
    }
    setMessage(null);
    return true;
  }

  function goToEditorStep(step: number) {
    for (let i=0; i<step; i++) if (!validateEditorStep(i)) { setEditorStep(i); return; }
    setEditorStep(step);
  }

  async function save() {
    if (!editorDraft || editorSaving) return;
    if (editorVersion !== editing?.version) {
      setMessageTone("error");
      setMessage("Le compte a changé. Rouvre sa fiche avant de modifier les réglages.");
      return;
    }
    for (let i=0; i<mailSetupSteps.length; i++) {
      if (!validateEditorStep(i)) { setEditorStep(i); return; }
    }
    setMessage(null);
    setEditorSaving(true);
    try {
      await api.saveMailAccount({
        provider: editorDraft.provider,
        deliveryMode: tracking ? "trulyinbox" : "off",
        trulyStatus: tracking ? editorDraft.status : "unknown",
        stopped: editorDraft.stopped ? editing?.stopPending : undefined,
        email: editorDraft.email.trim().toLowerCase(),
        displayName: editorDraft.displayName.trim(),
        role: editorDraft.role,
        ...(editorDraft.appPassword ? { appPassword: editorDraft.appPassword } : {}),
        dailyLimit: Number(editorDraft.dailyLimit),
        warmupDailyLimit: editorDraft.warmupDailyLimit === "" ? null : Number(editorDraft.warmupDailyLimit),
        sendDays: editorDraft.sendDays,
        sendStart: editorDraft.sendStart,
        sendEnd: editorDraft.sendEnd,
        timezone: editorDraft.timezone,
        randomizeSendTimes: editorDraft.randomizeSendTimes,
        progressiveRampEnabled: editorDraft.progressiveRampEnabled,
        ...(editorVersion ? { version: editorVersion } : {}),
      }, editing?.id);
      closeEditor();
      await onMutated();
      setMessageTone("success");
      setMessage(editorDraft.appPassword ? "Compte enregistré. Teste maintenant la connexion SMTP et IMAP." : "Configuration du compte mise à jour.");
    } catch (error) {
      setMessageTone("error");
      setMessage(error instanceof Error ? error.message : "Compte non enregistré");
    } finally {
      setEditorSaving(false);
    }
  }

  async function test(id: string) {
    setBusyId(id);
    setMessage(null);
    try {
      const result = await api.testMailAccount(id);
      await onMutated();
      if (result.imap && result.smtp) {
        setMessageTone("success");
        setMessage("✓ Connexion SMTP et IMAP vérifiée.");
        setVerifiedFlashId(id);
        window.setTimeout(() => setVerifiedFlashId((current) => current === id ? null : current), 5000);
      } else if (result.imap) {
        setMessageTone("error");
        setMessage(`IMAP vérifié, mais SMTP n’est pas encore opérationnel${result.errorCode ? ` (${result.errorCode})` : ""}.`);
        setVerifiedFlashId(id);
        window.setTimeout(() => setVerifiedFlashId((current) => current === id ? null : current), 5000);
      } else if (["gmail_auth_failed", "gmail_app_password_required", "authenticationfailed"].includes(result.errorCode || "")) {
        setMessageTone("error");
        setMessage("Connexion refusée. Vérifie l’adresse et le mot de passe de cette boîte.");
      } else {
        setMessageTone("error");
        setMessage(`Connexion non vérifiée${result.errorCode ? ` (${result.errorCode})` : ""}.`);
      }
    } catch (error) {
      setMessageTone("error");
      setMessage(error instanceof Error ? error.message : "Test impossible");
    } finally {
      setBusyId(null);
    }
  }

  async function sendTestEmail(event: FormEvent<HTMLFormElement>, account: MailAccount) {
    event.preventDefault();
    const form = event.currentTarget;
    const recipient = String(new FormData(form).get("recipient") || "").trim();
    if (!recipient) return;
    setBusyId(account.id);
    setMessage(null);
    try {
      const result = await api.sendMailTestEmail(account.id, recipient);
      await onMutated();
      if (result.state === "accepted") {
        setMessageTone("success");
        setMessage(`Test pour ${recipient} accepté par le serveur SMTP. Vérifie la réception.`);
        form.reset();
      } else if (result.state === "uncertain") {
        setMessageTone("error");
        setMessage("Le serveur n’a pas confirmé clairement l’envoi. Vérifie la boîte destinataire avant de recommencer pour éviter un doublon.");
      } else if (["gmail_auth_failed", "gmail_app_password_required", "eauth"].includes(result.errorCode || "")) {
        setMessageTone("error");
        setMessage("Authentification SMTP refusée. Vérifie les identifiants de cette adresse.");
      } else {
        setMessageTone("error");
        setMessage(`Email test non envoyé${result.errorCode ? ` (${result.errorCode})` : ""}.`);
      }
    } catch (error) {
      setMessageTone("error");
      setMessage(error instanceof Error ? error.message : "Envoi du test impossible");
    } finally {
      setBusyId(null);
    }
  }

  function accountState(account: MailAccount): { label: string; className: string } {
    if (account.pausedAt || account.status === "suspended") return { label: "En pause", className: "pause" };
    if (account.status === "active" && account.smtpVerifiedAt && account.imapVerifiedAt) return { label: "Prêt", className: "ready" };
    if (account.status === "error") return { label: "À vérifier", className: "pause" };
    return { label: "Configuration", className: "setup" };
  }

  function roleLabel(account: MailAccount): string {
    if (account.role === "primary") return "Gmail principal";
    if (account.role === "test_inbox") return "Boîte réceptrice de test";
    return account.displayName || "Expéditeur";
  }

  function scheduleLabel(account: MailAccount): string {
    const days = ["", "Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];
    const selected = account.sendDays.map((day) => days[day]).filter(Boolean);
    const dayLabel = account.sendDays.join(",") === "1,2,3,4,5" ? "Lun–ven" : selected.join(", ") || "Aucun jour";
    return `${dayLabel} · ${account.sendStart}–${account.sendEnd}`;
  }

  const tracking = !!editorDraft?.tracking && editorDraft.role !== "test_inbox";
  const provider = mailProviders[editorDraft?.provider ?? "gmail"];
  const previous = editing?.stopPending === "bobwork" ? "BobWork" : "TrulyInbox";
  const editorTitle = editing?.email || editorDraft?.email || "un nouveau compte";

  return (
    <div className="settings-panel">
      {!editorId ? <div className="panel-heading"><div><h2>Comptes mail</h2><p>Gère tes expéditeurs Gmail et Zimbra et vérifie leur connexion.</p></div><button className="win-button primary" disabled={!vaultConfigured} onClick={() => openEditor()}>+ Ajouter un compte</button></div> : null}
      {!vaultConfigured ? <div className="win-alert warning" role="alert">Le coffre privé Netlify n’est pas encore disponible. Rechargez la page pour relancer son initialisation automatique.</div> : null}
      {message ? <div className={`win-alert ${messageTone}`} role="status">{message}</div> : null}
      {editorId && editorDraft ? (
        <form className="v15-shell v16-shell gmail-setup-shell" key={editorId} onSubmit={(event) => { event.preventDefault(); if (editorStep < mailSetupSteps.length - 1) goToEditorStep(editorStep + 1); else void save(); }}>
          <div className="v15-top">
            <button className="v12-back" type="button" onClick={closeEditor}>← Comptes mail</button>
            <div><h2>Configurer {editorTitle}</h2><p>Connexion sécurisée, rythme d’envoi et vérification avant enregistrement.</p></div>
          </div>
          <div className="v15-wizard">
            <aside className="v15-steps" aria-label="Étapes de configuration">
              {mailSetupSteps.map(([glyph, label], index) => (
                <button type="button" className={`v15-step ${editorStep === index ? "active" : ""}`} onClick={() => goToEditorStep(index)} key={label}>
                  <span className="v15-step-icon">{glyph}</span>
                  <span><b>{index + 1}. {label}</b><small>{index === 0 ? provider.name : index === 1 ? editorDraft.dailyLimit + " emails / jour" : tracking ? "Suivi local" : "Sans suivi"}</small></span>
                </button>
              ))}
            </aside>
            <section className="v15-main">
              <div className="v16-mobile-progress"><div className="v16-mobile-progress-head"><strong>Étape {editorStep + 1} sur {mailSetupSteps.length}</strong><span>{mailSetupSteps[editorStep][1]}</span></div><div className="v16-progress-bars">{mailSetupSteps.map((step, index) => <i className={index <= editorStep ? "filled" : ""} key={step[1]} />)}</div></div>
              <div className="v15-stepcount v16-desktop-progress">ÉTAPE {editorStep + 1} SUR {mailSetupSteps.length}</div>

              {editorStep === 0 ? <>
                <div className="v15-copy"><h3>Connexion à la boîte mail</h3><p>Le mot de passe est chiffré dans le coffre privé. Il ne sera plus affiché après enregistrement.</p></div>
                <div className="v15-two gmail-connection-grid">
                  <div className="v15-panel mail-provider">
                    <label className="v15-field"><span>Fournisseur</span>
                      <select disabled={!!editing} value={editorDraft.provider} onChange={event => {
                        const next = event.target.value as MailProvider;
                        setEditorDraft({ ...editorDraft, provider: next, appPassword: "",
                          role: next === "zimbra" && editorDraft.role === "primary" ? "sender" : editorDraft.role });
                      }}>
                        {Object.entries(mailProviders).map(([id, entry]) => <option key={id} value={id}>{entry.name}</option>)}
                      </select>
                    </label>
                    {editorDraft.provider === "gmail" ? <>
                      <p>Crée un mot de passe d’application Google pour cette adresse.</p>
                      <a className="win-link" href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener noreferrer">Ouvrir Google ↗</a>
                    </> : <p>Utilise la boîte déjà créée chez OVHcloud et son mot de passe Zimbra. Vérifie que le domaine est configuré pour recevoir et envoyer des messages.</p>}
                    <p>SMTP · {provider.smtp} · 465<br/>IMAP · {provider.imap} · 993<br/>SSL/TLS · Identifiant commun aux deux services</p>
                    {editing ? <small>Pour conserver l’historique, ajoute un autre compte si l’adresse ou le fournisseur change.</small> : null}
                  </div>
                  <div className="v15-panel gmail-credential-panel">
                    <b>Identifiants de messagerie</b>
                    <label className="v15-field"><span>Adresse mail</span><input type="email" maxLength={180} disabled={!!editing} required autoComplete="off" value={editorDraft.email} onChange={(event) => setEditorDraft((current) => current && ({ ...current, email: event.target.value }))} /></label>
                    <label className="v15-field"><span>Nom d’expéditeur</span><input autoComplete="off" value={editorDraft.displayName} onChange={(event) => setEditorDraft((current) => current && ({ ...current, displayName: event.target.value }))} /></label>
                    <label className="v15-field"><span>Rôle du compte</span><select value={editorDraft.role} onChange={(event) => setEditorDraft((current) => current && ({ ...current, role: event.target.value as MailAccount["role"] }))}><option value="sender">Expéditeur</option>{editorDraft.provider === "gmail" ? <option value="primary">Gmail principal</option> : null}<option value="test_inbox">Boîte réceptrice de test</option></select></label>
                    <label className="v15-field"><span>{"gmail" === editorDraft.provider ? "Mot de passe d’application Google" : "Mot de passe Zimbra"} {editing?.hasCredential ? "(vide pour le conserver)" : ""}</span><input type="password" required={!editing?.hasCredential} minLength={8} autoComplete="new-password" value={editorDraft.appPassword} onChange={(event) => setEditorDraft((current) => current && ({ ...current, appPassword: event.target.value }))} /></label>
                  </div>
                </div>
              </> : null}

              {editorStep === 1 && editorDraft.role === "test_inbox" ? <p>Cette boîte est réservée à la réception. Aucun envoi de campagne ne lui sera confié.</p> : null}
              {editorStep === 1 && editorDraft.role !== "test_inbox" ? <>
                <div className="v15-copy"><h3>Limites et horaires d’envoi</h3><p>Ces réglages s’appliquent à cette adresse et restent modifiables à tout moment.</p></div>
                <div className="v15-form gmail-limits-form">
                  <div className="v15-formgrid">
                    <label className="v15-field"><span>Plafond quotidien</span><span className="v15-inputunit"><input type="number" min={0} max={2000} required value={editorDraft.dailyLimit} onChange={(event) => setEditorDraft((current) => current && ({ ...current, dailyLimit: event.target.value }))} /><span>emails / jour</span></span></label>
                    <label className="v15-field"><span>Plafond temporaire de prospection</span><span className="v15-inputunit"><input type="number" min={0} max={2000} placeholder="Facultatif" value={editorDraft.warmupDailyLimit} onChange={(event) => setEditorDraft((current) => current && ({ ...current, warmupDailyLimit: event.target.value }))} /><span>emails / jour</span></span></label>
                  </div>
                  <label className="v15-check"><input type="checkbox" checked={editorDraft.progressiveRampEnabled} onChange={(event) => setEditorDraft((current) => current && ({ ...current, progressiveRampEnabled: event.target.checked }))} /><span><b>Augmenter progressivement le volume</b><small>Le moteur respecte toujours le plus petit plafond applicable.</small></span></label>
                  <div className="v42-schedule"><strong>Jours d’envoi</strong><div className="v42-days">{[[1,"Lun"],[2,"Mar"],[3,"Mer"],[4,"Jeu"],[5,"Ven"],[6,"Sam"],[7,"Dim"]].map(([day, label]) => <label key={day}><input type="checkbox" checked={editorDraft.sendDays.includes(Number(day))} onChange={(event) => setEditorDraft((current) => current && ({ ...current, sendDays: event.target.checked ? [...current.sendDays, Number(day)].sort() : current.sendDays.filter((value) => value !== Number(day)) }))} /><span>{label}</span></label>)}</div><div className="v42-hours"><label className="v15-field"><span>De</span><input type="time" required value={editorDraft.sendStart} onChange={(event) => setEditorDraft((current) => current && ({ ...current, sendStart: event.target.value }))} /></label><label className="v15-field"><span>À</span><input type="time" required value={editorDraft.sendEnd} onChange={(event) => setEditorDraft((current) => current && ({ ...current, sendEnd: event.target.value }))} /></label><label className="v15-field timezone-field"><span>Fuseau horaire</span><input required value={editorDraft.timezone} onChange={(event) => setEditorDraft((current) => current && ({ ...current, timezone: event.target.value }))} /></label></div><label className="v42-random"><input type="checkbox" checked={editorDraft.randomizeSendTimes} onChange={(event) => setEditorDraft((current) => current && ({ ...current, randomizeSendTimes: event.target.checked }))} /> Répartir les envois à des horaires variables dans cette plage</label></div>
                </div>
              </> : null}

              {editorStep === 2 ? <section className="delivery-setup">
                <div className="v15-copy"><h3>Suivi TrulyInbox</h3><p>{editorDraft.email}</p></div>
                {editing?.stopPending ? <label className="v15-check win-alert">
                  <input type="checkbox" checked={editorDraft.stopped} onChange={e=>setEditorDraft({...editorDraft,stopped:e.target.checked})}/>
                  <span>J’ai vérifié que le préchauffage est arrêté chez {previous} pour cette adresse.</span>
                </label> : null}
                {editorDraft.role === "test_inbox" ? <p>Une boîte de réception de test ne nécessite pas de suivi TrulyInbox.</p> :
                  <div className="v15-panel">
                    <label className="v15-check">
                      <input type="checkbox" checked={tracking} onChange={e=>setEditorDraft({...editorDraft,tracking:e.target.checked})}/>
                      <span>Suivre cette adresse dans Prospection 95</span>
                    </label>
                    {tracking ? <label className="v15-field"><span>État déclaré dans TrulyInbox</span>
                      <select value={editorDraft.status} onChange={e=>setEditorDraft({...editorDraft,status:e.target.value as TrulyStatus})}>
                        {Object.entries(trulyStatuses).map(([id,label])=><option key={id} value={id}>{label}</option>)}
                      </select>
                    </label> : null}
                    <p>Le suivi permet de saisir les relevés dans Délivrabilité. La connexion et le préchauffage se gèrent directement chez TrulyInbox. Modifier ce suivi ne change ni les envois ni le préchauffage.</p>
                    <a className="win-link" href="https://my.trulyinbox.com/" target="_blank" rel="noopener noreferrer">Ouvrir TrulyInbox</a>
                  </div>}
              </section> : null}

              <div className="v16-actionbar v16-wizard-actions"><button className="win-button" type="button" onClick={() => editorStep ? setEditorStep(editorStep - 1) : closeEditor()}>{editorStep ? "← Précédent" : "Annuler"}</button><button className="win-button primary" type="submit" disabled={editorSaving}>{editorStep === mailSetupSteps.length - 1 ? (editorSaving ? "Enregistrement…" : editing ? "Enregistrer les modifications" : "Chiffrer et enregistrer") : "Continuer →"}</button></div>
            </section>
          </div>
        </form>
      ) : null}
      {!editorId ? <div className="account-list v16-account-list">
        {accounts.map((account) => {
          const state = accountState(account);
          const tracked = account.deliveryMode === "trulyinbox";
          const score = account.deliverabilityScore ?? account.lastScoredDeliverability?.score ?? null;
          const historical = account.deliverabilityScore == null && score !== null;
          const scoreAt = historical ? account.lastScoredDeliverability?.at : account.deliverabilityAssessedAt;
          return (
            <article className={`v19-account-entry ${verifiedFlashId === account.id ? "verification-success" : ""}`} key={account.id}>
              <div className="v16-account-row">
                <div className="sender-avatar">✉</div>
                <div className="sender-identity">
                  <strong>{account.email}</strong>
                  <div className="v14-account-summary"><span className={`v14-tag ${state.className}`}>{state.label}</span><small>{mailProviders[account.provider].name} · {roleLabel(account)}</small></div>
                  {account.role!=="test_inbox" ? <>
                    <button className="v15-steplink delivery-link" type="button" onClick={()=>openEditor(account,2)}>
                      TrulyInbox · {tracked ? trulyStatuses[account.trulyStatus] : "Suivi désactivé"}
                    </button>
                    {account.stopPending ? <small>Arrêt à confirmer chez {account.stopPending==="bobwork" ? "BobWork" : "TrulyInbox"}</small> : null}
                    <div className="v42-account-quota"><strong>{account.dailyLimit} emails/jour max.</strong><small>{scheduleLabel(account)}</small><small>Budget appliqué · {account.effectiveDailyLimit ?? account.dailyLimit} emails/jour</small></div>
                  </> : null}
                </div>
                <div className="v19-overview">
                  <div className="v19-score-label">Indice de délivrabilité</div>
                  <strong className={`v19-score ${score === null ? "unknown" : "has-score"}`}>{score === null ? (account.deliverabilityDecisions?.length?"Non chiffré":"Non évalué") : `${score}/100`}</strong>
                  <small>{historical?"Dernier indice chiffré · historique":score === null ? (account.deliverabilityDecisions?.length?"Dernière analyse sans indice chiffré":"Aucun indice IA disponible") : "Estimation IA · données réelles"}</small>
                  {scoreAt ? <small>{score===null?"Analyse":"Indice"} du {new Date(scoreAt).toLocaleString("fr-FR",{timeZone:"Europe/Paris"})}</small> : null}
                  {historical?<small>Dernières décisions sans nouvelle note.</small>:null}
                </div>
                <div className="v16-account-actions">
                  {account.hasCredential && (!account.smtpVerifiedAt || !account.imapVerifiedAt || account.status==="error") ?
                    <button className="win-button primary" type="button" disabled={!!busyId} onClick={()=>void test(account.id)}>Tester la connexion</button> : null}
                  {account.role !== "test_inbox" ? <button className="win-button" type="button" onClick={()=>onOpenDeliverability(account.id)}>Voir les relevés</button> : null}
                  <details className="v16-more"><summary title="Autres actions" aria-label="Autres actions">⋯</summary><div><button className="win-button" type="button" onClick={() => openEditor(account)}>Modifier</button><button className="win-button danger" type="button" onClick={async () => { if (!window.confirm(`Supprimer ${account.email} ? Pense à arrêter tout préchauffage chez le fournisseur.`)) return; try { await api.deleteMailAccount(account.id); await onMutated(); } catch { setMessageTone("error"); setMessage("Suppression impossible. Recharge les comptes."); } }}>Supprimer</button></div></details>
                </div>
              </div>
              <details className="v19-account-details">
                <summary>Connexion, tests et décisions</summary>
                <div className="v19-details-body v20-details-body">
                  <div><b>Coffre privé</b><span>{account.hasCredential ? "Clé enregistrée" : "À configurer"}</span></div>
                  <div><b>SMTP</b><span className={account.smtpVerifiedAt ? "verified-value" : ""}>{account.smtpVerifiedAt ? `✓ Vérifié ${new Date(account.smtpVerifiedAt).toLocaleDateString("fr-FR")}` : "Non vérifié"}</span></div>
                  <div><b>IMAP</b><span className={account.imapVerifiedAt ? "verified-value" : ""}>{account.imapVerifiedAt ? `✓ Vérifié ${new Date(account.imapVerifiedAt).toLocaleDateString("fr-FR")}` : "Non vérifié"}</span></div>
                  <section className="verifier-results"><strong>Décisions de délivrabilité</strong>{account.deliverabilityDecisions?.length ? account.deliverabilityDecisions.map((decision,index) => <article className="reply-thread-message" key={decision.id}><b>{index===0 ? "Décision actuelle · " : ""}{{maintain:"Maintenir",reduce:"Réduire",suspend:"Suspendre",increase:"Augmenter progressivement"}[decision.action] || decision.action} · {decision.limit} emails/jour</b><small>{new Date(decision.at).toLocaleString("fr-FR",{timeZone:"Europe/Paris"})}{decision.score == null ? " · indice non évalué" : ` · estimation ${decision.score}/100`}</small><p>{decision.rationale}</p><small>Sources : {decision.evidence.map(e => e.kind === "bobwork" ? "BobWork" : e.kind === "diagnostic" ? "Test externe" : "SMTP").filter((s,i,a) => a.indexOf(s)===i).join(", ") || "Aucune observation disponible"}</small></article>) : <p>Aucune décision IA enregistrée. Le plafond utilisateur reste appliqué.</p>}</section>
                  <section className="verifier-results"><strong>Résultats des vérificateurs</strong>{account.verifierResults.length ? <div>{account.verifierResults.map((result, index) => <span className={`verifier-result ${result.status || result.overallState}`} key={`${result.provider}-${result.dimension}-${index}`}><b>{result.provider}</b><em>{result.dimension || result.overallState}</em><small>{result.status || result.overallState}{result.value ? ` · ${result.value}` : ""}</small></span>)}</div> : <p>Aucun résultat réel enregistré pour cette adresse. Les prochains diagnostics apparaîtront ici.</p>}</section>
                  <button className="win-button gmail-connection-test" type="button" disabled={busyId === account.id || !account.hasCredential} onClick={() => void test(account.id)}>{busyId === account.id ? "Vérification…" : "Tester maintenant SMTP / IMAP"}</button>
                  {account.role!=="test_inbox" ? <form className="gmail-test-send" onSubmit={(event) => void sendTestEmail(event, account)}>
                    <label><span>Envoyer un email test à</span><input name="recipient" type="email" required placeholder="adresse@exemple.com" autoComplete="email" /></label>
                    <button className="win-button primary" disabled={busyId === account.id || !account.hasCredential}>{busyId === account.id ? "Envoi…" : "Envoyer le test"}</button>
                    <small>Envoi diagnostic unique, indépendant des campagnes.</small>
                  </form> : null}
                </div>
              </details>
            </article>
          );
        })}
        {!accounts.length ? <div className="v53-sender-empty">Aucune adresse. Ajoute un compte pour commencer.</div> : null}
      </div> : null}
    </div>
  );
}

function DeliverabilityPanel({ providers, accounts, onMutated, initialAccount }: { initialAccount?:string; providers: DeliverabilityProvider[]; accounts: MailAccount[]; onMutated: () => Promise<void> }) {
  const [providerForm, setProviderForm] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [providerBusyId, setProviderBusyId] = useState<string | null>(null);

  function providerUsageLabel(lastUsedAt: string | null): string {
    if (!lastUsedAt) return "Pas encore utilisé par l’agent";
    const date = new Date(lastUsedAt);
    if (!Number.isFinite(date.getTime())) return "Date inconnue";
    return `Dernière utilisation : ${date.toLocaleString("fr-FR")}`;
  }

  async function toggleProvider(provider: DeliverabilityProvider, enabled: boolean) {
    setProviderBusyId(provider.id);
    setMessage(null);
    try {
      await api.saveProvider({ enabled }, provider.id);
      await onMutated();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "État du vérificateur non enregistré");
    } finally {
      setProviderBusyId(null);
    }
  }

  async function saveProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    try {
      await api.saveProvider({ name: data.get("name"), url: data.get("url"), capability: data.get("capability"), needsTestEmail: data.get("needsTestEmail") === "on", enabled: true, quotaScope: "unknown", quotaConfidence: "unknown" });
      form.reset();
      setProviderForm(false);
      await onMutated();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Prestataire non enregistré");
    }
  }

  return (
    <div className="settings-panel">
      <DeliveryPanel accounts={accounts} initialAccount={initialAccount} onMutated={onMutated} />
      <details className="advanced-diagnostics">
      <summary>Boîtes de test et vérificateurs complémentaires</summary>
      {message ? <div className="win-alert info" role="status">{message}</div> : null}
      <div className="deliverability-grid receivers-only">
        <fieldset className="win-group">
          <legend>Boîtes réceptrices</legend>
          {accounts.filter((account) => account.role === "test_inbox").map((account) => <div className="receiver-row" key={account.id}><strong>{account.email}</strong><span>{account.imapVerifiedAt ? "IMAP vérifié" : "Accès non vérifié"}</span></div>)}
          {!accounts.some((account) => account.role === "test_inbox") ? <p>Aucune boîte de test configurée.</p> : null}
        </fieldset>
      </div>
      <section className="verifier-section">
        <div className="verifier-section-heading"><div><h3>Vérificateurs de délivrabilité</h3><p>Ces diagnostics restent indépendants des mesures de préchauffage.</p></div></div>
        <div className="provider-list v19-provider-list">
          {providers.map((provider) => (
            <article className="v19-provider-item" key={provider.id}>
              <label className="v19-provider-select">
                <input type="checkbox" checked={provider.enabled} disabled={providerBusyId === provider.id} onChange={(event) => void toggleProvider(provider, event.target.checked)} />
                <span><strong>{provider.name}</strong><small>{providerUsageLabel(provider.lastUsedAt)}</small></span>
              </label>
              <span className="v19-provider-description">{provider.capability}</span>
              <a className="v19-provider-link" href={provider.url} target="_blank" rel="noopener noreferrer" aria-label={`Site de ${provider.name}`}>↗</a>
              {!provider.builtIn ? <button className="v19-remove-provider" type="button" title={`Retirer ${provider.name}`} onClick={async () => { if (!window.confirm(`Supprimer ${provider.name} ?`)) return; await api.deleteProvider(provider.id); await onMutated(); }}>×</button> : null}
            </article>
          ))}
          {!providers.length ? <div className="empty-state"><strong>Aucun vérificateur</strong><span>Le catalogue V53 doit être initialisé dans Neon.</span></div> : null}
        </div>
        <details className="v19-add-provider" open={providerForm} onToggle={(event) => setProviderForm(event.currentTarget.open)}>
          <summary>+ Ajouter un autre vérificateur</summary>
          {providerForm ? (
        <form className="provider-form win-group" onSubmit={(event) => void saveProvider(event)}><legend>Nouveau vérificateur</legend><label className="field"><span>Nom</span><input name="name" required /></label><label className="field"><span>URL</span><input name="url" type="url" required /></label><label className="field"><span>Capacité</span><select name="capability"><option value="content">Contenu / antispam</option><option value="placement">Placement</option><option value="authentication">SPF / DKIM / DMARC</option><option value="reputation">Réputation</option></select></label><label className="check-field"><input name="needsTestEmail" type="checkbox" /> Nécessite un email de diagnostic</label><div className="dialog-actions"><button className="win-button" type="button" onClick={() => setProviderForm(false)}>Annuler</button><button className="win-button primary">Ajouter</button></div></form>
          ) : null}
        </details>
      </section>
      </details>
    </div>
  );
}

function ProspectsPanel({ prospects, onMutated }: { prospects: Prospect[]; onMutated: () => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [importPayload, setImportPayload] = useState<Record<string, unknown> | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const visible = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase("fr");
    return prospects.filter((prospect) => {
      if (filter === "excluded" && !prospect.excluded) return false;
      if (filter === "contacted" && !prospect.alreadyContacted) return false;
      if (filter === "new" && (prospect.alreadyContacted || prospect.excluded)) return false;
      return !normalized || [prospect.name, prospect.email, prospect.contactRaw, prospect.campaignName].filter(Boolean).join(" ").toLocaleLowerCase("fr").includes(normalized);
    });
  }, [filter, prospects, query]);

  async function previewFile(file: File) {
    const text = await file.text();
    const payload = { format: file.name.toLowerCase().endsWith(".csv") ? "csv" : "json", filename: file.name, content: text };
    setImportPayload(payload);
    setPreview(await api.previewImport(payload));
  }

  async function previewBrowserStorage() {
    const values: Record<string, unknown> = {};
    for (const key of storageKeys) {
      const value = localStorage.getItem(key);
      if (value === null) continue;
      try { values[key] = JSON.parse(value); } catch { values[key] = value; }
    }
    const payload = { format: "v53-local-storage", data: values };
    setImportPayload(payload);
    setPreview(await api.previewImport(payload));
  }

  async function commitImport() {
    if (!importPayload || !preview || !window.confirm("Importer ces données ? Toutes les campagnes importées resteront inactives et aucun envoi ne sera créé.")) return;
    const result = await api.commitImport(importPayload);
    setMessage(`${result.imported} ligne(s) importée(s). Aucune expédition activée.`);
    setPreview(null);
    setImportPayload(null);
    if (fileRef.current) fileRef.current.value = "";
    await onMutated();
  }

  async function exportBackup() {
    const data = await api.exportData();
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `prospection95-backup-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="settings-panel">
      <div className="panel-heading"><div><h2>Répertoire des prospects</h2><p>Historique transversal, anti-recontact et exclusions explicites.</p></div>{filter !== "blacklist" ? <span className="panel-stamp">{prospects.length} CONTACTS</span> : null}</div>
      <div className="toolbar"><label className="search-box"><span>⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} maxLength={500} placeholder={filter === "blacklist" ? "Email, domaine, motif…" : "Nom, email, campagne…"} /></label><select aria-label="Filtrer les prospects" value={filter} onChange={(event) => setFilter(event.target.value)}><option value="all">Tous</option><option value="new">Jamais contactés</option><option value="contacted">Déjà contactés</option><option value="excluded">Ne pas contacter</option><option value="blacklist">Blacklist</option></select></div>
      {filter === "blacklist" ? <BlacklistTable key={query.trim()} query={query.trim()} /> : <div className="directory-table-wrap"><table className="directory-table"><thead><tr><th>Prospect</th><th>Campagne</th><th>Situation</th><th>Étape</th><th>Dernier envoi</th></tr></thead><tbody>{visible.map((prospect) => <tr key={prospect.id}><td><strong>{prospect.name}</strong><small>{prospect.email || prospect.contactRaw || "—"}</small></td><td>{prospect.campaignName || "—"}</td><td>{prospect.excluded ? <span className="directory-tag danger">Ne pas contacter</span> : prospect.alreadyContacted ? <span className="directory-tag contacted">Déjà contacté</span> : <span className="directory-tag">Nouveau</span>}</td><td>{prospect.step || "—"}</td><td>{prospect.lastSentAt ? new Date(prospect.lastSentAt).toLocaleString("fr-FR") : "—"}</td></tr>)}</tbody></table>{!visible.length ? <div className="empty-state"><span>Aucun prospect pour ces filtres.</span></div> : null}</div>}
      <section className="migration-panel win-group">
        <legend>Sauvegarde et migration V53</legend>
        <p>Le CSV ou l’export local est envoyé à l’API pour prévisualisation. Les données ne sont jamais ajoutées au bundle public.</p>
        <div className="migration-actions"><label className="win-button file-button">Choisir un CSV / JSON<input ref={fileRef} type="file" accept=".csv,.json,text/csv,application/json" onChange={(event) => { const file = event.target.files?.[0]; if (file) void previewFile(file).catch((error) => setMessage(error instanceof Error ? error.message : "Prévisualisation impossible")); }} /></label><button className="win-button" onClick={() => void previewBrowserStorage().catch((error) => setMessage(error instanceof Error ? error.message : "Lecture impossible"))}>Analyser ce navigateur</button><button className="win-button" onClick={() => void exportBackup().catch((error) => setMessage(error instanceof Error ? error.message : "Export impossible"))}>Exporter Neon</button></div>
        {preview ? <div className="import-preview"><h3>Prévisualisation</h3><dl><div><dt>Lignes</dt><dd>{preview.rows}</dd></div><div><dt>Campagnes</dt><dd>{preview.campaigns}</dd></div><div><dt>Emails valides</dt><dd>{preview.validEmails}</dd></div><div><dt>Contacts non adressables</dt><dd>{preview.nonEmailContacts}</dd></div><div><dt>Exclusions</dt><dd>{preview.exclusions}</dd></div><div><dt>Déjà contactés</dt><dd>{preview.alreadyContacted}</dd></div><div><dt>Doublons</dt><dd>{preview.duplicates}</dd></div></dl>{preview.warnings.length ? <ul>{preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul> : null}<div className="win-alert info">Toutes les campagnes importées seront inactives. Les statuts historiques ne constituent pas des confirmations SMTP.</div><button className="win-button primary" onClick={() => void commitImport()}>Confirmer l’import contrôlé</button></div> : null}
        {message ? <div className="win-alert info" role="status">{message}</div> : null}
      </section>
    </div>
  );
}

const tabs: Array<{ id: SettingsTab; label: string }> = [
  { id: "instructions", label: "Instructions générales" },
  { id: "accounts", label: "Comptes mail" },
  { id: "deliverability", label: "Délivrabilité" },
  { id: "prospects", label: "Prospects" },
];

export function SettingsView({ settings, accounts, providers, attachments, prospects, onMutated }: SettingsViewProps) {
  const [initialAccount,setInitialAccount]=useState<string>();
  const [tab, setTab] = useState<SettingsTab>("accounts");
  return (
    <section className="view-stack" aria-labelledby="settings-title">
      <div className="settings-window settings-layout">
        <header className="win-titlebar settings-top"><strong id="settings-title">⚙ Panneau de configuration</strong></header>
        <nav className="settings-tabs" aria-label="Sections des paramètres">{tabs.map((item) => <button key={item.id} className={`settings-tab ${tab === item.id ? "active" : ""}`} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>
        <div className="settings-body">
          {tab === "instructions" ? <InstructionsPanel settings={settings} attachments={attachments} onMutated={onMutated} /> : null}
          {tab === "accounts" ? <MailPanel accounts={accounts} vaultConfigured={settings.vaultConfigured} onMutated={onMutated} onOpenDeliverability={id=>{setInitialAccount(id);setTab("deliverability");}} /> : null}
          {tab === "deliverability" ? <DeliverabilityPanel initialAccount={initialAccount} providers={providers} accounts={accounts} onMutated={onMutated} /> : null}
          {tab === "prospects" ? <ProspectsPanel prospects={prospects} onMutated={onMutated} /> : null}
        </div>
      </div>
    </section>
  );
}
