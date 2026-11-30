import type { ServerProviderUsageWindow, UsageQuotaAmount } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/** Formats authoritative amounts without deriving balances or changing provider units.
 * @param amounts (readonly UsageQuotaAmount[]|undefined) Reported quantities; resolve {MFunctionType} translates copy; locale {string} formats numbers.
 * @returns (readonly string[]) Separate display lines preserving every provider unit.
 */
export function usageQuotaAmounts(
  amounts: readonly UsageQuotaAmount[] | undefined,
  resolve: MFunctionType = mFallback,
  locale = "en-US",
): readonly string[] {
  /** Formats official quantities without changing the provider's unit. */
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  return (amounts ?? []).flatMap((amount) => {
    const unit = amount.unit;
    if (amount.remaining !== undefined) {
      const remaining = number.format(amount.remaining);
      return amount.total !== undefined
        ? [
            resolve(
              msg("{remaining} / {total} {unit} left", {
                remaining,
                total: number.format(amount.total),
                unit,
              }),
            ),
          ]
        : [resolve(msg("{remaining} {unit} left", { remaining, unit }))];
    }
    if (amount.used !== undefined) {
      const used = number.format(amount.used);
      return amount.total !== undefined
        ? [
            resolve(
              msg("{used} / {total} {unit} used", {
                used,
                total: number.format(amount.total),
                unit,
              }),
            ),
          ]
        : [resolve(msg("{used} {unit} used", { used, unit }))];
    }
    return amount.total !== undefined
      ? [resolve(msg("{total} {unit} total", { total: number.format(amount.total), unit }))]
      : [];
  });
}

/** Formats authoritative amounts and labelled estimates without combining units.
 * @param window (Pick<ServerProviderUsageWindow, "absolute"|"estimate">) Reported quantities; resolve {MFunctionType} translates copy; locale {string} formats numbers.
 * @returns (readonly string[]) Official-unit amounts plus explicitly estimated tokens or API-equivalent USD.
 */
export function usageQuotaDetails(
  window: Pick<ServerProviderUsageWindow, "absolute" | "estimate">,
  resolve: MFunctionType = mFallback,
  locale = "en-US",
): readonly string[] {
  /** Formats estimated token quantities in the viewer's locale. */
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  /** Formats only estimated API-equivalent dollar amounts. */
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const lines = [...usageQuotaAmounts(window.absolute, resolve, locale)];
  const estimate = window.estimate;
  if (!estimate || estimate.status === "unavailable") {
    return [...lines, resolve(msg("Estimate unavailable"))];
  }
  if (estimate.status === "collecting") {
    return [
      ...lines,
      resolve(msg("Estimate: collecting samples ({samples})", { samples: estimate.samples })),
    ];
  }
  if (estimate.remainingTokens !== undefined) {
    const remaining = number.format(Math.round(estimate.remainingTokens));
    lines.push(
      estimate.totalTokens !== undefined
        ? resolve(
            msg("Estimated tokens: {remaining} / {total} left", {
              remaining,
              total: number.format(Math.round(estimate.totalTokens)),
            }),
          )
        : resolve(msg("Estimated tokens: {remaining} left", { remaining })),
    );
  } else if (estimate.totalTokens !== undefined) {
    lines.push(
      resolve(
        msg("Estimated tokens: {total} total", {
          total: number.format(Math.round(estimate.totalTokens)),
        }),
      ),
    );
  }
  if (estimate.remainingUsd !== undefined) {
    const remaining = dollars.format(estimate.remainingUsd);
    lines.push(
      estimate.totalUsd !== undefined
        ? resolve(
            msg("Est. API equivalent: {remaining} / {total} left", {
              remaining,
              total: dollars.format(estimate.totalUsd),
            }),
          )
        : resolve(msg("Est. API equivalent: {remaining} left", { remaining })),
    );
  } else if (estimate.totalUsd !== undefined) {
    lines.push(
      resolve(
        msg("Est. API equivalent: {total} total", { total: dollars.format(estimate.totalUsd) }),
      ),
    );
  }
  return lines;
}
