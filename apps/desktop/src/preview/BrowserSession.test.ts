import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NodeEvents from "node:events";
import { beforeEach, vi } from "vite-plus/test";

const { fromPartition, sessions } = vi.hoisted(() => ({
  fromPartition: vi.fn(),
  sessions: new Map<
    string,
    {
      readonly clearCache: ReturnType<typeof vi.fn>;
      readonly clearStorageData: ReturnType<typeof vi.fn>;
      readonly closeAllConnections: ReturnType<typeof vi.fn>;
      readonly storagePath: string | null;
      readonly getUserAgent: ReturnType<typeof vi.fn<() => string>>;
      readonly setPermissionRequestHandler: ReturnType<typeof vi.fn>;
      readonly setPermissionCheckHandler: ReturnType<typeof vi.fn>;
      readonly setUserAgent: ReturnType<typeof vi.fn>;
      readonly getSpellCheckerLanguages: ReturnType<typeof vi.fn<() => string[]>>;
      readonly availableSpellCheckerLanguages: string[];
      readonly setSpellCheckerLanguages: ReturnType<typeof vi.fn>;
      readonly webRequest: { readonly onBeforeSendHeaders: ReturnType<typeof vi.fn> };
    }
  >(),
}));

const storage = vi.hoisted(() => ({ root: "" }));

const { fromWebContents, getAllWebContents } = vi.hoisted(() => ({
  fromWebContents: vi.fn<(webContents: unknown) => unknown>(() => null),
  getAllWebContents: vi.fn<() => unknown[]>(() => []),
}));

const { appListeners } = vi.hoisted(() => ({
  appListeners: new Map<string, (...args: unknown[]) => void>(),
}));

const { getMediaAccessStatus, askForMediaAccess } = vi.hoisted(() => ({
  getMediaAccessStatus: vi.fn<(device: string) => string>(() => "granted"),
  askForMediaAccess: vi.fn<(device: string) => Promise<boolean>>(() => Promise.resolve(true)),
}));

const electronApp = vi.hoisted(() => ({
  userAgentFallback: "",
  preferredSystemLanguages: [] as string[],
}));
const defaultSession = vi.hoisted(() => ({ setUserAgent: vi.fn() }));

vi.mock("electron", () => ({
  app: {
    get userAgentFallback() {
      return electronApp.userAgentFallback;
    },
    set userAgentFallback(value: string) {
      electronApp.userAgentFallback = value;
    },
    on: (eventName: string, listener: (...args: unknown[]) => void) => {
      appListeners.set(eventName, listener);
    },
    removeListener: (eventName: string) => {
      appListeners.delete(eventName);
    },
    getPreferredSystemLanguages: () => electronApp.preferredSystemLanguages,
  },
  BrowserWindow: { fromWebContents },
  session: {
    defaultSession,
    fromPartition,
  },
  webContents: { getAllWebContents, fromId: () => undefined },
  systemPreferences: { getMediaAccessStatus, askForMediaAccess },
}));

import { ClientSettingsSchema } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ElectronApp from "../electron/ElectronApp.ts";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as BrowserSession from "./BrowserSession.ts";

const { showMessageBox, showErrorBox } = vi.hoisted(() => ({
  showMessageBox: vi.fn<
    (
      options: Electron.MessageBoxOptions,
      owner?: Electron.BrowserWindow,
    ) => number | Promise<number>
  >(() => 1),
  showErrorBox: vi.fn<(title: string, content: string) => void>(),
}));
const layerDialog = Layer.succeed(ElectronDialog.ElectronDialog, {
  pickFolder: () => Effect.die("unused"),
  pickFiles: () => Effect.die("unused"),
  showMessageBox: (options, owner) =>
    Effect.promise(async () => ({
      response: await showMessageBox(options, owner),
      checkboxChecked: false,
    })),
  showMessageBoxSync: () => Effect.die("unused"),
  showErrorBox: (title, content) => Effect.sync(() => showErrorBox(title, content)),
});
const decodeClientSettings = Schema.decodeSync(ClientSettingsSchema);
const layer = BrowserSession.layer.pipe(
  Layer.provide(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerDialog, ElectronApp.layer),
  ),
);

const layerDarwin = BrowserSession.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      layerDialog,
      ElectronApp.layer,
      Layer.succeed(HostProcess.Platform, "darwin"),
    ),
  ),
);

const selfSignedCertificate = {
  fingerprint: "sha256/self-signed",
  subjectName: "localhost",
  issuerName: "localhost",
  validStart: 1_735_776_000,
  validExpiry: 1_807_056_000,
} as Electron.Certificate;

