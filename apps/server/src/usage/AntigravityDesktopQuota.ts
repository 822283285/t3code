import { TrimmedNonEmptyString, type ServerProviderUsageWindow } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";

export class AntigravityDesktopQuotaError extends Schema.TaggedError<AntigravityDesktopQuotaError>()(
  "AntigravityDesktopQuotaError",
  {
    reason: Schema.Literals([
      "unsupportedPlatform",
      "debugPortUnavailable",
      "clientUnavailable",
      "notSignedIn",
      "incompatibleClient",
      "invalidQuota",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  /** @returns (string) A fixed message that never exposes native client errors. */
  override get message(): string {
    switch (this.reason) {
      case "unsupportedPlatform":
        return "Antigravity desktop quota is supported only on macOS.";
      case "debugPortUnavailable":
        return "Open Antigravity with remote debugging enabled to read its quota.";
      case "clientUnavailable":
        return "Could not connect to the running Antigravity desktop app.";
      case "notSignedIn":
        return "Sign in to the Antigravity desktop app to read its quota.";
      case "incompatibleClient":
        return "This Antigravity desktop version does not expose its quota.";
      case "invalidQuota":
        return "The Antigravity desktop app returned an unreadable quota.";
    }
  }
}

/** Only numeric local ports from Antigravity's own DevToolsActivePort file are accepted. */
const DebugPort = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: 65_535 }),
);
/** Verify native app identity before inspecting its React contexts. */
const NativeUserAgent = Schema.String.check(Schema.isPattern(/\bAntigravity\/[0-9.]+/));
/** CDP discovery is an external boundary, including targets that this reader ignores. */
const DebugTargets = Schema.Array(
  Schema.Struct({
    type: Schema.String,
    url: Schema.String,
    title: Schema.optional(Schema.String),
    webSocketDebuggerUrl: Schema.optional(Schema.String),
  }),
);
/** CDP responses and unsolicited events share the same connection. */
const CdpFrame = Schema.Struct({
  id: Schema.optional(Schema.Int),
  result: Schema.optional(
    Schema.Struct({
      result: Schema.optional(Schema.Struct({ value: Schema.optional(Schema.Unknown) })),
      exceptionDetails: Schema.optional(Schema.Unknown),
    }),
  ),
  error: Schema.optional(Schema.Unknown),
});
/** Native remaining fractions are authoritative percentages, never token balances. */
const RemainingFraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
/** Native protobuf timestamps may contain bigint seconds, serialized as decimal strings. */
const ResetTime = Schema.Struct({
  seconds: Schema.Union([Schema.Int, Schema.NumberFromString.check(Schema.isInt())]).check(
    Schema.isBetween({ minimum: 0, maximum: 253_402_300_799 }),
  ),
  nanos: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999_999_999 }))),
});
/** Native quota fields used by this reader; disabled buckets need no remaining value. */
const BucketFields = {
  bucketId: TrimmedNonEmptyString,
  window: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  resetTime: Schema.optional(ResetTime),
};
/** Both protobuf oneof and direct JSON representations are supported at the native boundary. */
const QuotaBucket = Schema.Union([
  Schema.Struct({ ...BucketFields, disabled: Schema.Literal(true) }),
  Schema.Struct({
    ...BucketFields,
    disabled: Schema.optional(Schema.Literal(false)),
    remaining: Schema.Struct({
      case: Schema.Literal("remainingFraction"),
      value: RemainingFraction,
    }),
  }),
  Schema.Struct({
    ...BucketFields,
    disabled: Schema.optional(Schema.Literal(false)),
    remainingFraction: RemainingFraction,
  }),
]);
/** Native evaluation returns only the current identity and the quota summary. */
const NativeQuotaResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    emailBefore: TrimmedNonEmptyString,
    emailAfter: TrimmedNonEmptyString,
    quota: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({ displayName: TrimmedNonEmptyString, buckets: Schema.Array(QuotaBucket) }),
      ),
    }),
  }),
  Schema.Struct({ status: Schema.Literals(["notSignedIn", "incompatibleClient"]) }),
]);
/** Fixed CDP request encoding avoids serializing outside the schema boundary in service code. */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
/** Each CDP frame is decoded before correlation or native value parsing. */
const decodeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(CdpFrame));
/** Compile the native debug-port decoder once. */
const decodeDebugPort = Schema.decodeEffect(DebugPort);
/** Compile the external discovery decoder once. */
const decodeDebugTargets = Schema.decodeUnknownEffect(DebugTargets);
/** Compile the native identity decoder once. */
const decodeNativeUserAgent = Schema.decodeUnknownEffect(NativeUserAgent);
/** Compile the native quota decoder once. */
const decodeNativeQuota = Schema.decodeUnknownEffect(NativeQuotaResult);
/** Antigravity 2.x owns these local HTTPS routes. */
const NativePagePath =
  /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}|powertools|customizations|automations)(?:\/|$)/;
