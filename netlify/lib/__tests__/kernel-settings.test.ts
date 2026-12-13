import { describe, it, expect } from "vitest";
import { kernelSchema, kernelSettings } from "../kernel-settings.mts";
import { kernelProfileName, kernelPrompt } from "../../../src/lib/truly-kernel";

const profile = "fixture_12_demo";
const old = { kernel_profile_id: profile, kernel_until: "2099-12-31", kernel_binding: "old" };
const manual = kernelSchema.parse({ profile, authorizedUntil: null });
const active = { ...manual, exceptionConfirmed: true, authorizedUntil: old.kernel_until };

describe("TrulyInbox manual profile", () => {
  it("copies only an isolated setup or an explicitly linked profile", () => {
    const prompt = kernelPrompt("USER@example.test");
    expect(prompt).toContain("user@example.test");
    expect(prompt).toContain("Kernel-TrulyInbox");
    expect(prompt).toContain("manage_profiles create");
    expect(prompt).toContain("user_at_example.test");
    expect(kernelProfileName(" USER+tag@example.test ")).toBe("user_2b_tag_at_example.test");
    expect(prompt).not.toContain("à coller dans Prospection 95");
    expect(prompt).toContain("create_live_view");
    expect(prompt).toContain("save_profile_changes=true");
    expect(prompt).toContain("Attends que je confirme");
    expect(kernelPrompt("user@example.test", profile)).toContain(profile);
    expect(kernelPrompt("user@example.test", "https://secret.test/token")).not.toContain("secret.test");
  });
  it.each([null, profile])("opens the login page before sharing control (%s)", (existing) => {
    const prompt = kernelPrompt("user@example.test", existing);
    const steps = [
      "manage_browsers create,",
      'start_url="https://my.trulyinbox.com/login"',
      "page.bringToFront()",
      "page.url()",
      "create_live_view",
      "Attends que je confirme",
      "manage_browsers delete",
    ];
    let last = -1;
    for (const step of steps) {
      expect(prompt.indexOf(step)).toBeGreaterThan(last);
      last = prompt.indexOf(step);
    }
    expect(prompt).not.toContain("à ouvrir moi-même");
  });
  it.each(["https://example.test/secret", "ti_ws_fixture", "sk-proj-0000", "plain string", "session=cookie"])(
    "rejects links, tokens and secrets (%s)",
    (value) => {
      expect(kernelSchema.safeParse({ ...manual, profile: value }).success).toBe(false);
    },
  );
  it("keeps a manual profile private until explicit time-limited permission", () => {
    expect(kernelSettings(manual, undefined, "trulyinbox", false, false)).toMatchObject({ profile, until: null });
    for (const input of [
      { ...active, exceptionConfirmed: false },
      { ...active, authorizedUntil: "2020-01-01" },
      { ...active, profile: null },
    ]) {
      expect(() => kernelSettings(input, old, "trulyinbox", false, false)).toThrow();
    }
    expect(() => kernelSettings(active, old, "trulyinbox", false, true)).toThrow();
    expect(kernelSettings(active, old, "trulyinbox", false, false).binding).toBe("old");
    expect(kernelSettings({ ...active, reconnected: true }, old, "trulyinbox", false, false).binding).not.toBe(
      "old",
    );
  });
  it("revokes collection on mode, API or identity changes", () => {
    expect(kernelSettings(undefined, old, "off", false, false).until).toBeNull();
    expect(kernelSettings(undefined, old, "trulyinbox", false, true).until).toBeNull();
    expect(kernelSettings(undefined, old, "email_spam_tester", true, false)).toEqual({
      profile: null,
      until: null,
      binding: null,
    });
  });
});
