import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { usageQuotaAmounts, usageQuotaDetails } from "@t3tools/shared/usageQuotaCopy";
import { useLocale, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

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
    <View className="gap-1">
      {lines.map((line) => (
        <Text key={line} className="text-xs tabular-nums text-foreground-muted">
          {line}
        </Text>
      ))}
    </View>
  );
}
