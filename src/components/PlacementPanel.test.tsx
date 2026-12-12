import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GmailAccount, PlacementDashboard } from "../types";
import { PlacementPanel } from "./PlacementPanel";

const api = vi.hoisted(() => ({ placement: vi.fn(), requestPlacement: vi.fn(), setPlacementAutomation: vi.fn() }));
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
    const summary = await screen.findByText(/Planification par l’agent/);
    fireEvent.click(summary);
    const authorize = screen.getByRole("button", { name: "Autoriser la planification" });
    fireEvent.click(screen.getByLabelText(/Autoriser GMass à publier/));
    expect(authorize).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Autoriser cette publication pour les prochains tests/));
    fireEvent.click(authorize);
    await waitFor(() => expect(api.setPlacementAutomation).toHaveBeenCalledExactlyOnceWith("email_spam_tester", true, true));
    expect(api.requestPlacement).not.toHaveBeenCalled();
  });
});
