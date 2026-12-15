import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings, BlacklistPage, MailAccount } from "../types";
import { SettingsView } from "./SettingsView";

const apiMocks = vi.hoisted(() => ({
  saveMailAccount: vi.fn(),
  testMailAccount: vi.fn(),
  sendMailTestEmail: vi.fn(),
  deleteMailAccount: vi.fn(),
  deliveryHistory: vi.fn(),
  blacklist: vi.fn(),
}));

vi.mock("../lib/api", () => ({ api: apiMocks }));

afterEach(cleanup);

const settings: AppSettings = {
  timezone: "Europe/Paris",
  outboundEnabled: true,
  vaultConfigured: true,
  emergencyStop: false,
  emergencyStopReason: null,
  generalWritingInstructions: "",
  defaultSendDays: [1, 2, 3, 4, 5],
  defaultSendStart: "08:00",
  defaultSendEnd: "18:00",
  version: 1,
};

const account: MailAccount = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "sender@example.com",
  displayName: "Sender",
  role: "sender",
  status: "active",
  hasCredential: true,
  dailyLimit: 10,
  warmupDailyLimit: null,
  sendDays: [1, 2, 3, 4, 5],
  sendStart: "08:00",
  sendEnd: "18:00",
  timezone: "Europe/Paris",
  randomizeSendTimes: true,
  progressiveRampEnabled: true,
  pausedAt: null,
  pauseSource: null,
  pauseReason: null,
  smtpVerifiedAt: "2026-10-23T10:00:00.000Z",
  imapVerifiedAt: "2026-10-23T10:00:00.000Z",
  lastSyncAt: null,
  lastErrorCode: null,
  provider: "gmail",
  deliveryMode: "off",
  trulyStatus: "unknown",
  verifierResults: [],
  verifierObservedAt: null,
  version: 3,
};