/** Raises Electron's `certificate-error` for a preview guest in `browserSession`. */
const certificateError = (
  browserSession: unknown,
  input: {
    readonly url: string;
    readonly certificate?: Electron.Certificate;
    readonly isMainFrame?: boolean;
  },
) => {
  const listener = appListeners.get("certificate-error");
  assert.isDefined(listener, "preview sessions should handle certificate errors");
  const guest = Object.assign(new NodeEvents.EventEmitter(), {
    session: browserSession,
    hostWebContents: null,
    isDestroyed: () => false,
  });
  const event = { preventDefault: vi.fn() };
  const decision = Deferred.makeUnsafe<boolean>();
  const callback = vi.fn((trusted: boolean) => {
    Deferred.doneUnsafe(decision, Effect.succeed(trusted));
  });
  listener(
    event,
    guest,
    input.url,
    "net::ERR_CERT_AUTHORITY_INVALID",
    input.certificate ?? selfSignedCertificate,
    callback,
    input.isMainFrame ?? true,
  );
  return { guest, event, callback, trusted: Deferred.await(decision) };
};

/** Answers the certificate prompt with its "Trust…" button. */
const trustCertificateButton = (options: Electron.MessageBoxOptions): number => {
  const index = (options.buttons ?? []).findIndex((label) => label.startsWith("Trust"));
  assert.notStrictEqual(index, -1, "the certificate prompt should offer to trust");
  return index;
};

