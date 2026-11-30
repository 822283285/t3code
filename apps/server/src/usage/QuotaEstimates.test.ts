import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import type { ProviderTurnReport } from "../telemetry/ProviderUsageAnalytics.ts";
import * as QuotaEstimates from "./QuotaEstimates.ts";
import * as UsageService from "./UsageService.ts";
import type { PricedRecord } from "./usagePricing.ts";

/** One explicit provider instance owns these new observations. */
const instanceId = ProviderInstanceId.make("quota-test-instance");
/** Only this current account's consumption can calibrate its quota windows. */
const accountKey = "quota-source:quota@example.test";

/**
 * Builds a complete provider turn with distinct cache and reasoning subsets.
 * @param id string: App-level turn id used for replay deduplication.
 * @param usage object: Reported completeness and observed-model variations under test.
 * @returns ProviderTurnReport: A completed, instance-attributable report.
 */
function report(
  id: string,
  usage: Partial<Pick<TurnTokenUsage, "usageStatus" | "models">> = {},
): ProviderTurnReport {
  return {
    driver: "codex",
    context: { modelSelection: { instanceId, model: "test-model", options: [] } },
    providerTurn: {
      id: ProviderTurnId.make(id),
      providerThreadId: ProviderThreadId.make("quota-thread"),
      nodeId: NodeId.make(`quota-node:${id}`),
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed",
      startedAt: DateTime.makeUnsafe(1),
      completedAt: DateTime.makeUnsafe(2),
      turnTokenUsage: {
        usageStatus: "complete",
        usageScope: "main_agent",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 20,
        cacheCreationTokens: 5,
        reasoningTokens: 3,
        models: ["test-model"],
        ...usage,
      },
    },
  };
}

/**
 * Builds a stable current-period quota snapshot.
 * @param usedPercent number: Current official percentage consumed.
 * @param extra Partial<ServerProviderUsageWindow>: Optional period or model scope changes.
 * @returns ServerProviderUsageWindow: A quota window suitable for calibration.
 */
function window(
  usedPercent: number,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow {
  return {
    id: "session",
    kind: "session",
    label: "Session",
    usedPercent,
    resetsAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  };
}

/**
 * Provides a real temporary ledger with only the external pricing dependency substituted.
 * @param directory string: Isolated state directory.
 * @param price function: Known API-equivalent sample price, or unknown when absent.
 * @returns Layer.Layer<QuotaEstimates.QuotaEstimates>: Fresh service construction for restart tests.
 */
function testLayer(
  directory: string,
  price: (record: PricedRecord) => number | undefined = () => undefined,
) {
  return QuotaEstimates.layer.pipe(
    Layer.provide(ServerConfig.layerTest(".", directory)),
    Layer.provide(
      Layer.mock(UsageService.UsageService)({
        priceUsage: (record) => Effect.sync(() => price(record)),
      }),
    ),
    Layer.provide(NodeServices.layer),
  );
}

/** A scoped filesystem directory keeps every test away from installed state. */
const directory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "t3-quota-estimates-" });
});

