import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import * as NodeVM from "node:vm";

import * as AntigravityDesktopQuota from "./AntigravityDesktopQuota.ts";

/** Synthetic local Antigravity target, never a real desktop endpoint. */
const TARGET = {
  type: "page",
  title: "Antigravity",
  url: "https://127.0.0.1:4321/c/conversation-a",
  webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/native-a",
};
/** Native protobuf and direct JSON bucket shapes, including a disabled bucket with no balance. */
const QUOTA = {
  groups: [
    {
      displayName: "Native model",
      buckets: [
        {
          bucketId: "five-hour",
          remaining: { case: "remainingFraction", value: 0.75 },
          resetTime: { seconds: 1_800_000_000n, nanos: 123_000_000 },
        },
        { bucketId: "weekly", remainingFraction: 0.25, resetTime: { seconds: "1800100000" } },
        { bucketId: "disabled", disabled: true },
      ],
    },
  ],
};
/** Validate fake-CDP requests before evaluating their expressions. */
const CdpRequest = Schema.Struct({
  id: Schema.Int,
  method: Schema.Literal("Runtime.evaluate"),
  params: Schema.Struct({
    expression: Schema.String,
    awaitPromise: Schema.Literal(true),
    returnByValue: Schema.Literal(true),
  }),
});
/** Request decoding belongs to the fake external peer. */
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(CdpRequest));

interface TestFiber {
  readonly tag: number;
  readonly memoizedProps: { readonly value: unknown };
  readonly return: TestFiber | null;
}

/**
 * @param options (object) Native account, quota, discovery, and transport behavior for this test.
 * @returns (Effect.Effect) The real reader with only filesystem, HTTP, and CDP peers replaced.
 */
const fixture = Effect.fn("AntigravityDesktopQuotaTest.fixture")(function* (
  options: {
    readonly platform?: NodeJS.Platform;
    readonly portFile?: string;
    readonly missingPort?: boolean;
    readonly targets?: unknown;
    readonly userAgent?: unknown;
    readonly email?: string | null;
    readonly afterEmail?: string | null;
    readonly omitService?: boolean;
    readonly omitStore?: boolean;
    readonly quota?: unknown;
    readonly nativeError?: string;
    readonly hangQuota?: boolean;
  } = {},
) {
  const requests: string[] = [];
  const paths: string[] = [];
  const endpoints: string[] = [];
  const refreshInputs: unknown[] = [];
  const sent = yield* Queue.unbounded<number>();
  let closed = 0;
  let email = options.email === undefined ? "current@example.test" : options.email;
  /** @returns (object) The native Redux user status at the instant it is read. */
  const getState = () => ({ userStatus: { email } });
  /**
   * @param input (unknown) The native service's refresh request.
   * @returns (Promise<object>) A native reply, optionally changing the account while it is pending.
   */
  const retrieveUserQuotaSummary = async (input: unknown) => {
    refreshInputs.push(input);
    if (options.nativeError) throw new Error(options.nativeError);
    if (options.afterEmail !== undefined) email = options.afterEmail;
    return { response: options.quota === undefined ? QUOTA : options.quota };
  };
  /** @returns (void) No conversation operation is permitted in this fixture. */
  const forkConversation = () => {
    throw new Error("Conversation operation is forbidden");
  };
  /** @returns (void) No Redux writes are permitted in this fixture. */
  const dispatch = () => {
    throw new Error("Redux writes are forbidden");
  };
  const values: unknown[] = [
    ...(options.omitService ? [] : [{ forkConversation, retrieveUserQuotaSummary }]),
    ...(options.omitStore ? [] : [{ store: { getState, dispatch } }]),
  ];
  const fiber = values.reduce<TestFiber | null>(
    (parent, value) => ({ tag: 10, memoizedProps: { value }, return: parent }),
    null,
  );
  const element = { __reactFiber$fixture: fiber };
  const document = {
    /** @returns (object) The synthetic message input carrying React's fiber link. */
    querySelector: () => element,
  };
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request.url);
      return HttpClientResponse.fromWeb(
        request,
        Response.json(options.targets === undefined ? [TARGET] : options.targets),
      );
    }),
  );
  const constructor: Socket.WebSocketConstructor["Service"] = (endpoint) => {
    endpoints.push(endpoint);
    const listeners = new Map<string, Set<(event: Socket.WebSocketEvent) => void>>();
    let isClosed = false;
    /**
     * @param type (string) The fake WebSocket event type.
     * @param event (Socket.WebSocketEvent) The frame or lifecycle notification from the fake peer.
     * @returns (void) Delivers to the current transport listeners.
     */
    const emit = (type: string, event: Socket.WebSocketEvent) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    };
    return {
      get readyState() {
        return isClosed ? 3 : 1;
      },
      /**
       * @param type (string) The transport event type.
       * @param listener (Function) The transport callback.
       * @returns (void) Registers a fake peer listener.
       */
      addEventListener(type, listener) {
        const current = listeners.get(type) ?? new Set();
        current.add(listener);
        listeners.set(type, current);
      },
      /**
       * @param type (string) The transport event type.
       * @param listener (Function) The transport callback.
       * @returns (void) Removes a fake peer listener.
       */
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
      /** @returns (void) Records resource release without touching a real socket. */
      close() {
        if (isClosed) return;
        isClosed = true;
        closed++;
        emit("close", { type: "close", code: 1000 });
      },
      /**
       * @param data (string | Uint8Array) A CDP request written by the real reader.
       * @returns (void) Executes its expression against the fake native app.
       */
      send(data) {
        const request = decodeRequest(
          typeof data === "string" ? data : new TextDecoder().decode(data),
        );
        Queue.offerUnsafe(sent, request.id);
        if (request.id === 2 && options.hangQuota) return;
        void Promise.resolve()
          .then((): unknown =>
            NodeVM.runInNewContext(request.params.expression, {
              document,
              navigator: {
                userAgent:
                  options.userAgent === undefined
                    ? "Electron Antigravity/2.0.1"
                    : options.userAgent,
              },
            }),
          )
          .then(
            (value) => {
              emit("message", { data: JSON.stringify({ method: "Runtime.consoleAPICalled" }) });
              emit("message", {
                data: JSON.stringify({ id: request.id, result: { result: { value } } }),
              });
            },
            () =>
              emit("message", {
                data: JSON.stringify({
                  id: request.id,
                  result: { exceptionDetails: { text: options.nativeError } },
                }),
              }),
          );
      },
    };
  };
  const service = yield* AntigravityDesktopQuota.AntigravityDesktopQuota.pipe(
    Effect.provide(
      AntigravityDesktopQuota.layer.pipe(
        Layer.provide([
          options.missingPort
            ? FileSystem.layerNoop({})
            : FileSystem.layerNoop({
                readFileString: (path) =>
                  Effect.sync(() => {
                    paths.push(path);
                    return options.portFile ?? "9333\n/devtools/browser/unused\n";
                  }),
              }),
          Path.layer,
          Layer.succeed(HttpClient.HttpClient, http),
          Layer.succeed(Socket.WebSocketConstructor, constructor),
          Layer.succeed(HostProcess.Platform, options.platform ?? "darwin"),
          Layer.succeed(HostProcess.HomeDirectory, "/synthetic-home"),
        ]),
      ),
    ),
  );
  return { service, requests, paths, endpoints, refreshInputs, sent, closed: () => closed };
});