describe("BrowserSession", () => {
  beforeEach(() => {
    sessions.clear();
    appListeners.clear();
    storage.root = "";
    showErrorBox.mockReset();
    fromPartition.mockReset();
    fromPartition.mockImplementation((partition: string) => {
      const browserSession = {
        clearCache: vi.fn(() => Promise.resolve()),
        clearStorageData: vi.fn(() => Promise.resolve()),
        closeAllConnections: vi.fn(() => Promise.resolve()),
        // Like Electron, only a `persist:` partition has storage on disk.
        storagePath:
          storage.root !== "" && partition.startsWith("persist:")
            ? `${storage.root}/Partitions/${partition}`
            : null,
        getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 t3code/0.0.27"),
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        setUserAgent: vi.fn(),
        // Like Electron, a new session starts on the packaged en-US dictionary.
        getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
        availableSpellCheckerLanguages: ["de-DE", "en-GB", "en-US", "fr-FR"],
        setSpellCheckerLanguages: vi.fn(),
        webRequest: { onBeforeSendHeaders: vi.fn() },
      };
      sessions.set(partition, browserSession);
      return browserSession;
    });
  });

  it.effect("derives deterministic partitions and memoizes sessions", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;

      const partition = yield* browserSessions.getPartition("scope-a");
      const first = yield* browserSessions.getSession("scope-a");
      const second = yield* browserSessions.getSession("scope-a");

      assert.strictEqual(partition, "persist:t3code-preview-f051bb2c68cb7b2fe969");
      assert.strictEqual(first, second);
      assert.strictEqual(fromPartition.mock.calls.length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps legacy defaults disjoint from nondefault profile partitions", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;

      const legacyDefault = yield* browserSessions.getPartition("a::b");
      const nondefaultProfile = yield* browserSessions.getPartition("a::b", true, "profile");

      assert.strictEqual(legacyDefault, "persist:t3code-preview-78f0be89237d77f7a70e");
      assert.strictEqual(nondefaultProfile, "persist:t3code-preview-profile-78f0be89237d77f7a70e");
      assert.notStrictEqual(nondefaultProfile, legacyDefault);
      assert.isTrue(browserSessions.isPartition(legacyDefault));
      assert.isTrue(browserSessions.isPartition(nondefaultProfile));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("presents preview sessions and their workers as Chrome, not Electron", () =>
    Effect.gen(function* () {
      const nativeUserAgent =
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) T3Code(Alpha)/0.0.33 Chrome/146.0.7680.216 Electron/41.5.0 Safari/537.36";
      const chromeUserAgent = BrowserSession.chromeUserAgent(
        nativeUserAgent,
        process.versions.chrome ?? "",
      );
      electronApp.userAgentFallback = nativeUserAgent;
      defaultSession.setUserAgent.mockReset();
      fromPartition.mockReset();
      fromPartition.mockImplementation((partition: string) => {
        // Like Electron, a new session starts from the app-wide fallback.
        const userAgent = electronApp.userAgentFallback;
        const browserSession = {
          clearCache: vi.fn(() => Promise.resolve()),
          clearStorageData: vi.fn(() => Promise.resolve()),
          closeAllConnections: vi.fn(() => Promise.resolve()),
          storagePath: null,
          getUserAgent: vi.fn(() => userAgent),
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setUserAgent: vi.fn(),
          getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
          availableSpellCheckerLanguages: ["en-US"],
          setSpellCheckerLanguages: vi.fn(),
          webRequest: { onBeforeSendHeaders: vi.fn() },
        };
        sessions.set(partition, browserSession);
        return browserSession;
      });

      const browserSessions = yield* BrowserSession.BrowserSession;
      yield* browserSessions.getSession("scope-a");
      yield* browserSessions.getSession("scope-b", false);

      // Workers read only the fallback; a session override alone leaves them on Electron's.
      assert.strictEqual(electronApp.userAgentFallback, chromeUserAgent);
      // The app window keeps the identity it had, once, before any preview session exists.
      assert.deepStrictEqual(defaultSession.setUserAgent.mock.calls, [[nativeUserAgent]]);
      const strippedTeamsUserAgent =
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.7680.216 Safari/537.36";
      for (const browserSession of sessions.values()) {
        assert.strictEqual(browserSession.getUserAgent(), chromeUserAgent);
        assert.strictEqual(browserSession.setUserAgent.mock.calls.length, 0);
        const [, listener] = browserSession.webRequest.onBeforeSendHeaders.mock.calls[0] ?? [];
        const send = (
          url: string,
          requestHeaders: Record<string, string>,
          resourceType = "xhr",
        ) => {
          let response: { requestHeaders?: Record<string, string> } | undefined;
          listener({ url, resourceType, requestHeaders }, (next: typeof response) => {
            response = next;
          });
          return response;
        };
        assert.deepStrictEqual(
          send("https://teams.microsoft.com/v2/", { "User-Agent": chromeUserAgent }),
          {},
        );
        // If a request to a Chrome-only host still carries app/Electron tokens, strip them.
        for (const key of ["User-Agent", "user-agent"]) {
          const requestHeaders = { [key]: nativeUserAgent, Accept: "*/*" };
          assert.deepStrictEqual(send("https://teams.microsoft.com/v2/", requestHeaders), {
            requestHeaders: { [key]: strippedTeamsUserAgent, Accept: "*/*" },
          });
          assert.strictEqual(requestHeaders[key], nativeUserAgent);
        }
        for (const url of [
          "https://login.microsoftonline.com/common",
          "https://web.whatsapp.com/",
        ]) {
          assert.deepStrictEqual(send(url, { "User-Agent": nativeUserAgent }), {
            requestHeaders: { "User-Agent": strippedTeamsUserAgent },
          });
        }
        assert.deepStrictEqual(send("https://teams.microsoft.com/v2/", { Accept: "*/*" }), {});
        assert.deepStrictEqual(
          send("https://example.com/", { "User-Agent": nativeUserAgent, Accept: "*/*" }),
          {},
        );
        // Qrator-challenged sign-ins fail the reduced Chrome User-Agent and accept the app's own.
        assert.deepStrictEqual(
          send("https://login.mts.ru/", { "User-Agent": chromeUserAgent }, "mainFrame"),
          { requestHeaders: { "User-Agent": nativeUserAgent } },
        );
      }
    }).pipe(Effect.provide(layer)),
  );

  it("keeps the app User-Agent on hosts whose bot check fails a Chrome one", () => {
    const entries = [
      { pattern: "mts.ru", enabled: true },
      { pattern: ".mtsdengi.ru", enabled: true },
    ];
    for (const url of [
      "https://login.mts.ru/amserver/NUI/",
      "https://id.mts.ru/auth",
      "https://online.mtsdengi.ru/operations",
    ]) {
      assert.isTrue(BrowserSession.matchesNativeUserAgentHost(entries, url));
    }
    for (const url of [
      "https://example.com/",
      "https://mts.ru.example.com/",
      "https://notmts.ru/",
      "about:blank",
    ]) {
      assert.isFalse(BrowserSession.matchesNativeUserAgentHost(entries, url));
    }
    // A switched-off entry matches nothing; `*` covers every host the pattern spells out.
    assert.isFalse(
      BrowserSession.matchesNativeUserAgentHost(
        [{ pattern: "mts.ru", enabled: false }],
        "https://login.mts.ru/",
      ),
    );
    assert.isTrue(
      BrowserSession.matchesNativeUserAgentHost(
        [{ pattern: "*.ru", enabled: true }],
        "https://anything.example.ru/",
      ),
    );
    assert.isFalse(
      BrowserSession.matchesNativeUserAgentHost(
        [{ pattern: "*.ru", enabled: true }],
        "https://example.com/",
      ),
    );
  });

  it("drops only the app and Electron tokens, as Chrome's reduced User-Agent", () => {
    for (const [native, chrome] of [
      [
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) T3Code(Dev)/0.0 Chrome/152.0.7977.169 Electron/44.10.1 Safari/537.36",
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
      ],
      [
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) T3CodeNightly/0.1.8-nightly.20261104.4179 Chrome/152.0.7977.169 Electron/44.10.1 Safari/537.36",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
      ],
      [
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) T3CodeBeta/0.1.9 Chrome/152.0.7977.169 Electron/44.10.1 Safari/537.36",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
      ],
    ] as const) {
      assert.strictEqual(BrowserSession.chromeUserAgent(native, "152.0.7977.169"), chrome);
      assert.strictEqual(BrowserSession.chromeUserAgent(chrome, "152.0.7977.169"), chrome);
    }
  });

  it.effect("replaces the User-Agent of sessions and open tabs with the configured one", () => {
    const nativeUserAgent = "Mozilla/5.0 Chrome/146.0.7680.216 Electron/41.5.0 Safari/537.36";
    const configured = "Mozilla/5.0 Chrome/146.0.0.0 Safari/537.36";
    const layerConfigured = BrowserSession.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerDialog,
          ElectronApp.layer,
          DesktopClientSettings.layerTest(
            Option.some(
              decodeClientSettings({
                browserUserAgentPreset: "custom",
                browserUserAgent: configured,
              }),
            ),
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      fromPartition.mockReset();
      fromPartition.mockImplementation((partition: string) => {
        let userAgent = nativeUserAgent;
        const browserSession = {
          clearCache: vi.fn(() => Promise.resolve()),
          clearStorageData: vi.fn(() => Promise.resolve()),
          closeAllConnections: vi.fn(() => Promise.resolve()),
          storagePath: null,
          getUserAgent: vi.fn(() => userAgent),
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setUserAgent: vi.fn((next: string) => {
            userAgent = next;
          }),
          getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
          availableSpellCheckerLanguages: ["en-US"],
          setSpellCheckerLanguages: vi.fn(),
          webRequest: { onBeforeSendHeaders: vi.fn() },
        };
        sessions.set(partition, browserSession);
        return browserSession;
      });

      const browserSessions = yield* BrowserSession.BrowserSession;
      const created = yield* browserSessions.getSession("scope-a");
      assert.strictEqual(created.getUserAgent(), configured);

      const tab = { session: created, isDestroyed: () => false, setUserAgent: vi.fn() };
      const otherTab = { session: {}, isDestroyed: () => false, setUserAgent: vi.fn() };
      getAllWebContents.mockReturnValue([tab, otherTab]);

      yield* browserSessions.setUserAgent({
        browserUserAgentPreset: "native",
        browserUserAgent: configured,
      });
      assert.strictEqual(created.getUserAgent(), nativeUserAgent);
      assert.deepStrictEqual(tab.setUserAgent.mock.calls, [[nativeUserAgent]]);
      assert.strictEqual(otherTab.setUserAgent.mock.calls.length, 0);

      yield* browserSessions.setUserAgent({
        browserUserAgentPreset: "custom",
        browserUserAgent: configured,
      });
      assert.strictEqual(created.getUserAgent(), configured);
      assert.deepStrictEqual(tab.setUserAgent.mock.calls.at(-1), [configured]);
      getAllWebContents.mockReturnValue([]);
    }).pipe(Effect.provide(layerConfigured));
  });

  it.effect("adds the renderer's client hints to secure navigations, which Electron omits", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const [, listener] =
        sessions.get(partition)?.webRequest.onBeforeSendHeaders.mock.calls[0] ?? [];
      const send = (url: string, resourceType: string, requestHeaders: Record<string, string>) => {
        let response: { requestHeaders?: Record<string, string> } | undefined;
        listener({ url, resourceType, requestHeaders }, (next: typeof response) => {
          response = next;
        });
        return response;
      };
      const hints = BrowserSession.lowEntropyClientHints(
        process.versions.chrome ?? "",
        yield* HostProcess.Platform,
      );

      for (const [url, resourceType] of [
        ["https://example.com/login", "mainFrame"],
        ["http://localhost:3000/", "subFrame"],
        ["http://127.0.0.1:3000/", "mainFrame"],
      ] as const) {
        assert.deepStrictEqual(send(url, resourceType, { Accept: "text/html" }), {
          requestHeaders: { Accept: "text/html", ...hints },
        });
      }
      // Chromium sends no hints to insecure origins, and subresources already carry the renderer's own.
      assert.deepStrictEqual(send("http://example.com/", "mainFrame", {}), {});
      assert.deepStrictEqual(send("https://example.com/api", "xhr", {}), {});
      assert.deepStrictEqual(
        send("https://example.com/", "mainFrame", { "Sec-CH-UA": '"Chromium";v="1"' }),
        {},
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("grants preview permissions through both the request and check handlers", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");

      const browserSession = sessions.get(partition);
      assert.isDefined(browserSession);

      const requestHandler = browserSession.setPermissionRequestHandler.mock.calls[0]?.[0];
      const checkHandler = browserSession.setPermissionCheckHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);
      assert.isFunction(checkHandler);

      const requestAllows = (permission: string): boolean => {
        let granted: boolean | undefined;
        requestHandler(null, permission, (value: boolean) => {
          granted = value;
        });
        assert.isDefined(granted);
        return granted;
      };

      for (const permission of [
        "clipboard-sanitized-write",
        "fullscreen",
        "pointerLock",
        "loopback-network",
      ]) {
        assert.isTrue(requestAllows(permission), `request handler should allow ${permission}`);
        assert.isTrue(
          checkHandler(null, permission) as boolean,
          `check handler should allow ${permission}`,
        );
      }

      // `clipboard-write` is not a real Electron permission — the async write API
      // uses `clipboard-sanitized-write` — so the stale name must not be granted,
      // and unrelated permissions stay denied.
      for (const permission of [
        "clipboard-write",
        "notifications",
        "midi",
        "local-network",
        "local-network-access",
      ]) {
        assert.isFalse(requestAllows(permission), `request handler should deny ${permission}`);
        assert.isFalse(
          checkHandler(null, permission) as boolean,
          `check handler should deny ${permission}`,
        );
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("opens custom-scheme links externally only after the user confirms", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const requestHandler =
        sessions.get(partition)?.setPermissionRequestHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);

      const request = (externalURL: string) =>
        Effect.callback<boolean>((resume) => {
          requestHandler(
            null,
            "openExternal",
            (granted: boolean) => resume(Effect.succeed(granted)),
            { externalURL },
          );
        });

      showMessageBox.mockReset();
      showMessageBox.mockReturnValueOnce(0).mockReturnValueOnce(1);
      assert.isTrue(yield* request("slack://open?team=T1"));
      assert.isFalse(yield* request("zoommtg://zoom.us/join"));
      assert.strictEqual(showMessageBox.mock.calls.length, 2);

      for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,x"]) {
        assert.isFalse(yield* request(url), `${url} must never open externally`);
      }
      assert.strictEqual(showMessageBox.mock.calls.length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    {
      permission: "clipboard-read",
      description: "see text and images copied to the clipboard",
    },
  ])("asks once per origin before granting $permission", ({ permission, description }) =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      assert.isDefined(browserSession);
      const requestHandler = browserSession.setPermissionRequestHandler.mock.calls[0]?.[0];
      const checkHandler = browserSession.setPermissionCheckHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);
      assert.isFunction(checkHandler);

      const requestPermission = (requestingUrl: string) =>
        Effect.callback<boolean>((resume) => {
          requestHandler(null, permission, (granted: boolean) => resume(Effect.succeed(granted)), {
            requestingUrl,
            isMainFrame: true,
          });
        });
      const checkPermission = (origin: string): boolean =>
        checkHandler(null, permission, origin, {}) as boolean;

      showMessageBox.mockReset();
      showMessageBox.mockReturnValueOnce(0).mockReturnValueOnce(1);

      assert.isFalse(checkPermission("https://allowed.test"));
      assert.isTrue(yield* requestPermission("https://allowed.test/page"));
      assert.strictEqual(showMessageBox.mock.calls.length, 1);
      assert.strictEqual(
        showMessageBox.mock.calls[0]?.[0].message,
        `https://allowed.test wants to ${description}`,
      );
      assert.deepStrictEqual(showMessageBox.mock.calls[0]?.[0].buttons, ["Allow", "Block"]);
      // Enter must not accept a prompt the page raised while the user was typing.
      assert.strictEqual(showMessageBox.mock.calls[0]?.[0].defaultId, 1);

      assert.isTrue(yield* requestPermission("https://allowed.test/other"));
      assert.isTrue(checkPermission("https://allowed.test"));

      assert.isFalse(yield* requestPermission("https://blocked.test/"));
      assert.isFalse(yield* requestPermission("https://blocked.test/again"));
      assert.isFalse(checkPermission("https://blocked.test"));
      assert.isTrue(checkPermission("https://allowed.test"));
      assert.strictEqual(showMessageBox.mock.calls.length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks once per origin and device before a page uses the camera", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      assert.isDefined(browserSession);
      const requestHandler = browserSession.setPermissionRequestHandler.mock.calls[0]?.[0];
      const checkHandler = browserSession.setPermissionCheckHandler.mock.calls[0]?.[0];

      const requestMedia = (requestingUrl: string, mediaTypes: ReadonlyArray<string>) =>
        Effect.callback<boolean>((resume) => {
          requestHandler(null, "media", (granted: boolean) => resume(Effect.succeed(granted)), {
            requestingUrl,
            securityOrigin: requestingUrl,
            mediaTypes,
            isMainFrame: true,
          });
        });
      const checkMedia = (origin: string, mediaType: string): boolean =>
        checkHandler(null, "media", origin, { mediaType }) as boolean;

      showMessageBox.mockReset();
      showMessageBox.mockReturnValueOnce(0).mockReturnValueOnce(1).mockReturnValueOnce(1);
      getMediaAccessStatus.mockReturnValue("granted");

      assert.isFalse(checkMedia("https://allowed.test", "video"));
      assert.isTrue(yield* requestMedia("https://allowed.test/scan", ["video"]));
      assert.strictEqual(
        showMessageBox.mock.calls[0]?.[0].message,
        "https://allowed.test wants to use your camera",
      );
      assert.isTrue(yield* requestMedia("https://allowed.test/again", ["video"]));
      assert.isTrue(checkMedia("https://allowed.test", "video"));
      assert.isFalse(checkMedia("https://allowed.test", "audio"));
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      assert.isFalse(yield* requestMedia("https://blocked.test/", ["video", "audio"]));
      assert.isFalse(yield* requestMedia("https://blocked.test/", ["audio"]));
      assert.isFalse(checkMedia("https://blocked.test", "video"));
      assert.strictEqual(showMessageBox.mock.calls.length, 2);

      assert.isFalse(yield* requestMedia("https://allowed.test/", ["video", "audio"]));
      assert.strictEqual(
        showMessageBox.mock.calls[2]?.[0].message,
        "https://allowed.test wants to use your microphone",
      );
      assert.isTrue(yield* requestMedia("https://allowed.test/", ["video"]));
      assert.isTrue(checkMedia("https://allowed.test", "video"));
      assert.isFalse(yield* requestMedia("https://allowed.test/", []));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks macOS for the device after the user allows a page", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const requestHandler =
        sessions.get(partition)?.setPermissionRequestHandler.mock.calls[0]?.[0];
      assert.isFunction(requestHandler);
      const requestMedia = (requestingUrl: string, mediaTypes: ReadonlyArray<string>) =>
        Effect.callback<boolean>((resume) => {
          requestHandler(null, "media", (granted: boolean) => resume(Effect.succeed(granted)), {
            requestingUrl,
            securityOrigin: requestingUrl,
            mediaTypes,
            isMainFrame: true,
          });
        });

      showMessageBox.mockReset();
      showMessageBox.mockReturnValue(0);
      askForMediaAccess.mockReset();
      askForMediaAccess.mockResolvedValue(true);
      getMediaAccessStatus.mockReset();
      getMediaAccessStatus.mockReturnValue("not-determined");

      // A device macOS has not decided yet: ask the OS, which adds T3 Code to Privacy & Security.
      assert.isTrue(yield* requestMedia("https://first.test/", ["video"]));
      assert.deepStrictEqual(askForMediaAccess.mock.calls, [["camera"]]);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      // macOS denied one of two devices: the page gets nothing and the user learns where to fix it.
      askForMediaAccess.mockReset();
      getMediaAccessStatus.mockImplementation((device) =>
        device === "camera" ? "not-determined" : "denied",
      );
      const recoveryShown = yield* Deferred.make<void>();
      const recoveryAnswer = Promise.withResolvers<number>();
      showMessageBox.mockImplementation((options) => {
        if (options.message.startsWith("macOS blocked")) {
          Deferred.doneUnsafe(recoveryShown, Effect.void);
          return recoveryAnswer.promise;
        }
        return 0;
      });
      assert.isFalse(yield* requestMedia("https://second.test/", ["video", "audio"]));
      assert.strictEqual(askForMediaAccess.mock.calls.length, 0);
      yield* Deferred.await(recoveryShown);
      assert.strictEqual(showMessageBox.mock.calls.length, 3);
      assert.strictEqual(
        showMessageBox.mock.calls[1]?.[0].message,
        "https://second.test wants to use your camera and microphone",
      );
      // Only the microphone is blocked, so the message does not send the user looking for Camera.
      assert.strictEqual(
        showMessageBox.mock.calls[2]?.[0].message,
        "macOS blocked T3 Code from using your microphone",
      );
      assert.isFalse(yield* requestMedia("https://second.test/", ["video", "audio"]));
      assert.strictEqual(showMessageBox.mock.calls.length, 3);
      recoveryAnswer.resolve(0);
      const checkHandler = sessions.get(partition)?.setPermissionCheckHandler.mock.calls[0]?.[0];
      assert.isFalse(checkHandler(null, "media", "https://second.test", { mediaType: "audio" }));
      getMediaAccessStatus.mockReturnValue("granted");
      assert.isTrue(checkHandler(null, "media", "https://second.test", { mediaType: "audio" }));
    }).pipe(Effect.provide(layerDarwin)),
  );

  it.effect("clears a partition whose session has not been opened yet", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-untouched");

      assert.isUndefined(sessions.get(partition));
      yield* browserSessions.clearCookies([partition]);
      assert.isUndefined(sessions.get(partition));

      yield* browserSessions.getSession("scope-untouched");
      const other = yield* browserSessions.getSession("scope-other");
      yield* browserSessions.clearCookies([partition]);

      const created = sessions.get(partition);
      assert.isDefined(created);
      assert.strictEqual(created.clearStorageData.mock.calls.length, 1);
      assert.deepStrictEqual(created.clearStorageData.mock.calls[0]?.[0], {
        storages: ["cookies", "localstorage", "indexdb", "serviceworkers", "cachestorage"],
      });
      assert.strictEqual(vi.mocked(other.clearStorageData).mock.calls.length, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks before trusting an untrusted certificate and remembers the approval", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);

      showMessageBox.mockReset();
      showMessageBox.mockImplementation(trustCertificateButton);
      const first = certificateError(browserSession, { url: "https://localhost:18443/" });
      assert.strictEqual(first.event.preventDefault.mock.calls.length, 1);
      assert.isTrue(yield* first.trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      // The approval covers this origin, port, and certificate in this profile.
      const again = certificateError(browserSession, { url: "https://localhost:18443/other" });
      assert.isTrue(yield* again.trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);
      // Its sockets reach the same TLS endpoint, and cannot ask on their own.
      const socket = certificateError(browserSession, {
        url: "wss://localhost:18443/hmr",
        isMainFrame: false,
      });
      assert.isTrue(yield* socket.trusted);
      const otherSocket = certificateError(browserSession, {
        url: "wss://localhost:18444/hmr",
        isMainFrame: false,
      });
      assert.isFalse(yield* otherSocket.trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      showMessageBox.mockReset();
      showMessageBox.mockReturnValue(1);
      const otherPort = certificateError(browserSession, { url: "https://localhost:18444/" });
      assert.isFalse(yield* otherPort.trusted);
      const renewed = certificateError(browserSession, {
        url: "https://localhost:18443/",
        certificate: { ...selfSignedCertificate, fingerprint: "sha256/renewed" },
      });
      assert.isFalse(yield* renewed.trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 2);

      // A Session that is not a preview profile keeps Electron's denial.
      const appSession = certificateError({}, { url: "https://localhost:18443/" });
      assert.strictEqual(appSession.event.preventDefault.mock.calls.length, 0);
      assert.strictEqual(appSession.callback.mock.calls.length, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("revokes certificate approvals when cookies are cleared, not the cache", () =>
    Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const browserSession = sessions.get(partition);
      const url = "https://localhost:18443/";

      showMessageBox.mockReset();
      showMessageBox.mockImplementation(trustCertificateButton);
      assert.isTrue(yield* certificateError(browserSession, { url }).trusted);

      yield* browserSessions.clearCache([partition]);
      assert.isTrue(yield* certificateError(browserSession, { url }).trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);

      // A failed storage clear still forgets the approvals the user asked to clear.
      browserSession!.clearStorageData.mockRejectedValueOnce(new Error("disk busy"));
      const failure = yield* browserSessions.clearCookies([partition]).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "BrowserSessionStorageClearError");
      showMessageBox.mockReset();
      showMessageBox.mockReturnValue(1);
      assert.isFalse(yield* certificateError(browserSession, { url }).trusted);
      assert.strictEqual(showMessageBox.mock.calls.length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("remembers approvals across restarts, but not incognito ones", () =>
    Effect.gen(function* () {
      storage.root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const url = "https://localhost:18443/";
      const approve = Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        const persistent = yield* browserSessions.getPartition("scope-a");
        const incognito = yield* browserSessions.getPartition("scope-a", false);
        yield* browserSessions.getSession("scope-a");
        yield* browserSessions.getSession("scope-a", false);
        showMessageBox.mockReset();
        showMessageBox.mockImplementation(trustCertificateButton);
        assert.isTrue(yield* certificateError(sessions.get(persistent), { url }).trusted);
        assert.isTrue(yield* certificateError(sessions.get(incognito), { url }).trusted);
        return { persistent, incognito };
      });
      const { persistent, incognito } = yield* approve.pipe(Effect.provide(layer));

      // A restarted app gets fresh Session objects and reads approvals from disk.
      sessions.clear();
      appListeners.clear();
      yield* Effect.gen(function* () {
        const browserSessions = yield* BrowserSession.BrowserSession;
        yield* browserSessions.getSession("scope-a");
        yield* browserSessions.getSession("scope-a", false);
        showMessageBox.mockReset();
        showMessageBox.mockReturnValue(1);
        assert.isTrue(yield* certificateError(sessions.get(persistent), { url }).trusted);
        assert.strictEqual(showMessageBox.mock.calls.length, 0);
        assert.isFalse(yield* certificateError(sessions.get(incognito), { url }).trusted);
        assert.strictEqual(showMessageBox.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("adds Chrome Client Hints to secure requests and a device's to its guest", () => {
    const layerChrome = BrowserSession.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerDialog,
          ElectronApp.layer,
          DesktopClientSettings.layerTest(
            Option.some(decodeClientSettings({ browserUserAgentPreset: "chrome" })),
          ),
        ),
      ),
    );
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, "chrome");
    Object.defineProperty(process.versions, "chrome", { value: "152.0.1.2", configurable: true });
    return Effect.gen(function* () {
      const browserSessions = yield* BrowserSession.BrowserSession;
      const partition = yield* browserSessions.getPartition("scope-a");
      yield* browserSessions.getSession("scope-a");
      const [, listener] =
        sessions.get(partition)?.webRequest.onBeforeSendHeaders.mock.calls[0] ?? [];
      const send = (
        url: string,
        requestHeaders: Record<string, string>,
        webContentsId?: number,
        resourceType = "xhr",
      ) => {
        let response: { requestHeaders?: Record<string, string> } | undefined;
        listener({ url, requestHeaders, webContentsId, resourceType }, (next: typeof response) => {
          response = next;
        });
        return response;
      };

      assert.deepInclude(send("https://example.com/", { Accept: "*/*" })?.requestHeaders, {
        "sec-ch-ua": '"Not?A_Brand";v="24", "Chromium";v="152", "Google Chrome";v="152"',
        "sec-ch-ua-mobile": "?0",
      });
      assert.deepStrictEqual(send("https://example.com/", { "Sec-CH-UA": "kept" }), {});
      assert.deepStrictEqual(send("http://example.com/", { Accept: "*/*" }), {});

      yield* browserSessions.emulateDevice(42, "iphone-14-pro-max");
      for (const url of ["https://example.com/", "http://localhost:3000/"]) {
        const emulated = send(
          url,
          { "User-Agent": "desktop", "Sec-CH-UA-Mobile": "?0" },
          42,
        )?.requestHeaders;
        assert.include(emulated?.["User-Agent"], "iPhone");
        assert.strictEqual(emulated?.["Sec-CH-UA-Mobile"], "?1");
        assert.deepStrictEqual(
          Object.entries(emulated ?? {})
            .filter(([name]) => name.toLowerCase() === "sec-ch-ua-mobile")
            .map(([, value]) => value),
          ["?1"],
        );
        assert.strictEqual(emulated?.["sec-ch-ua-platform"], '"iOS"');
      }
      assert.deepStrictEqual(send("https://example.com/", { "Sec-CH-UA": "kept" }, 7), {});
      assert.isUndefined(yield* browserSessions.documentDevice(42));
      send("https://example.com/page", {}, 42, "mainFrame");
      assert.deepStrictEqual(yield* browserSessions.documentDevice(42), {
        url: "https://example.com/page",
        presetId: "iphone-14-pro-max",
      });
      yield* browserSessions.emulateDevice(42, null);
      assert.deepStrictEqual(send("https://example.com/", { "Sec-CH-UA": "kept" }, 42), {});
      send("https://example.com/next", {}, 42, "mainFrame");
      assert.strictEqual((yield* browserSessions.documentDevice(42))?.presetId, null);
      yield* browserSessions.setUserAgent({
        browserUserAgentPreset: "custom",
        browserUserAgent: "Custom browser",
      });
      assert.deepStrictEqual(
        send("https://example.com/", { "User-Agent": "Custom browser" }, 7, "mainFrame"),
        {},
      );
    }).pipe(
      Effect.provide(layerChrome),
      Effect.ensuring(
        Effect.sync(() => {
          if (descriptor) Object.defineProperty(process.versions, "chrome", descriptor);
          else Reflect.deleteProperty(process.versions, "chrome");
        }),
      ),
    );
  });
});