/** Reading through the native conversation service preserves the desktop app's account ownership. */
const NativeQuotaExpression = `(async () => {
  const source = document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]')
    || document.querySelector('a[href="/customizations"]')
    || document.querySelector('#root')?.firstElementChild
    || document.body?.firstElementChild;
  const key = source && Object.keys(source).find((name) => name.startsWith('__reactFiber$'));
  const values = [];
  for (let node = key && source[key]; node; node = node.return) {
    if (node.tag === 10 && node.memoizedProps?.value !== undefined) values.push(node.memoizedProps.value);
  }
  const service = values.find((value) => typeof value?.forkConversation === 'function');
  const store = values.map((value) => value?.store).find((value) => typeof value?.getState === 'function' && typeof value?.dispatch === 'function');
  if (!store || typeof service?.retrieveUserQuotaSummary !== 'function') return { status: 'incompatibleClient' };
  const emailBefore = store.getState()?.userStatus?.email;
  if (typeof emailBefore !== 'string' || !emailBefore.trim()) return { status: 'notSignedIn' };
  const reply = await service.retrieveUserQuotaSummary({ forceRefresh: true });
  const emailAfter = store.getState()?.userStatus?.email;
  if (typeof emailAfter !== 'string' || !emailAfter.trim()) return { status: 'notSignedIn' };
  return JSON.parse(JSON.stringify({ status: 'ok', emailBefore, emailAfter, quota: reply?.response },
    (_key, value) => typeof value === 'bigint' ? value.toString() : value));
})()`;

export class AntigravityDesktopQuota extends Context.Service<
  AntigravityDesktopQuota,
  {
    /** @returns (Effect.Effect) One current-account quota snapshot from the already running app. */
    readonly read: () => Effect.Effect<
      { readonly email: string; readonly windows: ReadonlyArray<ServerProviderUsageWindow> },
      AntigravityDesktopQuotaError
    >;
  }
>()("t3/usage/AntigravityDesktopQuota") {}

/**
 * @param hostname (string) A parsed URL hostname.
 * @returns (boolean) Whether the URL stays on an explicit loopback host.
 */
function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/**
 * @param target (typeof DebugTargets.Type[number]) A validated CDP target.
 * @param port (number) The port read from Antigravity's data directory.
 * @returns (string | undefined) A verified local page WebSocket, when the target is eligible.
 */
function pageEndpoint(
  target: (typeof DebugTargets.Type)[number],
  port: number,
): string | undefined {
  const page = URL.parse(target.url);
  const socket = target.webSocketDebuggerUrl && URL.parse(target.webSocketDebuggerUrl);
  if (
    target.type !== "page" ||
    !page ||
    page.protocol !== "https:" ||
    !isLoopback(page.hostname) ||
    page.username ||
    page.password ||
    (!/^(?:\(\d+\)\s+)?Antigravity(?:\s|$)/.test(target.title ?? "") &&
      !NativePagePath.test(page.pathname)) ||
    !socket ||
    socket.protocol !== "ws:" ||
    !isLoopback(socket.hostname) ||
    Number(socket.port || 80) !== port ||
    socket.username ||
    socket.password ||
    socket.search ||
    socket.hash ||
    !/^\/devtools\/page\/[^/]+$/.test(socket.pathname)
  )
    return undefined;
  return socket.href;
}

/**
 * @param result (typeof NativeQuotaResult.Type) The validated native snapshot.
 * @returns (Effect.Effect) Provider windows, rejecting account changes and empty active summaries.
 */
const quotaWindows = Effect.fn("AntigravityDesktopQuota.quotaWindows")(function* (
  result: typeof NativeQuotaResult.Type,
) {
  if (result.status !== "ok")
    return yield* new AntigravityDesktopQuotaError({ reason: result.status });
  if (result.emailBefore !== result.emailAfter) {
    return yield* new AntigravityDesktopQuotaError({ reason: "invalidQuota" });
  }
  const windows: Array<ServerProviderUsageWindow> = [];
  for (const group of result.quota.groups) {
    for (const bucket of group.buckets) {
      if (bucket.disabled) continue;
      const weekly = bucket.window === "weekly" || /weekly/i.test(bucket.bucketId);
      const remaining = "remaining" in bucket ? bucket.remaining.value : bucket.remainingFraction;
      windows.push({
        id: `${group.displayName}:${bucket.bucketId}`,
        kind: weekly ? "weekly" : "session",
        label: `${group.displayName} (${weekly ? "Weekly" : "5h"})`,
        usedPercent: (1 - remaining) * 100,
        windowDurationMins: weekly ? 10_080 : 300,
        ...(bucket.resetTime === undefined || (remaining === 1 && bucket.description === "")
          ? {}
          : {
              resetsAt: DateTime.formatIso(
                DateTime.makeUnsafe(
                  bucket.resetTime.seconds * 1_000 +
                    Math.floor((bucket.resetTime.nanos ?? 0) / 1_000_000),
                ),
              ),
            }),
      });
    }
  }
  if (windows.length === 0 || new Set(windows.map((window) => window.id)).size !== windows.length) {
    return yield* new AntigravityDesktopQuotaError({ reason: "invalidQuota" });
  }
  return { email: result.emailAfter, windows };
});

