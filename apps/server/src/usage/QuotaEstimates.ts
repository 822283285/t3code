import type {
  ProviderInstanceId,
  RunId,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageQuotaEstimate,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import type { ProviderTurnReport } from "../telemetry/ProviderUsageAnalytics.ts";
import * as UsageService from "./UsageService.ts";

/** Current-cycle aggregates only; account, window, scope, and turn identifiers are hashed locally. */
const Calibration = Schema.Struct({
  key: Schema.String,
  cycle: Schema.String,
  startedAtMs: Schema.Finite,
  resetsAtMs: Schema.Finite,
  baselinePercent: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  lastPercent: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  samples: Schema.Natural,
  tokens: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  usd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  priced: Schema.Boolean,
  pendingSamples: Schema.Natural,
  pendingTokens: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  pendingUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  pendingPriced: Schema.Boolean,
  tainted: Schema.Boolean,
  turns: Schema.Array(Schema.String),
});

/** A versioned local file can be discarded safely when a future version changes calibration semantics. */
const SavedCalibrations = Schema.Struct({
  version: Schema.Literal(1),
  accounts: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      instance: Schema.String,
      windows: Schema.Array(Calibration),
    }),
  ),
});

/** Invalid persisted measurements never become a baseline. */
const decodeCalibrations = Schema.decodeUnknownEffect(Schema.fromJsonString(SavedCalibrations));
/** Encodes the same schema used when restoring a ledger after restart. */
const encodeCalibrations = Schema.encodeEffect(Schema.fromJsonString(SavedCalibrations));

type WindowState = Omit<
  { -readonly [K in keyof typeof Calibration.Type]: (typeof Calibration.Type)[K] },
  "turns"
> & { turns: Set<string> };
type AccountState = { instance: string; windows: Map<string, WindowState> };
type Binding = {
  readonly accountKey: string;
  readonly instanceId: ProviderInstanceId;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
};

export interface DecorateQuotaWindowsInput {
  readonly accountKey: string;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly enabled?: boolean | undefined;
}

