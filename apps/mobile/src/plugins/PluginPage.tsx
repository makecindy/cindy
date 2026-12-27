import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import WebView, { type WebViewMessageEvent } from "react-native-webview";
import { useIsFocused } from "expo-router";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useTranslation } from "react-i18next";
import type {
  PluginPageAsset,
  PluginPageConfirm,
  PluginPageDocument,
  PluginPagePoll,
  PluginPageSurface,
  PluginDirectoryRequest,
  PluginNativeIntent as NativeIntent,
  PluginPageFetchResult,
  PluginModelPickerRequest,
} from "@cindy/device-link";
import { Text } from "@/components/AppText";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from "@/auth/authOwnerGeneration";
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { invokePlugin, loadPluginPageAssets } from "./pluginClient";
import type { PluginAlertControl } from "@/notifications/pluginAlertGate";
import { createPluginPagePoll } from "./pluginPagePoll";
import { PluginNativeIntent } from "./PluginNativeIntent";
import { canPausePreview, usePluginPreviewResume } from "./usePluginPreviewResume";
import { PluginDirectoryPicker } from "./PluginDirectoryPicker";
import { PluginModelPicker } from './PluginModelPicker';
import { pluginPageHtml } from "./pluginPageHtml";
import { softFocusRingColor } from "./pluginFocusRing";

export const PLUGIN_PAGE_LOAD_TIMEOUT_MS = 30_000;

function pageColors(colors: ThemeColors) {
  const focusRingSoft = softFocusRingColor(colors.inputCaret);
  return {
    background: colors.surface,
    surface: colors.surface,
    "surface-elevated": colors.surfaceElevated,
    "surface-chip": colors.surfaceChip,
    "text-primary": colors.textPrimary,
    "text-secondary": colors.textSecondary,
    "text-tertiary": colors.textTertiary,
    "text-placeholder": colors.textPlaceholder,
    border: colors.border,
    "border-strong": colors.borderStrong,
    "status-error": colors.statusError,
    "status-done": colors.statusDone,
    ...(colors.inputCaret ? { "focus-ring": colors.inputCaret } : {}),
    ...(focusRingSoft ? { "focus-ring-soft": focusRingSoft } : {}),
  };
}

