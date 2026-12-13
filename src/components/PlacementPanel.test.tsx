import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GmailAccount, PlacementDashboard } from "../types";
import { PlacementPanel } from "./PlacementPanel";

const api = vi.hoisted(() => ({
  placement: vi.fn(), requestPlacement: vi.fn(), setPlacementAutomation: vi.fn(), setPlacementTarget: vi.fn(),
}));
vi.mock("../lib/api", () => ({ api }));

const account = {
  id: "00000000-0000-4000-8000-000000000001", email: "sender@example.test", status: "active",
  role: "sender", hasCredential: true, pausedAt: null,
} as GmailAccount;
const data: PlacementDashboard = {
  enabled: true,
  services: [{
    code: "email_spam_tester", name: "Email Spam Tester", priority: 10, publishes_results: true,
    daily_test_budget: 20, automatic_enabled: false, create_blocked_until: null, read_blocked_until: null,
    last_error_code: null, last_available_count: null, last_available_at: null,
  }],
  summary: [],
  tests: [],
  cadence: [{
    account_id: account.id, service: "email_spam_tester", owner_target: null, target_per_week: 3,
    adjusted_until: null, adjustment_reason: null, due_on: "2026-12-13", next_action_at: null, state: "scheduled",
  }],
};

beforeEach(() => {
  vi.resetAllMocks();
  api.placement.mockResolvedValue(data);
  api.requestPlacement.mockResolvedValue({ id: "fixture" });
  api.setPlacementAutomation.mockResolvedValue({});
});
afterEach(cleanup);

describe("placement consent", () => {
  it("requests one diagnostic only after checking the disclosure for that test", async () => {
    render(<PlacementPanel accounts={[account]} />);
    const request = await screen.findByRole("button", { name: "Planifier un test" });
    expect(request).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Autoriser GMass à publier/));
    expect(request).toBeEnabled();
    fireEvent.click(request);
    await waitFor(() => expect(api.requestPlacement).toHaveBeenCalledOnce());
    expect(api.requestPlacement).toHaveBeenCalledWith(expect.objectContaining({
      accountId: account.id, service: "email_spam_tester", publicResultsAccepted: true,
    }));
    expect(api.setPlacementAutomation).not.toHaveBeenCalled();
  });

  it("requires a separate disclosure to authorize recurring agent tests", async () => {
    render(<PlacementPanel accounts={[account]} />);
    const summary = await screen.findByText(/Tests récurrents · désactivés/);
    fireEvent.click(summary);
    const authorize = screen.getByRole("button", { name: "Autoriser la planification" });
    fireEvent.click(screen.getByLabelText(/Autoriser GMass à publier/));
    expect(authorize).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Autoriser cette publication pour les prochains tests/));
    fireEvent.click(authorize);
    await waitFor(() => expect(api.setPlacementAutomation).toHaveBeenCalledExactlyOnceWith("email_spam_tester", true, true));
    expect(api.requestPlacement).not.toHaveBeenCalled();
  });

  it("saves a rate only for the selected account and provider", async () => {
    render(<PlacementPanel accounts={[account]} />);
    const target = await screen.findByLabelText("Tests par semaine pour ce compte");
    const save = screen.getByRole("button", { name: "Enregistrer la fréquence" });
    expect(target).toHaveValue("");
    expect(save).toBeDisabled();
    fireEvent.change(target, { target: { value: "5" } });
    fireEvent.click(save);
    await waitFor(() => expect(api.setPlacementTarget).toHaveBeenCalledExactlyOnceWith("email_spam_tester", account.id, 5));
    expect(api.requestPlacement).not.toHaveBeenCalled();
  });
});

it("separates histories without enabling a test or counting duplicate manual readings",async()=>{
  const reading={account_id:account.id,day:"2026-12-10",delivered:null,bounced:null};
  api.placement.mockResolvedValue({...data,readings:[
    {...reading,source:"manual",sent:12,spam:3},{...reading,source:"api",sent:10,spam:2},
    {...reading,source:"manual",account_id:"other",sent:50,spam:5},
  ]});
  render(<PlacementPanel accounts={[{...account,deliveryMode:"off"}]}/>);
  await screen.findByText("Aucun placement mesuré sur cette période.");
  expect(screen.queryByText("Planifier un test")).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Historique du service"),{target:{value:"trulyinbox"}});
  expect(screen.getByText(/2 spams détectés sur 10 envois/)).toBeInTheDocument();
  expect(screen.queryByText("Ajouter un relevé manuel")).not.toBeInTheDocument();
  expect(api.requestPlacement).not.toHaveBeenCalled();
});

it("compares measurements on their own denominators without mixing mailboxes", async () => {
  const at=new Date(Date.now()-86400000).toISOString();
  api.placement.mockResolvedValue({...data,
    tests:[{id:"check",account_id:account.id,service:"email_spam_tester",started_at:at,requested_at:at,status:"complete",spam:6,classified:28}],
    readings:[{account_id:account.id,day:at.slice(0,10),source:"manual",sent:10,spam:1}],
  });
  render(<PlacementPanel accounts={[{...account,bobworkHistory:[{at,spamRate7d:20,sent7d:65,errors7d:0}]}]}/>);
  fireEvent.click(await screen.findByText("Comparer les relevés par date"));
  const row=screen.getByText("6 / 28").closest("tr");
  expect(row).toHaveTextContent("20 % · 65 envois");
  expect(row).toHaveTextContent("1 / 10 · manuel");
  expect(api.requestPlacement).not.toHaveBeenCalled();
});

it("keeps dashboard snapshots out of the daily denominator and separates unknowns from zero", async () => {
  api.placement.mockResolvedValue({...data,kernelReports:[
    {account_id:account.id,id:"fixture1",source:"kernel",state:"observed",period:"7d",at:"2026-12-10",metrics:{sent:123,spam:0}},
    {account_id:"other",id:"fixture2",source:"manual",state:"observed",period:"30d",at:"2026-12-09",metrics:{sent:456}},
  ]});
  render(<PlacementPanel accounts={[{...account,deliveryMode:"trulyinbox",kernelProfile:"example-fixture"}]}/>);
  expect(await screen.findByText(/Envois 123 · Spams détectés 0/)).toBeInTheDocument();
  expect(screen.queryByText(/Envois 456/)).not.toBeInTheDocument();
  expect(screen.getByText(/Aucun envoi mesuré/)).toBeInTheDocument();
});