describe("quota calibration", () => {
  it.effect(
    "waits for overlapping runs and continuations, then rebases quota with no completed local work",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* directory;
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          const first = RunId.make("overlap-first");
          const second = RunId.make("overlap-second");
          const decorate = (percent: number) =>
            quota.decorateWindows({ accountKey, instanceId, windows: [window(percent)] });
          yield* decorate(10);
          yield* quota.runStarted({ runId: first, instanceId });
          yield* quota.runStarted({ runId: second, instanceId });
          yield* decorate(11);
          yield* quota.recordTurn(report("overlap-root"));
          yield* decorate(12);
          yield* quota.recordTurn(report("overlap-other"));
          yield* decorate(13);
          yield* quota.recordTurn(report("overlap-continuation"));
          yield* quota.runSettled(first);
          expect((yield* decorate(13))[0]?.estimate).toEqual({ status: "collecting", samples: 3 });
          expect((yield* decorate(14))[0]?.estimate).toEqual({ status: "collecting", samples: 3 });
          yield* quota.recordTurn(report("overlap-final"));
          yield* quota.runSettled(second);
          expect((yield* decorate(14))[0]?.estimate).toEqual({
            status: "ready",
            samples: 4,
            totalTokens: 11_000,
            remainingTokens: 9460,
          });
          const empty = RunId.make("empty-local-run");
          yield* quota.runStarted({ runId: empty, instanceId });
          yield* decorate(15);
          yield* quota.runSettled(empty);
          expect((yield* decorate(15))[0]?.estimate).toEqual({ status: "collecting", samples: 0 });
        }).pipe(Effect.provide(testLayer(stateDir)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "discards an unfinished persisted interval but restores normally settled calibration",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* directory;
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(10)] });
          yield* quota.runStarted({ runId: RunId.make("lost-active-run"), instanceId });
          yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(11)] });
          for (const id of ["lost-one", "lost-two", "lost-three"])
            yield* quota.recordTurn(report(id));
        }).pipe(Effect.provide(testLayer(stateDir)));
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          expect(
            (yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(11)] }))[0]
              ?.estimate,
          ).toEqual({ status: "collecting", samples: 0 });
          const runId = RunId.make("settled-local-run");
          yield* quota.runStarted({ runId, instanceId });
          yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(12)] });
          for (const id of ["kept-one", "kept-two", "kept-three"])
            yield* quota.recordTurn(report(id));
          yield* quota.runSettled(runId);
        }).pipe(Effect.provide(testLayer(stateDir)));
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          expect(
            (yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(12)] }))[0]
              ?.estimate,
          ).toEqual({ status: "ready", samples: 3, totalTokens: 33_000, remainingTokens: 29_040 });
        }).pipe(Effect.provide(testLayer(stateDir)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("pairs each early quota tick with its later completed turn", () =>
    Effect.gen(function* () {
      const stateDir = yield* directory;
      const layer = ProviderUsageAnalytics.layer.pipe(
        Layer.provideMerge(testLayer(stateDir)),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provide(
          Layer.mock(AnalyticsService.AnalyticsService)({ record: () => Effect.succeed(false) }),
        ),
      );
      yield* Effect.gen(function* () {
        const quota = yield* QuotaEstimates.QuotaEstimates;
        const analytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
        yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(10)] });
        for (const percent of [11, 12, 13]) {
          const runId = RunId.make(`early-quota-${percent}`);
          const startedAt = (percent - 10) * 100;
          const context = { runId, modelSelection: { instanceId, model: "test-model" } };
          yield* TestClock.setTime(startedAt);
          yield* analytics.runStarted({ runId, driver: "codex", context });
          yield* TestClock.setTime(startedAt + 10);
          yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(percent)] });
          yield* TestClock.setTime(startedAt + 20);
          const completed = report(`early-quota-turn-${percent}`);
          const completedAt = DateTime.makeUnsafe(startedAt + 20);
          yield* analytics.turnCompleted({
            ...completed,
            context,
            providerTurn: {
              ...completed.providerTurn,
              startedAt: DateTime.makeUnsafe(startedAt),
              completedAt,
            },
          });
          yield* analytics.runSettled({
            runId,
            status: "completed",
            completedAt,
            childrenRunning: false,
          });
        }
        expect(
          (yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(13)] }))[0]
            ?.estimate,
        ).toEqual({ status: "ready", samples: 3, totalTokens: 11_000, remainingTokens: 9570 });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("removes expired calibration and dedupe keys on restart", () =>
    Effect.gen(function* () {
      const stateDir = yield* directory;
      yield* Effect.gen(function* () {
        const quota = yield* QuotaEstimates.QuotaEstimates;
        yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(10)] });
        yield* quota.recordTurn(report("expired-sample"));
      }).pipe(Effect.provide(testLayer(stateDir)));
      yield* TestClock.setTime(Date.parse("2026-12-01T00:00:01.000Z"));
      yield* Effect.gen(function* () {
        const quota = yield* QuotaEstimates.QuotaEstimates;
        expect(
          (yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(11)] }))[0]
            ?.estimate?.status,
        ).toBe("unavailable");
      }).pipe(Effect.provide(testLayer(stateDir)));
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.readFileString(`${stateDir}/userdata/quota-estimates-v1.json`)).toBe(
        '{"version":1,"accounts":[]}',
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps sub-percentage observations collecting and rejects unverifiable periods, model pools, or saved state",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* directory;
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          const input = { accountKey, instanceId, windows: [window(0)] };
          yield* quota.decorateWindows(input);
          for (const id of ["small-one", "small-two", "small-three"])
            yield* quota.recordTurn(report(id));
          expect(
            (yield* quota.decorateWindows({ ...input, windows: [window(0.5)] }))[0]?.estimate,
          ).toEqual({ status: "collecting", samples: 3 });
          yield* quota.recordTurn(report("fourth"));
          expect(
            (yield* quota.decorateWindows({ ...input, windows: [window(1)] }))[0]?.estimate?.status,
          ).toBe("ready");
          const { resetsAt: _reset, ...withoutPeriod } = window(1);
          expect(
            (yield* quota.decorateWindows({ ...input, windows: [withoutPeriod] }))[0]?.estimate
              ?.status,
          ).toBe("unavailable");
          for (const id of ["seven_day_sonnet", "autoPercentUsed", "apiPercentUsed"]) {
            expect(
              (yield* quota.decorateWindows({ ...input, windows: [window(1, { id })] }))[0]
                ?.estimate?.status,
            ).toBe("unavailable");
          }
          expect(
            (yield* quota.decorateWindows({
              ...input,
              windows: [window(1, { id: "totalPercentUsed" })],
            }))[0]?.estimate?.status,
          ).toBe("collecting");
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(
            `${stateDir}/userdata/quota-estimates-v1.json`,
            '{"version":1,"accounts":"invalid"}',
          );
        }).pipe(Effect.provide(Layer.mergeAll(testLayer(stateDir), NodeServices.layer)));
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          expect(
            (yield* quota.decorateWindows({ accountKey, instanceId, windows: [window(1)] }))[0]
              ?.estimate,
          ).toEqual({ status: "collecting", samples: 0 });
        }).pipe(Effect.provide(testLayer(stateDir)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "requires new complete turns and one percentage point, without double-counting token subsets",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* directory;
        const priced: PricedRecord[] = [];
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          yield* quota.recordTurn(report("before-activation"));
          const decorate = (used: number) =>
            quota.decorateWindows({ accountKey, instanceId, windows: [window(used)] });
          expect((yield* decorate(90))[0]?.estimate).toEqual({ status: "collecting", samples: 0 });
          yield* quota.recordTurn(report("first"));
          yield* quota.recordTurn(report("first"));
          yield* quota.recordTurn(report("second"));
          expect((yield* decorate(91))[0]?.estimate).toEqual({ status: "collecting", samples: 2 });
          yield* quota.recordTurn(report("third"));
          expect((yield* decorate(91))[0]?.estimate?.status).toBe("collecting");
          const estimate = (yield* decorate(92))[0]?.estimate;
          expect(estimate).toMatchObject({
            status: "ready",
            samples: 3,
            totalTokens: 16_500,
            remainingTokens: 1320,
          });
          expect(estimate?.totalUsd).toBeCloseTo(165);
          expect(estimate?.remainingUsd).toBeCloseTo(13.2);
          expect(priced[0]?.totals).toEqual({
            uncachedInputTokens: 75,
            cachedInputTokens: 20,
            cacheCreationTokens: 5,
            outputTokens: 10,
            reasoningTokens: 3,
          });
          // Quota consumed elsewhere invalidates the old ratio even after it became ready.
          expect((yield* decorate(93))[0]?.estimate).toEqual({ status: "collecting", samples: 0 });
        }).pipe(
          Effect.provide(
            testLayer(stateDir, (record) => {
              priced.push(record);
              return 1.1;
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "continues the same cycle after restart and persists only aggregates and hashed dedupe keys",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* directory;
        const snapshot = { accountKey, instanceId, windows: [window(40)] };
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          yield* quota.decorateWindows(snapshot);
          yield* quota.recordTurn(report("private-turn-one"));
          yield* quota.recordTurn(report("private-turn-two"));
        }).pipe(Effect.provide(testLayer(stateDir)));
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          yield* quota.decorateWindows(snapshot);
          yield* quota.recordTurn(report("private-turn-two"));
          yield* quota.recordTurn(report("private-turn-three"));
          const estimate = (yield* quota.decorateWindows({ ...snapshot, windows: [window(41)] }))[0]
            ?.estimate;
          expect(estimate).toEqual({
            status: "ready",
            samples: 3,
            totalTokens: 33_000,
            remainingTokens: 19_470,
          });
        }).pipe(Effect.provide(testLayer(stateDir)));
        const fs = yield* FileSystem.FileSystem;
        const contents = yield* fs.readFileString(`${stateDir}/userdata/quota-estimates-v1.json`);
        for (const value of ["quota@example.test", "test-model", "private-turn", instanceId]) {
          expect(contents).not.toContain(value);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never matches unknown or mixed models to a model pool and forgets a changed period",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* directory;
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          const scoped = (used: number, resetsAt = "2026-12-01T00:00:00.000Z") =>
            quota.decorateWindows({
              accountKey,
              instanceId,
              windows: [window(used, { modelIds: ["test-model"], resetsAt })],
            });
          yield* scoped(10);
          yield* quota.recordTurn(report("other-model", { models: ["different-model"] }));
          yield* quota.recordTurn(report("unknown-model", { models: [] }));
          yield* quota.recordTurn(
            report("mixed-models", { models: ["test-model", "different-model"] }),
          );
          expect((yield* scoped(11))[0]?.estimate).toEqual({ status: "collecting", samples: 0 });
          for (const id of ["known-one", "known-two", "known-three"])
            yield* quota.recordTurn(report(id));
          expect((yield* scoped(12))[0]?.estimate?.status).toBe("ready");
          expect((yield* scoped(13, "2026-12-02T00:00:00.000Z"))[0]?.estimate).toEqual({
            status: "collecting",
            samples: 0,
          });
          expect((yield* scoped(0, "2026-12-02T00:00:00.000Z"))[0]?.estimate).toEqual({
            status: "collecting",
            samples: 0,
          });
        }).pipe(Effect.provide(testLayer(stateDir)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "clears disabled or unbound accounts and cannot turn partial usage into a complete sample",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* directory;
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          const input = { accountKey, instanceId, windows: [window(10)] };
          expect(
            (yield* quota.decorateWindows({ accountKey, windows: input.windows }))[0]?.estimate
              ?.status,
          ).toBe("unavailable");
          yield* quota.decorateWindows(input);
          for (const id of ["one", "two", "three"]) yield* quota.recordTurn(report(id));
          yield* quota.recordTurn(report("partial", { usageStatus: "partial" }));
          expect(
            (yield* quota.decorateWindows({ ...input, windows: [window(11)] }))[0]?.estimate,
          ).toEqual({ status: "collecting", samples: 0 });
          yield* quota.decorateWindows({ ...input, enabled: false });
          yield* quota.recordTurn(report("disabled-turn"));
          expect((yield* quota.decorateWindows(input))[0]?.estimate).toEqual({
            status: "collecting",
            samples: 0,
          });
        }).pipe(Effect.provide(testLayer(stateDir)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "changes built-in account identity without clearing a separate native Antigravity binding",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* directory;
        yield* Effect.gen(function* () {
          const quota = yield* QuotaEstimates.QuotaEstimates;
          const provider: ServerProvider = {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated", email: "first@example.test" },
            checkedAt: "2026-11-30T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
            usageLimits: { checkedAt: "2026-11-30T00:00:00.000Z", windows: [window(10)] },
          };
          yield* quota.decorateProviders([provider]);
          for (const id of ["identity-one", "identity-two", "identity-three"])
            yield* quota.recordTurn(report(id));
          const next = {
            ...provider,
            usageLimits: { ...provider.usageLimits!, windows: [window(11)] },
          };
          expect(
            (yield* quota.decorateProviders([next]))[0]?.usageLimits?.windows[0]?.estimate?.status,
          ).toBe("ready");
          expect(
            (yield* quota.decorateProviders([
              { ...next, auth: { status: "unauthenticated", email: "first@example.test" } },
            ]))[0]?.usageLimits?.windows[0]?.estimate?.status,
          ).toBe("unavailable");
          expect(
            (yield* quota.decorateProviders([next]))[0]?.usageLimits?.windows[0]?.estimate,
          ).toEqual({ status: "collecting", samples: 0 });
          expect(
            (yield* quota.decorateProviders([
              {
                ...next,
                usageLimits: { ...next.usageLimits, unavailable: { reason: "probeFailed" } },
              },
            ]))[0]?.usageLimits?.windows[0]?.estimate?.status,
          ).toBe("unavailable");
          expect(
            (yield* quota.decorateProviders([
              { ...next, auth: { status: "authenticated", email: "second@example.test" } },
            ]))[0]?.usageLimits?.windows[0]?.estimate,
          ).toEqual({ status: "collecting", samples: 0 });
          const nativeInstanceId = ProviderInstanceId.make("native-agy");
          yield* quota.decorateWindows({
            accountKey: "native:confirmed@example.test",
            instanceId: nativeInstanceId,
            windows: [window(20)],
          });
          const { usageLimits: _limits, ...withoutLimits } = provider;
          yield* quota.decorateProviders([
            {
              ...withoutLimits,
              instanceId: nativeInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
            },
          ]);
          for (const id of ["native-one", "native-two", "native-three"]) {
            const observed = report(id);
            yield* quota.recordTurn({
              ...observed,
              context: { modelSelection: { instanceId: nativeInstanceId, model: "test-model" } },
            });
          }
          expect(
            (yield* quota.decorateWindows({
              accountKey: "native:confirmed@example.test",
              instanceId: nativeInstanceId,
              windows: [window(21)],
            }))[0]?.estimate?.status,
          ).toBe("ready");
        }).pipe(Effect.provide(testLayer(stateDir)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