export function PluginPage({
  deviceId,
  pluginId,
  surface,
  onTask,
  visible = true,
  registerBack,
  onTitle,
  onLoaded,
}: {
  deviceId: string;
  pluginId: string;
  surface: PluginPageSurface;
  visible?: boolean;
  registerBack?(handler: (() => void) | null): void;
  onTitle?(title: string): void;
  onLoaded?(alerts?: PluginAlertControl): void;
  onTask(id: string): void;
}) {
  const { t } = useTranslation();
  const { invoke, status, onRemoteResourceChanged } = useDeviceLink();
  const { mode, colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const routeFocused = useIsFocused(),
    focused = routeFocused && visible;
  const webview = useRef<WebView>(null);
  const loadedCallback = useRef(onLoaded);
  loadedCallback.current = onLoaded;
  const draftOwner = useRef(getMobileAuthOwner()).current;
  const draftQueue = useRef(Promise.resolve());
  const [attempt, setAttempt] = useState(0);
  const scope = JSON.stringify([deviceId, pluginId, surface, attempt]);
  const posted = useRef<(() => void) | null>(null);
  const [content, setContent] = useState<{
    scope: string;
    document: PluginPageDocument;
    assets: Record<string, PluginPageAsset>;
    dispose(): void;
    current(): boolean;
  }>();
  const [error, setError] = useState(false);
  const [nativeIntent, setNativeIntent] = useState<NativeIntent>();
  const hasPreview = useEffectEvent(() => nativeIntent?.kind === "preview");
  const { onAppState, onReceipt, reconnecting, confirmed, retaining } = usePluginPreviewResume(
    focused && nativeIntent?.kind === "preview" ? nativeIntent.id : undefined, () => setNativeIntent(undefined),
  );
  const waitingForPreview = useEffectEvent(() => reconnecting && status !== "online");
  const taskIntent = useRef<string | undefined>(undefined);
  const [directoryRequest, setDirectoryRequest] =
    useState<PluginDirectoryRequest>();
  const [confirm, setConfirm] = useState<PluginPageConfirm>();
  const [modelPicker, setModelPicker] = useState<PluginModelPickerRequest>();
  const completedModelPickers = useRef(new Set<string>());
  const [answering, setAnswering] = useState(false);
  const [notice, setNotice] = useState("");
  const focusedRef = useRef(focused);
  const delivery = useRef(0);
  focusedRef.current = focused;
  const rendered = useRef(false);
  const postToPage = useCallback(
    (value: unknown) => {
      webview.current?.postMessage(
        JSON.stringify({
          ...(value as Record<string, unknown>),
          deliveryId: ++delivery.current,
        }),
      );
    },
    [],
  );
  const send = useCallback((value: unknown) => {
    if (rendered.current) postToPage(value);
  }, [postToPage]);
  const request = useRef<
    (<T>(action: string, input?: Record<string, unknown>) => Promise<T>) | null
  >(null);
  const documentRef = useRef<PluginPageDocument | undefined>(undefined);
  const syncPage = useRef<(() => void) | null>(null);
  const firstPoll = useRef(true);
  const cursor = useRef(0);

  useEffect(() => {
    const owner = draftOwner;
    let started = false;
    let disposed = false;
    let releaseBadge: (() => void) | undefined;
    let loadTimer: ReturnType<typeof setTimeout> | undefined;
    let loadAbandoned = false;
    let page: PluginPageDocument | undefined;
    let generation = 0;
    const current = () => !disposed && isMobileAuthOwnerCurrent(owner);
    const visible = () =>
      current() && focusedRef.current && AppState.currentState === "active";
    const clearLoadDeadline = () => {
      if (loadTimer) clearTimeout(loadTimer);
      loadTimer = undefined;
    };
    const armLoadDeadline = () => {
      clearLoadDeadline();
      loadTimer = setTimeout(() => {
        loadTimer = undefined;
        if (!visible()) return;
        loadAbandoned = true;
        setError(true);
      }, PLUGIN_PAGE_LOAD_TIMEOUT_MS);
    };
    const close = (document: PluginPageDocument) => {
      if (isMobileAuthOwnerCurrent(owner))
        void invokePlugin(invoke, deviceId, pluginId, "close", {
          pageId: document.pageId,
        }).catch(() => {});
    };
    const call = <T,>(action: string, input: Record<string, unknown> = {}) =>
      invokePlugin<T>(
        (device, channel, args) =>
          invoke(device, channel, args, {
            preSend: () => {
              if (
                !current() ||
                ([
                  `open:${surface}`,
                  "asset",
                  "poll",
                  "post",
                  "fetch",
                  "media:open",
                  "answer",
                  "answer-directory",
                  "answer-model-picker",
                  "intent:ack",
                  "preview:fetch",
                  "seen",
                  "badge-alerts",
                ].includes(action) &&
                  !visible())
              )
                throw new Error("PLUGIN_PAGE_CLOSED");
            },
          }),
        deviceId,
        pluginId,
        action,
        { ...input, ...(page ? { pageId: page.pageId } : {}) },
      );
    request.current = call;
    documentRef.current = undefined;
    cursor.current = 0;
    rendered.current = false;
    firstPoll.current = true;
    let lastUnread: PluginPagePoll["unreadAt"];
    setContent(undefined);
    setError(false);
    setConfirm(undefined);
    setAnswering(false);
    setDirectoryRequest(undefined);
    setModelPicker(undefined);
    completedModelPickers.current.clear();
    setNativeIntent(undefined);
    const poll = createPluginPagePoll(() => visible() && !!page && rendered.current, async () => {
      if (waitingForPreview()) return;
      const startedIn = generation;
      try {
        const result = await call<PluginPagePoll>("poll", {
          after: cursor.current,
        });
        if (!visible() || generation !== startedIn) return;
        if (
          !result ||
          !Array.isArray(result.events) ||
          !Array.isArray(result.confirms)
        )
          throw new Error("PLUGIN_PAGE_INVALID");
        if (firstPoll.current || result.events.length || result.unreadAt !== lastUnread) {
          send({
            type: "events",
            events: result.events,
            unreadAt: result.unreadAt,
          });
          firstPoll.current = false;
          lastUnread = result.unreadAt;
        }
        setConfirm(result.confirms[0]);
        setDirectoryRequest(result.directories?.[0]);
        setModelPicker(result.modelPickers?.find(value => !completedModelPickers.current.has(value.requestId)));
        onReceipt();
        setNativeIntent(result.intents?.[0]);
        if (result.notifications?.length)
          setNotice(result.notifications.at(-1)!.text);
        setError(false);
      } catch {
        if (generation === startedIn && visible() && !retaining()) setError(true);
      }
    });
    posted.current = poll.posted;
    const load = async () => {
      armLoadDeadline();
      try {
        const opened = await call<PluginPageDocument>(`open:${surface}`, { modelPickerRemoteSources: true });
        if (!current() || loadAbandoned) {
          close(opened);
          return;
        }
        const { badgeUpdates, badgeAlerts, ...document } = opened;
        page = document;
        armLoadDeadline();
        const assets = await loadPluginPageAssets(
          page,
          async (path, offset) => {
            const chunk = await call<PluginPageAsset>("asset", { path, offset });
            if (current() && !loadAbandoned) armLoadDeadline();
            return chunk;
          },
          () => visible() && !loadAbandoned,
        );
        if (!visible() || loadAbandoned) return;
        clearLoadDeadline();
        documentRef.current = page;
        setContent({ document, assets, scope, dispose, current });
        if (badgeUpdates === true && surface === "panel" && onRemoteResourceChanged) {
          releaseBadge = onRemoteResourceChanged((device, event) => {
            if (device === deviceId && event.collectionId === "plugins" &&
                event.pluginBadge?.instance === document.pluginId && event.pluginBadge.unread)
              poll.posted();
          });
        }
        const bound = () => current() && documentRef.current === document && request.current === call;
        loadedCallback.current?.(
          badgeUpdates === true && surface === "panel" && typeof badgeAlerts === "boolean"
            ? {
                pageId: document.pageId,
                enabled: badgeAlerts,
                bound,
                current: () => visible() && bound(),
                write: (enabled) => call<{ enabled: boolean }>("badge-alerts", { enabled }),
              }
            : undefined,
        );
      } catch {
        clearLoadDeadline();
        if (visible() && !loadAbandoned) setError(true);
      }
    };
    const sync = () => {
      if (!current()) return;
      if (!visible()) {
        poll.pause();
        generation++;
        setConfirm(undefined);
        setDirectoryRequest(undefined);
        setModelPicker(undefined);
        if (focusedRef.current && hasPreview() && canPausePreview(AppState.currentState)) return;
        setNativeIntent(undefined);
        if (documentRef.current) void call("suspend").catch(() => {});
        else if (started) {
          disposed = true;
          setAttempt((n) => n + 1);
        }
      } else if (!started) {
        started = true;
        void load();
      } else {
        poll.ready();
      }
    };
    syncPage.current = sync;
    const foreground = AppState.addEventListener("change", (state) => {
      onAppState(state);
      send({
        type: "lifecycle",
        active: state === "active" && focusedRef.current && !hasPreview(),
      });
      sync();
    });
    const dispose = () => {
      if (request.current !== call) return;
      disposed = true;
      loadAbandoned = true;
      clearLoadDeadline();
      documentRef.current = undefined;
      request.current = null;
      syncPage.current = null;
      rendered.current = false;
      posted.current = null;
      poll.dispose();
      releaseBadge?.();
      foreground.remove();
      if (page) close(page);
    };
    sync();
    return dispose;
  }, [deviceId, pluginId, surface, attempt, invoke, send, draftOwner, scope, onRemoteResourceChanged]);
  useEffect(() => {
    send({
      type: "lifecycle",
      active: focused && AppState.currentState === "active",
    });
    syncPage.current?.();
  }, [focused]);
  useEffect(() => () => registerBack?.(null), [registerBack]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 4_000);
    return () => clearTimeout(timer);
  }, [notice]);
  const closeIntent = async () => {
    const call = request.current;
    if (!call || !nativeIntent) return false;
    try {
      await call("intent:ack", { intentId: nativeIntent.id });
      if (call !== request.current) return false;
      setNativeIntent(undefined);
      return true;
    } catch {
      if (call === request.current) {
        setNativeIntent(undefined);
        setError(true);
      }
      return false;
    }
  };
  useEffect(() => {
    if (
      nativeIntent?.kind !== "task" ||
      !focused ||
      taskIntent.current === nativeIntent.id
    )
      return;
    taskIntent.current = nativeIntent.id;
    void closeIntent().then((acknowledged) => {
      if (
        acknowledged &&
        focusedRef.current &&
        isMobileAuthOwnerCurrent(draftOwner)
      )
        onTask(nativeIntent.taskId);
    });
  }, [nativeIntent?.id, focused]);
  useEffect(() => {
    const call = request.current;
    if (
      !call ||
      !focused ||
      !documentRef.current ||
      AppState.currentState !== "active"
    )
      return;
    const hidden = !!nativeIntent && nativeIntent.kind !== "task";
    send({ type: "lifecycle", active: !hidden });
    void call("cover", { hidden }).catch(() => {
      if (request.current === call) setError(true);
    });
  }, [nativeIntent?.id, focused]);
  const appearance = useRef({ mode, colors });
  appearance.current = { mode, colors };
  const html = useMemo(
    () =>
      content?.scope === scope && content.current()
        ? pluginPageHtml({
            document: content.document,
            assets: content.assets,
            theme: appearance.current.mode,
            colors: pageColors(appearance.current.colors),
          })
        : "",
    [content, scope],
  );
  useEffect(
    () =>
      send({
        type: "theme",
        theme: mode,
        colors: pageColors(colors),
      }),
    [send, mode, colors],
  );
  const answer = async (confirmed: boolean) => {
    if (!confirm || answering || !request.current) return;
    const call = request.current;
    setAnswering(true);
    try {
      await call("answer", { confirmId: confirm.id, confirmed });
      if (request.current === call) setConfirm(undefined);
    } catch {
      if (request.current === call) {
        setError(true);
        setConfirm(undefined);
      }
    } finally {
      if (request.current === call) setAnswering(false);
    }
  };
  const onMessage = async (event: WebViewMessageEvent) => {
    if (!content?.current() || !request.current) return;
    let message: Record<string, unknown>;
    try {
      if (event.nativeEvent.data.length > 65_536) return;
      message = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    const call = request.current,
      pageId = documentRef.current?.pageId;
    if (
      !message ||
      typeof message !== "object" ||
      !pageId ||
      message.pageId !== pageId
    )
      return;
    const current = () =>
      content.current() && request.current === call && documentRef.current?.pageId === pageId;
    const reply = (value: unknown) => {
      if (current()) postToPage(value);
    };
    try {
      if (message.type === "draft:get" || message.type === "draft:set") {
        if (
          typeof message.id !== "string" ||
          message.id.length > 64 ||
          typeof message.key !== "string" ||
          !/^[a-zA-Z0-9._-]{1,64}$/.test(message.key)
        )
          return;
        const key = `cindy.pluginDraft.v1.${JSON.stringify([draftOwner.accountKey, deviceId, pluginId, surface, message.key])}`;
        const operation = draftQueue.current.then(async () => {
          if (!current() || !isMobileAuthOwnerCurrent(draftOwner))
            throw new Error("PLUGIN_PAGE_CLOSED");
          if (message.type === "draft:set") {
            const json = JSON.stringify(message.value);
            if (typeof json !== "string" || json.length > 48 * 1024)
              throw new Error("PLUGIN_DRAFT_TOO_LARGE");
            await AsyncStorage.setItem(key, json);
            return null;
          }
          const json = await AsyncStorage.getItem(key);
          if (!isMobileAuthOwnerCurrent(draftOwner))
            throw new Error("PLUGIN_PAGE_CLOSED");
          return json ? JSON.parse(json) : null;
        });
        draftQueue.current = operation.then(
          () => {},
          () => {},
        );
        try {
          reply({
            type: "draft:reply",
            id: message.id,
            value: await operation,
          });
        } catch {
          reply({ type: "draft:reply", id: message.id, error: true });
        }
        return;
      }
      if (message.type === "ready") {
        rendered.current = true;
        firstPoll.current = true;
        const active = focusedRef.current && AppState.currentState === "active";
        send({ type: "lifecycle", active });
        if (active) syncPage.current?.();
        return;
      }
      if (
        !focusedRef.current ||
        AppState.currentState !== "active" ||
        (nativeIntent && ["post", "link"].includes(String(message.type)))
      )
        return;
      if (
        message.type === "navigation" &&
        typeof message.canGoBack === "boolean"
      ) {
        registerBack?.(
          message.canGoBack
            ? () => {
                if (current()) send({ type: "back" });
              }
            : null,
        );
        if (
          typeof message.title === "string" &&
          message.title.trim().length <= 40 &&
          !/[\x00-\x1f]/.test(message.title)
        )
          onTitle?.(message.title.trim());
      } else if (message.type === "resource-error") {
        setError(true);
      } else if (
        message.type === "content-rendered" &&
        documentRef.current?.surface === "panel" &&
        rendered.current &&
        Number.isSafeInteger(message.seenAt)
      ) {
        await call("seen", { seenAt: message.seenAt }).catch(() => {});
      } else if (
        message.type === "events-ack" &&
        message.pageId === documentRef.current?.pageId &&
        Number.isSafeInteger(message.sequence)
      ) {
        cursor.current = Math.max(cursor.current, message.sequence as number);
      } else if (
        message.type === "post" &&
        typeof message.channel === "string"
      ) {
        await call("post", { channel: message.channel, data: message.data });
        if (current()) posted.current?.();
      } else if (message.type === "fetch" && typeof message.id === "string") {
        try {
          reply({
            type: "reply",
            id: message.id,
            result: await call("fetch", {
              path: message.path,
              method: message.method,
              body: message.body,
              offset: message.offset,
              revision: message.revision,
            }),
          });
        } catch {
          reply({ type: "reply", id: message.id, error: true });
        }
      } else if (message.type === "link" && typeof message.url === "string") {
        let url: URL;
        try {
          url = new URL(
            message.url,
            `cindy-ghost://${documentRef.current?.pluginId}/${documentRef.current?.entry ?? ""}`,
          );
        } catch {
          return;
        }
        if (
          url.protocol === "cindy-ghost:" &&
          url.hostname === documentRef.current?.pluginId &&
          url.pathname.startsWith("/preview/")
        ) {
          await call("media:open", { url: url.href });
          return;
        }
        if (url.protocol === "https:")
          Alert.alert(t("plugins.externalTitle"), url.href, [
            { text: t("plugins.cancel"), style: "cancel" },
            {
              text: t("plugins.open"),
              onPress: () => {
                if (!current()) return;
                void Linking.openURL(url.href).catch(() => { if (current()) setError(true); });
              },
            },
          ]);
        else if (
          url.protocol === "cindy:" &&
          url.hostname === "sessions" &&
          /^\/[a-zA-Z0-9-]+$/.test(url.pathname)
        ) {
          const id = url.pathname.slice(1);
          Alert.alert(t("plugins.openTask"), undefined, [
            { text: t("plugins.cancel"), style: "cancel" },
            {
              text: t("plugins.open"),
              onPress: () => {
                if (current()) onTask(id);
              },
            },
          ]);
        }
      }
    } catch {
      if (current()) setError(true);
    }
  };
  const unavailable = error || status !== "online";
  return (
    <View style={styles.root}>
      {unavailable ? (
        <View style={styles.banner}>
          <Text style={styles.note}>{t("plugins.pageUnconfirmed")}</Text>
          <Pressable
            accessibilityRole="button"
            style={styles.button}
            onPress={() => setAttempt((n) => n + 1)}
          >
            <Text style={styles.buttonText}>{t("plugins.reopen")}</Text>
          </Pressable>
        </View>
      ) : null}
      {html || (!error && focused && AppState.currentState === "active") ? (
        <View
          style={styles.root}
          pointerEvents={!html || unavailable || !!nativeIntent ? "none" : "auto"}
        >
          <WebView
            key={scope}
            ref={webview}
            source={{ html: html || "<!doctype html><title></title>" }}
            style={styles.webview}
            originWhitelist={["*"]}
            incognito
            sharedCookiesEnabled={false}
            thirdPartyCookiesEnabled={false}
            allowFileAccess={false}
            allowFileAccessFromFileURLs={false}
            allowUniversalAccessFromFileURLs={false}
            setSupportMultipleWindows={false}
            javaScriptCanOpenWindowsAutomatically={false}
            allowsInlineMediaPlayback
            onShouldStartLoadWithRequest={(request) =>
              request.url === "about:blank"
            }
            onMessage={(event) => {
              void onMessage(event);
            }}
            onError={() => { if (content?.current()) setError(true); }}
            onRenderProcessGone={() => {
              if (!content?.current()) return;
              content.dispose();
              registerBack?.(null);
              setContent(undefined);
              setNativeIntent(undefined);
              setAnswering(false);
              setError(true);
            }}
            onContentProcessDidTerminate={() => setError(true)}
          />
          {!html && (
            <View style={[styles.loading, StyleSheet.absoluteFill, { backgroundColor: colors.surface }]}>
              <ActivityIndicator color={colors.textSecondary} />
              <Text style={styles.note}>{t("plugins.loadingPage")}</Text>
            </View>
          )}
        </View>
      ) : null}
      {notice ? (
        <View accessibilityLiveRegion="polite" style={styles.banner}>
          <Text style={styles.note}>{notice}</Text>
        </View>
      ) : null}
      {nativeIntent &&
      nativeIntent.kind !== "task" &&
      focused &&
      (!unavailable || (reconnecting && !error && isMobileAuthOwnerCurrent(draftOwner))) ? (
        <PluginNativeIntent
          key={nativeIntent.id}
          reconnecting={reconnecting}
          intent={nativeIntent}
          deviceId={deviceId}
          pushRefreshActive={focused}
          onClose={() => void closeIntent()}
          readMedia={async (path, offset) => {
            const call = request.current;
            if (
              !call ||
              !focusedRef.current ||
              AppState.currentState !== "active"
            )
              throw new Error("PLUGIN_PAGE_CLOSED");
            return call<PluginPageFetchResult>("fetch", {
              path,
              offset,
              method: "GET",
            });
          }}
          readPreview={async (url, offset, revision, options, signal) => {
            await confirmed(signal);
            const call = request.current;
            if (!call || !focusedRef.current || AppState.currentState !== "active")
              throw new Error("PLUGIN_PAGE_CLOSED");
            return call<PluginPageFetchResult>("preview:fetch", {
              intentId: nativeIntent.id,
              url,
              offset,
              ...options,
              ...(revision ? { revision } : {}),
            });
          }}
        />
      ) : null}
      {directoryRequest && focused && !unavailable ? (
        <PluginDirectoryPicker
          key={directoryRequest.id}
          request={directoryRequest}
          deviceId={deviceId}
          onAnswer={async (path) => {
            const call = request.current;
            if (
              !call ||
              !focusedRef.current ||
              AppState.currentState !== "active"
            )
              return;
            try {
              await call("answer-directory", {
                requestId: directoryRequest.id,
                path,
              });
              if (request.current === call) setDirectoryRequest(undefined);
            } catch {
              if (request.current === call) {
                setDirectoryRequest(undefined);
                setError(true);
              }
              throw new Error("PLUGIN_PAGE_UNCONFIRMED");
            }
          }}
        />
      ) : null}
      {modelPicker && focused && !unavailable ? (
        <PluginModelPicker key={modelPicker.requestId} request={modelPicker} deviceId={deviceId} pushRefreshActive={focused}
          onAnswer={async route => {
            const call = request.current;
            if (!call || !focusedRef.current || AppState.currentState !== 'active')
              return { handled: false, accepted: false };
            const result = await call<{ handled: boolean; accepted: boolean }>('answer-model-picker', {
              requestId: modelPicker.requestId, route,
            });
            if (request.current === call && (result.accepted || !result.handled)) {
              completedModelPickers.current.add(modelPicker.requestId);
              if (completedModelPickers.current.size > 64) completedModelPickers.current.delete(completedModelPickers.current.values().next().value!);
              setModelPicker(undefined);
            }
            return result;
          }} />
      ) : null}
      <Modal
        visible={Boolean(
          confirm &&
          !directoryRequest &&
          !modelPicker &&
          !nativeIntent &&
          focused &&
          !unavailable,
        )}
        transparent
        animationType="fade"
        onRequestClose={() => {
          void answer(false);
        }}
      >
        <View style={styles.scrim}>
          <View accessibilityViewIsModal style={styles.dialog}>
            <Text style={styles.title}>{confirm?.title}</Text>
            <Text style={styles.body}>{confirm?.body}</Text>
            <View style={styles.actions}>
              <Pressable
                disabled={answering}
                style={styles.button}
                onPress={() => {
                  void answer(false);
                }}
              >
                <Text style={styles.buttonText}>
                  {confirm?.cancelText ?? t("plugins.cancel")}
                </Text>
              </Pressable>
              <Pressable
                disabled={answering}
                style={[styles.button, !confirm?.danger && styles.primary]}
                onPress={() => {
                  void answer(true);
                }}
              >
                <Text
                  style={
                    confirm?.danger ? styles.destructive : styles.primaryText
                  }
                >
                  {confirm?.confirmText ?? t("plugins.confirm")}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}
const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: c.surface },
    webview: { flex: 1, backgroundColor: c.surface },
    loading: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      gap: spacing.md,
    },
    banner: {
      padding: spacing.md,
      gap: spacing.sm,
      backgroundColor: c.surface,
    },
    note: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: c.textSecondary,
    },
    body: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
      color: c.textSecondary,
    },
    title: {
      fontSize: typeScale.title,
      lineHeight: lineHeight.title,
      fontWeight: fontWeight.semibold,
      color: c.textPrimary,
    },
    button: {
      minHeight: 44,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      alignItems: "center",
      justifyContent: "center",
    },
    buttonText: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
      color: c.textPrimary,
    },
    primaryText: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
      color: c.ctaText,
    },
    destructive: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
      color: c.destructive,
    },
    primary: { backgroundColor: c.textPrimary },
    actions: {
      flexDirection: "row",
      justifyContent: "flex-end",
      gap: spacing.sm,
    },
    scrim: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: spacing.lg,
      backgroundColor: c.overlay,
    },
    dialog: {
      backgroundColor: c.surfaceElevated,
      borderRadius: radius.container,
      padding: spacing.lg,
      gap: spacing.md,
      width: "100%",
      maxWidth: 420,
    },
  });
