import type {
  AntigravityDesktopQuotaSettings,
  ServerProvider,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";

/** Checks the saved binding against the current desktop and CLI accounts.
 * @param binding (AntigravityDesktopQuotaSettings["binding"]) Confirmed instance/email; source {UsageLimitSourceSnapshot|undefined} is the snapshot; providers {readonly ServerProvider[]} are current instances.
 * @returns (string) Binding state; changed or unknown desktop accounts cannot be confirmed.
 */
export function antigravityQuotaBindingStatus(
  binding: AntigravityDesktopQuotaSettings["binding"],
  source: UsageLimitSourceSnapshot | undefined,
  providers: readonly ServerProvider[],
) {
  if (!binding) return "unbound";
  const provider = providers.find(
    (candidate) => candidate.instanceId === binding.providerInstanceId,
  );
  if (
    !provider ||
    provider.driver !== "antigravity" ||
    !provider.enabled ||
    provider.auth.status === "unauthenticated"
  )
    return "instance-missing";
  if (!source?.nativeAccountEmail || source.error) return "unverified";
  if (source.nativeAccountEmail.toLowerCase() !== binding.email.toLowerCase())
    return "account-changed";
  if (provider.auth.email && provider.auth.email.toLowerCase() !== binding.email.toLowerCase()) {
    return "instance-account-mismatch";
  }
  return "bound";
}