/** Builds a passive reader; acquiring the service never touches the desktop app. */
const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const webSocketConstructor = yield* Socket.WebSocketConstructor;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;

  /** @returns (Effect.Effect) One bounded read, closing its CDP connection on every exit. */
  const read = Effect.fn("AntigravityDesktopQuota.read")(
    function* () {
      if (platform !== "darwin") {
        return yield* new AntigravityDesktopQuotaError({ reason: "unsupportedPlatform" });
      }
      const portFile = yield* fileSystem
        .readFileString(
          path.join(home, "Library", "Application Support", "Antigravity", "DevToolsActivePort"),
        )
        .pipe(
          Effect.mapError(
            (cause) => new AntigravityDesktopQuotaError({ reason: "debugPortUnavailable", cause }),
          ),
        );
      const port = yield* decodeDebugPort(portFile.split(/\r?\n/, 1)[0] ?? "").pipe(
        Effect.mapError(
          (cause) => new AntigravityDesktopQuotaError({ reason: "debugPortUnavailable", cause }),
        ),
      );
      const response = yield* http
        .execute(HttpClientRequest.get(`http://127.0.0.1:${port}/json/list`))
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.json),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.mapError(
            (cause) => new AntigravityDesktopQuotaError({ reason: "clientUnavailable", cause }),
          ),
        );
      const targets = yield* decodeDebugTargets(response).pipe(
        Effect.mapError(
          (cause) => new AntigravityDesktopQuotaError({ reason: "incompatibleClient", cause }),
        ),
      );
      const endpoint = targets
        .map((target) => pageEndpoint(target, port))
        .find((value) => value !== undefined);
      if (!endpoint)
        return yield* new AntigravityDesktopQuotaError({ reason: "clientUnavailable" });
      const socket = yield* Socket.makeWebSocket(endpoint, {
        openTimeout: "5 seconds",
        highWaterMark: 1_048_576,
      }).pipe(Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor));
      const pull = yield* Socket.readerString(socket).pipe(
        Effect.mapError(
          (cause) => new AntigravityDesktopQuotaError({ reason: "clientUnavailable", cause }),
        ),
      );
      const writer = yield* socket.writer;
      /**
       * @param id (number) The request id for this short connection.
       * @param expression (string) A fixed read-only native expression.
       * @returns (Effect.Effect) The returned CDP value, with native exceptions kept private.
       */
      const evaluate = Effect.fn("AntigravityDesktopQuota.evaluate")(function* (
        id: number,
        expression: string,
      ) {
        yield* writer
          .write(
            encodeJson({
              id,
              method: "Runtime.evaluate",
              params: { expression, awaitPromise: true, returnByValue: true, timeout: 10_000 },
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) => new AntigravityDesktopQuotaError({ reason: "clientUnavailable", cause }),
            ),
          );
        while (true) {
          const frames = yield* pull.pipe(
            Effect.mapError(
              (cause) => new AntigravityDesktopQuotaError({ reason: "clientUnavailable", cause }),
            ),
          );
          for (const text of frames) {
            const frame = yield* decodeFrame(text).pipe(
              Effect.mapError(
                (cause) =>
                  new AntigravityDesktopQuotaError({ reason: "incompatibleClient", cause }),
              ),
            );
            if (frame.id !== id) continue;
            if (
              frame.error !== undefined ||
              frame.result?.exceptionDetails !== undefined ||
              !frame.result?.result
            ) {
              return yield* new AntigravityDesktopQuotaError({ reason: "incompatibleClient" });
            }
            return frame.result.result.value;
          }
        }
      });
      yield* decodeNativeUserAgent(yield* evaluate(1, "navigator.userAgent")).pipe(
        Effect.mapError(
          (cause) => new AntigravityDesktopQuotaError({ reason: "incompatibleClient", cause }),
        ),
      );
      const result = yield* decodeNativeQuota(yield* evaluate(2, NativeQuotaExpression)).pipe(
        Effect.mapError(
          (cause) => new AntigravityDesktopQuotaError({ reason: "invalidQuota", cause }),
        ),
      );
      return yield* quotaWindows(result);
    },
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(new AntigravityDesktopQuotaError({ reason: "clientUnavailable" })),
    }),
  );

  return AntigravityDesktopQuota.of({ read });
});

/** The application supplies its filesystem, HTTP client, and WebSocket constructor. */
export const layer = Layer.effect(AntigravityDesktopQuota, make);
