import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { antigravityQuotaBindingStatus } from "./AntigravityDesktopQuotaSettings.logic";

/** CLI instance chosen explicitly in the binding dialog. */
const instanceId = ProviderInstanceId.make("antigravity_work");
/** Synthetic account data for confirming attribution without accessing real credentials. */
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("antigravity"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  checkedAt: "2026-11-30T00:00:00.000Z",
  auth: { status: "authenticated", email: "work@example.test" },
  models: [],
  slashCommands: [],
  skills: [],
};
/** Synthetic desktop snapshot of the account currently open in the client. */
const source: UsageLimitSourceSnapshot = {
  id: UsageLimitSourceId.make("antigravity-desktop"),
  kind: "antigravity-desktop",
  label: "Antigravity desktop",
  checkedAt: "2026-11-30T00:00:00.000Z",
  accounts: [],
  nativeAccountEmail: "work@example.test",
};

describe("antigravityQuotaBindingStatus", () => {
  it("requires an explicit binding and invalidates changed or unavailable accounts", () => {
    const binding = { providerInstanceId: instanceId, email: "WORK@example.test" };
    expect(antigravityQuotaBindingStatus(undefined, source, [provider])).toBe("unbound");
    expect(antigravityQuotaBindingStatus(binding, source, [provider])).toBe("bound");
    expect(
      antigravityQuotaBindingStatus(
        binding,
        { ...source, nativeAccountEmail: "personal@example.test" },
        [provider],
      ),
    ).toBe("account-changed");
    expect(antigravityQuotaBindingStatus(binding, undefined, [provider])).toBe("unverified");
    expect(
      antigravityQuotaBindingStatus(binding, { ...source, error: "Unavailable" }, [provider]),
    ).toBe("unverified");
    expect(antigravityQuotaBindingStatus(binding, source, [])).toBe("instance-missing");
    expect(antigravityQuotaBindingStatus(binding, source, [{ ...provider, enabled: false }])).toBe(
      "instance-missing",
    );
    expect(
      antigravityQuotaBindingStatus(binding, source, [
        { ...provider, auth: { status: "unauthenticated", email: "work@example.test" } },
      ]),
    ).toBe("instance-missing");
    expect(
      antigravityQuotaBindingStatus(binding, source, [
        { ...provider, auth: { status: "authenticated", email: "personal@example.test" } },
      ]),
    ).toBe("instance-account-mismatch");
    expect(
      antigravityQuotaBindingStatus(binding, source, [
        { ...provider, auth: { status: "authenticated" } },
      ]),
    ).toBe("bound");
  });
});
