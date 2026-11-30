import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { usageQuotaAmounts, usageQuotaDetails } from "@t3tools/shared/usageQuotaCopy";
import { useLocale, useMessages } from "gt-react";

/**
 * Shows provider quantities and API-equivalent estimates on the Limits page.
 * @param props (object) Account or window amounts; amountsOnly omits the window's estimate state.
 * @returns (React.JSX.Element|null) Quantities with original or explicitly estimated units.
 */
export function UsageQuotaDetails({
  window,
  amountsOnly = false,
}: {
  readonly window: Pick<ServerProviderUsageWindow, "absolute" | "estimate">;
  readonly amountsOnly?: boolean;
}) {
  const messages = useMessages();
  const locale = useLocale();
  const lines = amountsOnly
    ? usageQuotaAmounts(window.absolute, messages, locale)
    : usageQuotaDetails(window, messages, locale);
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
      {lines.map((line) => (
        <span key={line}>{line}</span>
      ))}
    </div>
  );
}