describe("SettingsView Gmail V53", () => {
  it("retains a genuine zero score rather than replacing it with an older estimate",()=>{
    render(<SettingsView settings={settings} accounts={[{...account,deliverabilityScore:0,lastScoredDeliverability:{score:75,at:"2026-11-03T06:00:00Z"}}]} providers={[]} attachments={[]} prospects={[]} onMutated={vi.fn()}/>);
    expect(screen.getByText("0/100")).toBeInTheDocument();expect(screen.queryByText("75/100")).not.toBeInTheDocument();
  });
  it("keeps the latest scored assessment visible as historical when the current decision has no score",()=>{
    render(<SettingsView settings={settings} accounts={[{...account,deliverabilityScore:null,
      lastScoredDeliverability:{score:75,at:"2026-11-03T06:00:00Z"},deliverabilityAssessedAt:"2026-11-05T06:00:00Z",
      deliveryMode:"off"}]} providers={[]} attachments={[]} prospects={[]} onMutated={vi.fn()}/>);
    expect(screen.getByText("75/100")).toBeInTheDocument();expect(screen.getByText("Dernier indice chiffré · historique")).toBeInTheDocument();
    expect(screen.getByText(/Indice du 03\/11\/2026/)).toBeInTheDocument();
    expect(screen.queryByText("99/100")).not.toBeInTheDocument();expect(screen.queryByText(/analyse IA à venir/)).not.toBeInTheDocument();
  });
  it("shows the justified AI index and applied budget instead of a presumed BobWork score", () => {
    render(<SettingsView settings={settings} accounts={[{...account,
      deliverabilityScore:75,effectiveDailyLimit:4,deliverabilityAssessedAt:"2026-10-31T12:00:00Z",
      deliverabilityDecisions:[{id:"decision",action:"reduce",limit:4,score:75,rationale:"Réduction justifiée par les observations SMTP",evidence:[{kind:"smtp",id:"observation"}],at:"2026-10-31T12:00:00Z"}]}]} providers={[]} attachments={[]} prospects={[]} onMutated={vi.fn()} />);
    expect(screen.getByText("75/100")).toBeInTheDocument();
    expect(screen.queryByText("99/100")).not.toBeInTheDocument();
    expect(screen.getByText("Budget appliqué · 4 emails/jour")).toBeInTheDocument();
    expect(screen.getByText("Réduction justifiée par les observations SMTP")).toBeInTheDocument();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.saveMailAccount.mockResolvedValue({ account: { id: account.id } });
  });

  it("offers a Gmail prompt with tracking off and only marks declared warm-up complete", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      render(<SettingsView settings={settings} accounts={[account]} providers={[]} attachments={[]} prospects={[]} onMutated={vi.fn()} />);
      fireEvent.click(screen.getByText("TrulyInbox · Suivi désactivé"));
      expect(screen.queryByText(/BobWork|boîte réceptrice/i)).toBeNull();
      expect(document.querySelectorAll(".v15-step.complete")).toHaveLength(2);
      fireEvent.click(screen.getByText("Copier le prompt"));
      await screen.findByText("✓ Prompt copié");
      const prompt = writeText.mock.calls[0][0];
      expect(prompt).toContain(account.email);
      expect(prompt).toContain("sender_at_example.com");
      expect(prompt).toContain(account.displayName);
      expect(prompt).toContain("connexion Google");
      expect(prompt).not.toContain("ovh.net");
      expect(screen.getByLabelText("État déclaré dans TrulyInbox")).toHaveValue("off");
      expect(apiMocks.saveMailAccount).not.toHaveBeenCalled();
      expect(document.querySelectorAll(".v15-step.complete")).toHaveLength(2);
      fireEvent.change(screen.getByLabelText("État déclaré dans TrulyInbox"), { target: { value: "active" } });
      expect(screen.getByLabelText(/Relevé quotidien par Kernel/)).not.toBeChecked();
      fireEvent.click(screen.getByLabelText(/Relevé quotidien par Kernel/));
      expect(document.querySelectorAll(".v15-step.complete")).toHaveLength(3);
      expect(document.querySelectorAll(".v16-progress-bars .complete")).toHaveLength(3);
      fireEvent.click(screen.getByText("Enregistrer les modifications"));
      await waitFor(() => expect(apiMocks.saveMailAccount).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryMode: "trulyinbox", trulyStatus: "active", kernelDaily: true }), account.id,
      ));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a single edit command and uses the guided V53 setup", async () => {
    const onMutated = vi.fn().mockResolvedValue(undefined);
    render(<SettingsView settings={settings} accounts={[account]} providers={[]} attachments={[]} prospects={[]} onMutated={onMutated} />);

    expect(screen.queryByRole("button", { name: "Modifier la configuration" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));

    expect(screen.getByRole("heading", { name: "Configurer sender@example.com" })).toBeInTheDocument();
    expect(screen.getByText("1. Messagerie")).toBeInTheDocument();
    expect(screen.getByText("2. Limites d’envoi")).toBeInTheDocument();
    expect(screen.getByText("3. TrulyInbox")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Continuer →" }));
    const wednesday = screen.getByLabelText("Mer");
    fireEvent.click(wednesday);
    fireEvent.click(screen.getByRole("button", { name: "Continuer →" }));
    expect(screen.getByLabelText("État déclaré dans TrulyInbox")).toHaveValue("off");
    fireEvent.change(screen.getByLabelText("État déclaré dans TrulyInbox"), {target:{value:"connected"}});
    fireEvent.click(screen.getByRole("button", { name: "Enregistrer les modifications" }));

    await waitFor(() => expect(apiMocks.saveMailAccount).toHaveBeenCalledWith(expect.objectContaining({ sendDays: [1, 2, 4, 5], dailyLimit: 10, deliveryMode:"trulyinbox", trulyStatus:"connected" }), account.id));
    expect(onMutated).toHaveBeenCalledOnce();
  });
});