describe("Antigravity desktop quota", () => {
  it.effect("reads native current-account quotas and closes the page connection", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const result = yield* test.service.read();
      expect(result).toEqual({
        email: "current@example.test",
        windows: [
          {
            id: "Native model:five-hour",
            kind: "session",
            label: "Native model (5h)",
            usedPercent: 25,
            windowDurationMins: 300,
            resetsAt: "2027-01-15T08:00:00.123Z",
          },
          {
            id: "Native model:weekly",
            kind: "weekly",
            label: "Native model (Weekly)",
            usedPercent: 75,
            windowDurationMins: 10_080,
            resetsAt: "2027-01-16T11:46:40.000Z",
          },
        ],
      });
      expect(test.paths).toEqual([
        "/synthetic-home/Library/Application Support/Antigravity/DevToolsActivePort",
      ]);
      expect(test.requests).toEqual(["http://127.0.0.1:9333/json/list"]);
      expect(test.endpoints).toEqual([TARGET.webSocketDebuggerUrl]);
      expect(test.refreshInputs).toEqual([{ forceRefresh: true }]);
      expect(test.closed()).toBe(1);
    }),
  );

  it.effect("uses the explicit weekly window and omits unused-cycle reset placeholders", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        quota: {
          groups: [
            {
              displayName: "Native model",
              buckets: [
                {
                  bucketId: "opaque",
                  window: "weekly",
                  remainingFraction: 1,
                  description: "",
                  resetTime: { seconds: 1_800_000_000 },
                },
              ],
            },
          ],
        },
      });
      const result = yield* test.service.read();
      expect(result.windows).toEqual([
        {
          id: "Native model:opaque",
          kind: "weekly",
          label: "Native model (Weekly)",
          usedPercent: 0,
          windowDurationMins: 10_080,
        },
      ]);
    }),
  );

  it.effect(
    "rejects unsupported hosts and unavailable or invalid debug port files before network access",
    () =>
      Effect.gen(function* () {
        for (const [options, reason] of [
          [{ platform: "linux" }, "unsupportedPlatform"],
          [{ missingPort: true }, "debugPortUnavailable"],
          [{ portFile: "https://external.test" }, "debugPortUnavailable"],
          [{ portFile: "65536\n" }, "debugPortUnavailable"],
        ] as const) {
          const test = yield* fixture(options);
          const error = yield* Effect.flip(test.service.read());
          expect(error.reason).toBe(reason);
          expect(test.requests).toEqual([]);
          expect(test.endpoints).toEqual([]);
        }
      }),
  );

  it.effect("connects only to an eligible local Antigravity page on the discovered CDP port", () =>
    Effect.gen(function* () {
      const homePage = yield* fixture({
        targets: [{ ...TARGET, title: "(4) Antigravity", url: "https://127.0.0.1:4321/" }],
      });
      expect((yield* homePage.service.read()).windows).toHaveLength(2);
      for (const target of [
        { ...TARGET, type: "browser" },
        { ...TARGET, url: "https://external.test/c/native" },
        { ...TARGET, url: "http://127.0.0.1:4321/c/native" },
        { ...TARGET, title: "Unrelated", url: "https://localhost:4321/other" },
        { ...TARGET, webSocketDebuggerUrl: "wss://127.0.0.1:9333/devtools/page/native" },
        { ...TARGET, webSocketDebuggerUrl: "ws://external.test:9333/devtools/page/native" },
        { ...TARGET, webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/page/native" },
        { ...TARGET, webSocketDebuggerUrl: "ws://user:secret@127.0.0.1:9333/devtools/page/native" },
        { ...TARGET, webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/native" },
      ]) {
        const test = yield* fixture({ targets: [target] });
        expect((yield* Effect.flip(test.service.read())).reason).toBe("clientUnavailable");
        expect(test.endpoints).toEqual([]);
      }
      const test = yield* fixture({ userAgent: "Electron OtherApp/2.0.1" });
      expect((yield* Effect.flip(test.service.read())).reason).toBe("incompatibleClient");
      expect(test.refreshInputs).toEqual([]);
      expect(test.closed()).toBe(1);
    }),
  );

  it.effect("requires a signed-in native store and stable identity across quota collection", () =>
    Effect.gen(function* () {
      for (const [options, reason] of [
        [{ email: null }, "notSignedIn"],
        [{ afterEmail: null }, "notSignedIn"],
        [{ afterEmail: "other@example.test" }, "invalidQuota"],
        [{ omitStore: true }, "incompatibleClient"],
        [{ omitService: true }, "incompatibleClient"],
      ] as const) {
        const test = yield* fixture(options);
        expect((yield* Effect.flip(test.service.read())).reason).toBe(reason);
        expect(test.closed()).toBe(1);
      }
    }),
  );

  it.effect("rejects malformed native quota fields instead of inventing balances", () =>
    Effect.gen(function* () {
      for (const quota of [
        { groups: [] },
        {
          groups: [
            { displayName: "Native model", buckets: [{ bucketId: "bad", remainingFraction: 1.1 }] },
          ],
        },
        {
          groups: [
            {
              displayName: "Native model",
              buckets: [{ bucketId: "bad", remainingFraction: -0.1 }],
            },
          ],
        },
        {
          groups: [
            {
              displayName: "Native model",
              buckets: [{ bucketId: "bad", remaining: { case: "credits", value: 3 } }],
            },
          ],
        },
        {
          groups: [
            {
              displayName: "Native model",
              buckets: [
                {
                  bucketId: "bad",
                  remainingFraction: 0.5,
                  resetTime: { seconds: "not-a-timestamp" },
                },
              ],
            },
          ],
        },
        {
          groups: [
            {
              displayName: "Native model",
              buckets: [
                {
                  bucketId: "bad",
                  remainingFraction: 0.5,
                  resetTime: { seconds: 1_800_000_000, nanos: 1_000_000_000 },
                },
              ],
            },
          ],
        },
        {
          groups: [
            { displayName: "Native model", buckets: [{ bucketId: "disabled", disabled: true }] },
          ],
        },
      ]) {
        const test = yield* fixture({ quota });
        expect((yield* Effect.flip(test.service.read())).reason).toBe("invalidQuota");
        expect(test.closed()).toBe(1);
      }
      const test = yield* fixture({ nativeError: "private native response with secret" });
      const error = yield* Effect.flip(test.service.read());
      expect(error.reason).toBe("incompatibleClient");
      expect(error.message).not.toContain("secret");
    }),
  );

  it.effect("times out a stalled native response and releases the connection", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ hangQuota: true });
      const pending = yield* Effect.forkChild(test.service.read());
      expect(yield* Queue.take(test.sent)).toBe(1);
      expect(yield* Queue.take(test.sent)).toBe(2);
      yield* TestClock.adjust("15 seconds");
      expect((yield* Effect.flip(Fiber.join(pending))).reason).toBe("clientUnavailable");
      expect(test.closed()).toBe(1);
    }),
  );

  it.effect("releases the connection when its caller interrupts a read", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ hangQuota: true });
      const pending = yield* Effect.forkChild(test.service.read());
      yield* Queue.take(test.sent);
      yield* Queue.take(test.sent);
      yield* Fiber.interrupt(pending);
      expect(test.closed()).toBe(1);
    }),
  );
});