export class QuotaEstimates extends Context.Service<
  QuotaEstimates,
  {
    readonly runStarted: (input: {
      readonly runId: RunId;
      readonly instanceId: ProviderInstanceId;
    }) => Effect.Effect<void>;
    readonly runSettled: (runId: RunId) => Effect.Effect<void>;
    readonly recordTurn: (report: ProviderTurnReport) => Effect.Effect<void>;
    readonly decorateWindows: (
      input: DecorateQuotaWindowsInput,
    ) => Effect.Effect<ReadonlyArray<ServerProviderUsageWindow>>;
    readonly decorateProviders: (
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;
  }
>()("t3/usage/QuotaEstimates") {}

/**
 * Identifies the current quota period and exact model scope without storing account metadata.
 * @param window ServerProviderUsageWindow: Provider-reported quota window.
 * @returns string: Local hash that changes whenever its period or scope changes.
 */
function cycleKey(window: ServerProviderUsageWindow): string {
  return hashTelemetryId(
    JSON.stringify([
      window.kind,
      window.resetsAt ?? null,
      window.windowDurationMins ?? null,
      window.modelIds?.toSorted() ?? null,
      window.providerIds?.toSorted() ?? null,
      window.absolute?.map((amount) => [amount.unit, amount.total ?? null]) ?? null,
    ]),
  );
}

/**
 * Rejects Claude family and Cursor category pools without exact model attribution.
 * @param window ServerProviderUsageWindow: Window whose scope must be attributable.
 * @returns boolean: Whether complete turns can be assigned to this window.
 */
function canCalibrate(window: ServerProviderUsageWindow): boolean {
  return (
    window.resetsAt !== undefined &&
    window.modelIds?.length !== 0 &&
    window.providerIds?.length !== 0 &&
    !(
      window.modelIds === undefined &&
      (window.id.startsWith("seven_day_") ||
        window.id === "autoPercentUsed" ||
        window.id === "apiPercentUsed")
    )
  );
}

/**
 * Starts a fresh interval after activation, rollover, or a broken consumption sequence.
 * @param window ServerProviderUsageWindow: Current percentage and reset information.
 * @param now number: Activation timestamp in milliseconds.
 * @returns WindowState: Empty current-period counters.
 */
function baseline(window: ServerProviderUsageWindow, now: number): WindowState {
  return {
    key: hashTelemetryId(window.id),
    cycle: cycleKey(window),
    startedAtMs: now,
    resetsAtMs: Date.parse(window.resetsAt!),
    baselinePercent: window.usedPercent,
    lastPercent: window.usedPercent,
    samples: 0,
    tokens: 0,
    usd: 0,
    priced: true,
    pendingSamples: 0,
    pendingTokens: 0,
    pendingUsd: 0,
    pendingPriced: true,
    tainted: false,
    turns: new Set(),
  };
}

/**
 * Uses only consumption already paired with a quota decrease; delayed quota ticks stay pending.
 * @param state WindowState: Current-cycle matched and pending counters.
 * @returns UsageQuotaEstimate: Recent-model-mix estimate after three turns and one percentage point.
 */
function estimate(state: WindowState): UsageQuotaEstimate {
  const samples = state.samples + state.pendingSamples;
  const consumedPercent = state.lastPercent - state.baselinePercent;
  if (state.tainted || state.samples < 3 || consumedPercent < 1 || state.tokens <= 0) {
    return { status: "collecting", samples };
  }
  const totalTokens = (state.tokens * 100) / consumedPercent;
  const remainingFraction = (100 - state.lastPercent) / 100;
  const totalUsd = (state.usd * 100) / consumedPercent;
  return {
    status: "ready",
    samples,
    totalTokens,
    remainingTokens: totalTokens * remainingFraction,
    ...(state.priced ? { totalUsd, remainingUsd: totalUsd * remainingFraction } : {}),
  };
}

/** Constructs the local calibration ledger and its atomic writer. */
const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const usage = yield* UsageService.UsageService;
  const lock = yield* Semaphore.make(1);
  const filePath = path.join(config.stateDir, "quota-estimates-v1.json");
  const accounts = new Map<string, AccountState>();
  const bindings = new Map<string, Binding>();
  const providerAccounts = new Map<ProviderInstanceId, string>();
  /** Active runs stay in memory; a restart cannot authorize unmatched quota consumption. */
  const activeRuns = new Map<RunId, ProviderInstanceId>();
  const saved = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeCalibrations),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.catch(() =>
      Effect.logWarning("Quota calibration cache could not be read; starting new baselines.").pipe(
        Effect.as(undefined),
      ),
    ),
  );
  const now = yield* Clock.currentTimeMillis;
  for (const account of saved?.accounts ?? []) {
    const current = account.windows.filter((window) => window.resetsAtMs > now);
    if (current.length === 0) continue;
    accounts.set(account.key, {
      instance: account.instance,
      windows: new Map(
        current.map((window) => [window.key, { ...window, turns: new Set(window.turns) }]),
      ),
    });
  }

  /**
   * Persists aggregates and deduplication hashes without prompts, models, credentials, or account emails.
   * @returns Effect.Effect<void>: Completion, with an explicit warning if persistence is unavailable.
   */
  const persist = Effect.fn("QuotaEstimates.persist")(function* () {
    /** In-flight work cannot be proved complete after a restart; normal settlement clears this marker. */
    const runningInstances = new Set([...activeRuns.values()].map(hashTelemetryId));
    yield* encodeCalibrations({
      version: 1,
      accounts: [...accounts].map(([key, account]) => ({
        key,
        instance: account.instance,
        windows: [...account.windows.values()].map((window) => ({
          ...window,
          tainted: window.tainted || runningInstances.has(account.instance),
          turns: [...window.turns],
        })),
      })),
    }).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch(() => Effect.logWarning("Quota calibration cache could not be saved.")),
    );
  });
  if (
    saved?.accounts.some((account) => account.windows.some((window) => window.resetsAtMs <= now))
  ) {
    yield* persist();
  }

  /**
   * Binds an explicitly identified account and pairs fresh turns with its current percentages.
   * @param input DecorateQuotaWindowsInput: Identity, optional owning instance, and current windows.
   * @returns Effect.Effect<ReadonlyArray<ServerProviderUsageWindow>>: Windows carrying honest estimate states.
   */
  const updateWindows = Effect.fn("QuotaEstimates.decorateWindows")(function* (
    input: DecorateQuotaWindowsInput,
  ) {
    const key = hashTelemetryId(input.accountKey);
    const now = yield* Clock.currentTimeMillis;
    if (
      input.enabled === false ||
      input.instanceId === undefined ||
      !input.windows.some((window) => canCalibrate(window) && Date.parse(window.resetsAt!) > now)
    ) {
      bindings.delete(key);
      if (accounts.delete(key)) yield* persist();
      return input.windows.map((window) => ({
        ...window,
        estimate: { status: "unavailable" as const, samples: 0 },
      }));
    }
    const instance = hashTelemetryId(input.instanceId);
    let account = accounts.get(key);
    let changed = false;
    if (account === undefined || account.instance !== instance) {
      account = { instance, windows: new Map() };
      accounts.set(key, account);
      changed = true;
    }
    const previousWindows = bindings.get(key)?.windows;
    const running = [...activeRuns.values()].includes(input.instanceId);
    bindings.set(key, {
      accountKey: input.accountKey,
      instanceId: input.instanceId,
      windows: input.windows,
    });
    const currentKeys = new Set(input.windows.map((window) => hashTelemetryId(window.id)));
    for (const oldKey of account.windows.keys()) {
      if (currentKeys.has(oldKey)) continue;
      account.windows.delete(oldKey);
      changed = true;
    }
    const windows = input.windows.map((window) => {
      const windowKey = hashTelemetryId(window.id);
      if (!canCalibrate(window) || Date.parse(window.resetsAt!) <= now) {
        changed = account.windows.delete(windowKey) || changed;
        return { ...window, estimate: { status: "unavailable" as const, samples: 0 } };
      }
      let state = account.windows.get(windowKey);
      if (
        state === undefined ||
        state.cycle !== cycleKey(window) ||
        window.usedPercent < state.lastPercent ||
        window.usedPercent <
          (previousWindows?.find((previous) => previous.id === window.id)?.usedPercent ??
            state.lastPercent) ||
        state.tainted ||
        (window.usedPercent > state.lastPercent && state.pendingTokens === 0 && !running)
      ) {
        state = baseline(window, now);
        account.windows.set(windowKey, state);
        changed = true;
      } else if (window.usedPercent > state.lastPercent && !running) {
        state.samples += state.pendingSamples;
        state.tokens += state.pendingTokens;
        state.usd += state.pendingUsd;
        state.priced = state.priced && state.pendingPriced;
        state.pendingSamples = 0;
        state.pendingTokens = 0;
        state.pendingUsd = 0;
        state.pendingPriced = true;
        state.lastPercent = window.usedPercent;
        changed = true;
      }
      return {
        ...window,
        estimate: running
          ? { status: "collecting" as const, samples: state.samples + state.pendingSamples }
          : estimate(state),
      };
    });
    if (changed) yield* persist();
    return windows;
  });

  /**
   * Holds quota ticks until every overlapping run on the owning instance has settled.
   * @param input Object with RunId and ProviderInstanceId: Local run identity and its actual instance.
   * @returns Effect.Effect<void>: Registered in-memory activity without persisting run metadata.
   */
  const runStarted = Effect.fn("QuotaEstimates.runStarted")(function* (input: {
    readonly runId: RunId;
    readonly instanceId: ProviderInstanceId;
  }) {
    activeRuns.set(input.runId, input.instanceId);
    if ([...bindings.values()].some((binding) => binding.instanceId === input.instanceId)) {
      yield* persist();
    }
  }, lock.withPermit);

  /**
   * Pairs completed tokens with the latest quota, or rebases consumption that has no local sample.
   * @param runId RunId: Local run whose terminal lifecycle has completed.
   * @returns Effect.Effect<void>: Updated current-period statistics after all overlapping runs finish.
   */
  const runSettled = Effect.fn("QuotaEstimates.runSettled")(function* (runId: RunId) {
    const instanceId = activeRuns.get(runId);
    if (instanceId === undefined) return;
    activeRuns.delete(runId);
    if ([...activeRuns.values()].includes(instanceId)) return;
    const activeBindings = [...bindings.values()].filter(
      (binding) => binding.instanceId === instanceId,
    );
    if (activeBindings.length === 0) return;
    for (const binding of activeBindings) {
      yield* updateWindows(binding);
    }
    yield* persist();
  }, lock.withPermit);

  /**
   * Records only new, completed turns attributable to an account activated before the turn started.
   * @param report ProviderTurnReport: Provider's terminal turn and actual instance/model context.
   * @returns Effect.Effect<void>: Persisted current-cycle observations, independent of telemetry opt-out.
   */
  const recordTurn = Effect.fn("QuotaEstimates.recordTurn")(function* (report: ProviderTurnReport) {
    const selection = report.context?.modelSelection;
    if (selection === undefined) return;
    const active = [...bindings].filter(
      ([, binding]) => binding.instanceId === selection.instanceId,
    );
    if (active.length === 0) return;
    const turn = report.providerTurn;
    const tokenUsage = turn.turnTokenUsage;
    if (tokenUsage?.localCommand) return;
    const turnKey = hashTelemetryId(`${selection.instanceId}:${turn.id}`);
    const model = tokenUsage?.models?.length === 1 ? tokenUsage.models[0] : undefined;
    const complete = turn.status === "completed" && tokenUsage?.usageStatus === "complete";
    const tokens = complete ? tokenUsage.inputTokens + tokenUsage.outputTokens : 0;
    let usd: number | undefined;
    if (complete && model !== undefined) {
      const tier = getModelSelectionStringOptionValue(selection, "serviceTier");
      const cached = tokenUsage.cachedInputTokens ?? 0;
      const created = tokenUsage.cacheCreationTokens ?? 0;
      // Input already includes both cache categories; malformed splits cannot be priced as zero input.
      if (cached + created <= tokenUsage.inputTokens) {
        usd = yield* usage
          .priceUsage({
            model,
            speed:
              tier === "ultrafast"
                ? "ultrafast"
                : tier === "fast" ||
                    tier === "priority" ||
                    getModelSelectionBooleanOptionValue(selection, "fastMode") === true
                  ? "fast"
                  : "standard",
            reportedCostUsd: null,
            totals: {
              uncachedInputTokens: tokenUsage.inputTokens - cached - created,
              cachedInputTokens: cached,
              cacheCreationTokens: created,
              outputTokens: tokenUsage.outputTokens,
              reasoningTokens: tokenUsage.reasoningTokens ?? 0,
            },
          })
          .pipe(
            Effect.catch(() =>
              Effect.logWarning("Quota sample pricing is unavailable.").pipe(Effect.as(undefined)),
            ),
          );
      }
    }
    let changed = false;
    for (const [key, binding] of active) {
      const account = accounts.get(key);
      if (account === undefined) continue;
      for (const window of binding.windows) {
        const state = account.windows.get(hashTelemetryId(window.id));
        if (state === undefined || state.turns.has(turnKey)) continue;
        if (
          turn.completedAt !== null &&
          DateTime.toEpochMillis(turn.completedAt) < state.startedAtMs
        )
          continue;
        if (model !== undefined) {
          if (window.modelIds !== undefined && !window.modelIds.includes(model)) continue;
          if (
            window.providerIds !== undefined &&
            !window.providerIds.includes(model.split("/")[0]!)
          )
            continue;
        }
        state.turns.add(turnKey);
        changed = true;
        if (
          !complete ||
          turn.startedAt === null ||
          DateTime.toEpochMillis(turn.startedAt) < state.startedAtMs ||
          (model === undefined &&
            (window.modelIds !== undefined || window.providerIds !== undefined))
        ) {
          state.tainted = true;
          continue;
        }
        if (tokens === 0) continue;
        state.pendingSamples += 1;
        state.pendingTokens += tokens;
        state.pendingUsd += usd ?? 0;
        state.pendingPriced = state.pendingPriced && usd !== undefined;
      }
    }
    if (changed) yield* persist();
  }, lock.withPermit);

  /**
   * Derives reliable built-in account identities while leaving separately bound native sources alone.
   * @param providers ReadonlyArray<ServerProvider>: Current provider-instance snapshots.
   * @returns Effect.Effect<ReadonlyArray<ServerProvider>>: Snapshots with locally calibrated quota windows.
   */
  const decorateProviders = Effect.fn("QuotaEstimates.decorateProviders")(function* (
    providers: ReadonlyArray<ServerProvider>,
  ) {
    const present = new Set(providers.map((provider) => provider.instanceId));
    for (const [instanceId, accountKey] of providerAccounts) {
      if (present.has(instanceId)) continue;
      yield* updateWindows({ accountKey, enabled: false, windows: [] });
      providerAccounts.delete(instanceId);
    }
    return yield* Effect.forEach(providers, (provider) =>
      Effect.gen(function* () {
        const limits = provider.usageLimits;
        const previous = providerAccounts.get(provider.instanceId);
        const email = provider.auth.email?.trim().toLowerCase();
        const fingerprint = limits?.credentialFingerprint;
        const accountKey =
          provider.enabled &&
          provider.auth.status !== "unauthenticated" &&
          limits !== undefined &&
          limits.unavailable === undefined &&
          (email || fingerprint)
            ? `provider:${provider.instanceId}:${[
                email ?? "",
                fingerprint ?? "",
                provider.auth.workspaceId ?? "",
                provider.auth.profileId ?? "",
                provider.auth.endpoint ?? "",
              ]
                .map((part) => `${part.length}:${part}`)
                .join("")}`
            : undefined;
        if (previous !== undefined && previous !== accountKey) {
          yield* updateWindows({ accountKey: previous, enabled: false, windows: [] });
          providerAccounts.delete(provider.instanceId);
        }
        if (limits === undefined) return provider;
        if (accountKey !== undefined) providerAccounts.set(provider.instanceId, accountKey);
        const windows = yield* updateWindows({
          accountKey: accountKey ?? `unavailable:${provider.instanceId}`,
          ...(accountKey === undefined ? {} : { instanceId: provider.instanceId }),
          windows: limits.windows,
        });
        return { ...provider, usageLimits: { ...limits, windows } };
      }),
    );
  }, lock.withPermit);

  return QuotaEstimates.of({
    runStarted,
    runSettled,
    recordTurn,
    /** @param input (DecorateQuotaWindowsInput) Current identity and windows; @returns (Effect.Effect) Serialized calibration update. */
    decorateWindows: Effect.fn("QuotaEstimates.decorateWindows")((input) =>
      lock.withPermit(updateWindows(input)),
    ),
    decorateProviders,
  });
});

/** Shared server-instance ledger, provided once to provider snapshots and turn ingestion. */
export const layer = Layer.effect(QuotaEstimates, make);