describe("SettingsView blacklist", () => {
  const entry = {
    id: "excluded-contact", matchType: "email" as const, matchValue: "blocked@example.com",
    reason: "Demande de retrait", createdAt: "2026-10-29T09:00:00Z",
  };

  function openProspects() {
    render(<SettingsView settings={settings} accounts={[]} providers={[]} attachments={[]} prospects={[]} onMutated={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Prospects" }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.blacklist.mockResolvedValue({ entries: [entry], total: 1 });
  });

  it("loads the blacklist only when selected and shows contacts absent from prospects", async () => {
    openProspects();
    expect(apiMocks.blacklist).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Filtrer les prospects"), { target: { value: "blacklist" } });
    expect(await screen.findByText(entry.matchValue)).toBeInTheDocument();
    expect(screen.getAllByText(entry.matchValue)).toHaveLength(1);
    expect(screen.getByText(entry.reason)).toBeInTheDocument();
    expect(screen.getByText("Adresse email")).toBeInTheDocument();
    expect(apiMocks.blacklist).toHaveBeenCalledWith("", 1, expect.any(AbortSignal));
    fireEvent.change(screen.getByLabelText("Filtrer les prospects"), { target: { value: "excluded" } });
    expect(screen.queryByText(entry.matchValue)).not.toBeInTheDocument();
    expect(screen.getByText("Aucun prospect pour ces filtres.")).toBeInTheDocument();
  });

  it("paginates on the server and resets the page when searching", async () => {
    apiMocks.blacklist.mockResolvedValue({ entries: [entry], total: 51 });
    openProspects();
    fireEvent.change(screen.getByLabelText("Filtrer les prospects"), { target: { value: "blacklist" } });
    await screen.findByText(entry.matchValue);
    expect(screen.getByRole("button", { name: "Précédent" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Suivant" }));
    await waitFor(() => expect(apiMocks.blacklist).toHaveBeenLastCalledWith("", 2, expect.any(AbortSignal)));
    await screen.findByText("Page 2");
    expect(screen.getByRole("button", { name: "Suivant" })).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText("Email, domaine, motif…"), { target: { value: "example.com" } });
    await waitFor(() => expect(apiMocks.blacklist).toHaveBeenLastCalledWith("example.com", 1, expect.any(AbortSignal)));
    await screen.findByText("Page 1");
  });

  it("distinguishes domain exclusions and allows retrying a failed request", async () => {
    apiMocks.blacklist.mockRejectedValueOnce(new Error("Service indisponible"));
    apiMocks.blacklist.mockResolvedValue({ entries: [{ ...entry, matchType: "domain", matchValue: "example.org" }], total: 1 });
    openProspects();
    fireEvent.change(screen.getByLabelText("Filtrer les prospects"), { target: { value: "blacklist" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Service indisponible");
    fireEvent.click(screen.getByRole("button", { name: "Réessayer" }));
    expect(await screen.findByText("example.org")).toBeInTheDocument();
    expect(screen.getByText("Domaine entier")).toBeInTheDocument();
  });

  it("ignores stale search results and cancels requests when leaving the filter", async () => {
    let resolveOld!: (value: BlacklistPage) => void;
    apiMocks.blacklist.mockImplementationOnce(() => new Promise<BlacklistPage>((resolve) => { resolveOld = resolve; }));
    openProspects();
    fireEvent.change(screen.getByLabelText("Filtrer les prospects"), { target: { value: "blacklist" } });
    await waitFor(() => expect(apiMocks.blacklist).toHaveBeenCalledOnce());
    const oldSignal = apiMocks.blacklist.mock.calls[0][2] as AbortSignal;
    apiMocks.blacklist.mockResolvedValue({ entries: [], total: 0 });
    fireEvent.change(screen.getByPlaceholderText("Email, domaine, motif…"), { target: { value: "absent" } });
    expect(oldSignal.aborted).toBe(true);
    expect(await screen.findByText("Aucune entrée dans la blacklist pour ces filtres.")).toBeInTheDocument();
    resolveOld({ entries: [entry], total: 1 });
    await waitFor(() => expect(screen.queryByText(entry.matchValue)).not.toBeInTheDocument());
    const currentSignal = apiMocks.blacklist.mock.calls[1][2] as AbortSignal;
    fireEvent.change(screen.getByLabelText("Filtrer les prospects"), { target: { value: "all" } });
    expect(currentSignal.aborted).toBe(true);
  });
});

it("switches from Gmail to OVH without carrying a Google password into the Zimbra form", async () => {
  apiMocks.saveMailAccount.mockClear();
  render(<SettingsView settings={settings} accounts={[]} providers={[]} attachments={[]} prospects={[]} onMutated={vi.fn()} />);
  fireEvent.click(screen.getByText("+ Ajouter un compte"));
  fireEvent.change(screen.getByLabelText("Mot de passe d’application Google"), { target: { value: "demo password" } });
  fireEvent.change(screen.getByLabelText("Fournisseur"), { target: { value: "zimbra" } });
  expect(screen.queryByText("Gmail principal")).not.toBeInTheDocument();
  expect(screen.getByLabelText("Mot de passe Zimbra")).toHaveValue("");
  expect(screen.getByText(/smtp.mail.ovh.net/, {selector:"p"})).toHaveTextContent("imap.mail.ovh.net");
  fireEvent.change(screen.getByLabelText("Adresse mail"), {target:{value:"contact@example.invalid"}});
  fireEvent.change(screen.getByLabelText("Mot de passe Zimbra"), {target:{value:"another demo password"}});
  fireEvent.click(screen.getByText("Continuer →"));
  fireEvent.click(screen.getByText("Continuer →"));
  expect(screen.queryByText(/Boîte réceptrice/)).toBeNull();
  const prompt = screen.getByLabelText("Prompt pour Kernel") as HTMLTextAreaElement;
  for (const part of ["contact@example.invalid", "smtp.mail.ovh.net", "465", "imap.mail.ovh.net", "993", "Separate username", "Active", "https://my.trulyinbox.com/"]) {
    expect(prompt.value).toContain(part);
  }
  expect(prompt.value).not.toContain("demo password");
  fireEvent.click(screen.getByText("Copier les paramètres"));
  const manual = await screen.findByLabelText(/Copie automatique indisponible/) as HTMLTextAreaElement;
  expect(manual.value).toContain("SMTP · smtp.mail.ovh.net · 465 · SSL");
  expect(manual.value).not.toContain("demo password");
  expect(manual.selectionEnd).toBe(manual.value.length);
  expect(apiMocks.saveMailAccount).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Chiffrer et enregistrer"));
  await waitFor(()=>expect(apiMocks.saveMailAccount).toHaveBeenCalledWith(expect.objectContaining({
    provider:"zimbra",appPassword:"another demo password",deliveryMode:"trulyinbox",trulyStatus:"unknown",
  }),undefined));
});

it("keeps the active account and separates rolling stats, duplicate days and read-only archives", async () => {
  apiMocks.deliveryHistory.mockResolvedValue({
    readings:[{day:"2026-01-02",sent:10,spam:0,source:"api"},{day:"2026-01-02",sent:12,spam:8,source:"manual"}],
    reports:[{id:"r",period:"7d",state:"observed",source:"manual",at:"2026-01-02",metrics:{sent:150,health:0}}],
    tests:[{id:"test",service:"email_spam_tester",status:"complete",requested_at:"2026-01-01",spam:0,classified:5}],
    bobwork:[],changes:[],
  });
  const second = {...account,id:"two",email:"another@example.invalid",deliveryMode:"trulyinbox" as const};
  render(<SettingsView settings={settings} accounts={[account,second]} providers={[]} attachments={[]} prospects={[]} onMutated={vi.fn()}/>);
  fireEvent.click(screen.getAllByText("Voir les relevés")[1]);
  expect(await screen.findByText(/0 spams détectés sur 10 envois/)).toBeInTheDocument();
  expect(apiMocks.deliveryHistory).toHaveBeenCalledWith("two",30);
  expect(screen.getByText("Manuel · hors total")).toBeInTheDocument();
  expect(screen.getByText("150")).toBeInTheDocument();
  expect(screen.getByText("Email Spam Tester")).toBeInTheDocument();
  expect(screen.queryByText(/Kernel|Tester le placement|Clé API/)).not.toBeInTheDocument();
});

it("navigates with incomplete settings, preserves edits and checks the first invalid step only on save", () => {
  apiMocks.saveMailAccount.mockClear();
  render(<SettingsView settings={settings} accounts={[]} providers={[]} attachments={[]} prospects={[]} onMutated={vi.fn()} />);
  fireEvent.click(screen.getByText("+ Ajouter un compte"));
  fireEvent.click(screen.getByText("3. TrulyInbox"));
  expect(screen.getByLabelText("Prompt pour Kernel")).toBeInTheDocument();
  fireEvent.click(screen.getByText("2. Limites d’envoi"));
  fireEvent.change(screen.getByLabelText(/Plafond quotidien/), {target:{value:"-1"}});
  fireEvent.click(screen.getByText("Continuer →"));
  fireEvent.click(screen.getByText("Chiffrer et enregistrer"));
  expect(screen.getByText("Indique une adresse mail valide.")).toBeInTheDocument();
  fireEvent.click(screen.getByText("2. Limites d’envoi"));
  expect(screen.getByLabelText(/Plafond quotidien/)).toHaveValue(-1);
  expect(apiMocks.saveMailAccount).not.toHaveBeenCalled();
});

it("prepares OVH and IONOS setup without ever copying a mailbox password", () => {
  render(<SettingsView settings={settings} accounts={[]} providers={[]} attachments={[]} prospects={[]} onMutated={vi.fn()} />);
  fireEvent.click(screen.getByText("+ Ajouter un compte"));
  expect(screen.queryByText("Copier le prompt de création")).toBeNull();
  fireEvent.change(screen.getByLabelText("Fournisseur"), {target:{value:"zimbra"}});
  fireEvent.change(screen.getByLabelText("Adresse mail"), {target:{value:"demo@example.invalid"}});
  fireEvent.change(screen.getByLabelText("Nom d’expéditeur"), {target:{value:"Équipe démo"}});
  fireEvent.change(screen.getByLabelText("Mot de passe Zimbra"), {target:{value:"secret-test"}});
  const prompt = (screen.getByLabelText("Prompt pour Kernel") as HTMLTextAreaElement).value;
  for (const part of ["OVH-cloud","IONOS","DMARC","demo_at_example.invalid","Équipe démo","accord explicite","TrulyInbox"]) expect(prompt).toContain(part);
  expect(prompt).not.toContain("secret-test");
  fireEvent.click(screen.getByText("3. TrulyInbox"));
  expect((screen.getByLabelText("Prompt pour Kernel") as HTMLTextAreaElement).value).not.toContain("Vérifie les conditions d’utilisation");
  fireEvent.click(screen.getByText("1. Messagerie"));
  expect(screen.getByLabelText("Mot de passe Zimbra")).toHaveValue("secret-test");
});
