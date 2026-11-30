import { describe, expect, it } from "vite-plus/test";

import { usageQuotaAmounts, usageQuotaDetails } from "./usageQuotaCopy.ts";

describe("usageQuotaDetails", () => {
  it("keeps authoritative units separate from API-equivalent estimates, including zero", () => {
    expect(
      usageQuotaDetails({
        absolute: [
          { unit: "credits", remaining: 0, total: 100 },
          { unit: "USD", used: 4.5, total: 10 },
        ],
        estimate: {
          status: "ready",
          samples: 4,
          remainingTokens: 0,
          totalTokens: 10000,
          remainingUsd: 0,
          totalUsd: 5,
        },
      }),
    ).toEqual([
      "0 / 100 credits left",
      "4.5 / 10 USD used",
      "Estimated tokens: 0 / 10,000 left",
      "Est. API equivalent: $0.00 / $5.00 left",
    ]);
    expect(usageQuotaDetails({ estimate: { status: "collecting", samples: 2 } })).toEqual([
      "Estimate: collecting samples (2)",
    ]);
    expect(usageQuotaDetails({})).toEqual(["Estimate unavailable"]);
    expect(usageQuotaAmounts([{ unit: "credits", remaining: 0 }])).toEqual(["0 credits left"]);
    expect(usageQuotaDetails({ estimate: { status: "unavailable", samples: 0 } })).toEqual([
      "Estimate unavailable",
    ]);
  });
});
