import { useDeadlineNow } from '@/hooks/useDeadlineNow';
import { cardPrLinkKey } from '@cindy/maker-shared';
import { ghostCardSessionLinkId } from '@cindy/maker-shared/ghost-card-form';
import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { prStatusItemKeys, type PrStatusKind, type PrStatusResult } from "@cindy/maker-shared";
import {
  parseGhostCardForm,
  parseMailCard,
  mailCardStatus,
  mailSendRemainingFraction,
  type MailCardData,
  mergeGhostCardFormValues,
  trackGhostCardFormDelivery,
  releaseGhostCardFormDelivery,
  GHOST_CARD_FORM_MAX_VALUE,
  visibleMailAttachments,
  removeMailAttachment,
  canInsertMailImage,
  insertMailImage,
  mailPreviewImages,
  type GhostCardFormField,
} from "@cindy/maker-shared/ghost-card-form";
import type { MailBodyValidationError } from "@cindy/maker-shared/mail-text-edit";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  Animated,
  AppState,
  Linking,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  View,
} from "react-native";
import { useIsFocused } from "expo-router";
import { useTranslation } from "react-i18next";
import {
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  type PluginModelPickerRequest,
  type PluginPageConfirm,
  type PluginPagePoll,
  type PluginNativeIntent as NativeIntent,
  type PluginPageFetchResult,
} from "@cindy/device-link";
import { Text, TextInput } from "@/components/AppText";
import { useDeviceLinkStatus } from "@/device-link/deviceLinkStateStore";
import { useDeviceLinkActions } from "@/device-link/useDeviceLinkActions";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from "@/auth/authOwnerGeneration";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { useAuth } from "@/auth/AuthContext";
import { MobileMailHtmlPreview } from "./MobileMailHtmlPreview";
import { pickMobileMailAttachment } from "./mobileMailAttachment";
import { PluginCardRecipients } from "./PluginCardRecipients";
import { invokePlugin } from "./pluginClient";
import { PluginModelPicker } from "./PluginModelPicker";
import { PluginNativeIntent } from "./PluginNativeIntent";
import { canPausePreview, usePluginPreviewResume } from "./usePluginPreviewResume";
import { OpenTaskPluginShortcut } from "./openTaskPluginShortcut";
import {
  PluginStructuredCard,
  findCardTitleLink,
  linkHost,
  parseStructuredActionHints,
  parseStructuredParts,
  type StructuredAction,
  type StructuredParts,
} from "./PluginStructuredCard";
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { Check, CircleMinus, CircleX, Clock, ExternalLink, GitBranch, RotateCcw, Settings, ChevronDown } from 'lucide-react-native';
import { prStatusVisual } from '@/session/prStatusVisual';
import { taskAutoArchive } from './taskAutoArchive';
import { formatByteSize } from '@cindy/maker-shared/file-preview';
import {
  GHOST_CARD_PENDING_LEGACY_MS,
  GHOST_CARD_PENDING_UNCONFIRMED_MS,
  ghostCardPendingNotice,
  normalizeGhostCardPendingLabel,
  parseGhostCardPendingView,
  resolveGhostCardBusy,
  shouldReleaseGhostCardLocalClick,
  type GhostCardLocalClick,
  type GhostCardPendingView,
} from '@cindy/maker-shared/ghost-card-action';

const MINIMIZED_KEEPALIVE_MS = 30_000;

function isComputerLocalCardLink(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") ||
    host === "0.0.0.0" || /^127(?:\.\d{1,3}){3}$/.test(host) ||
    host === "[::]" || host === "[::1]" ||
    /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(host);
}

interface Action extends StructuredAction {
  id: string;
  label: string;
  prompt?: string;
  url?: string;
  disabled: boolean;
  submit?: boolean;
  primary?: boolean;
  selected?: boolean;
  toggle?: { on: boolean; title: string; hint?: string };
  displayParts?: string[];
  prState?: PrStatusKind;
  pendingLabel?: string;
  taskShortcut?: unknown;
}
interface PrSettingsMeta { title?: string; lines: string[] }
const PR_STATES: readonly PrStatusKind[] = ["open", "draft", "merged", "closed"];
interface PrStatusSlot { key: string; fallback: string[]; status?: Extract<PrStatusResult, { ok: true }> }
interface TaskArchive { auto: boolean }

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function parsePrStatus(value: unknown): PrStatusSlot["status"] {
  const v = value as Record<string, unknown> | null;
  if (!v || v.ok !== true || !["open", "draft", "merged", "closed"].includes(v.status as string)) return undefined;
  const checks = v.checks as Record<string, unknown> | null | undefined;
  const validChecks = checks && ["total", "failed", "passed", "pending", "skipped"].every((k) => isCount(checks[k]));
  const text = (x: unknown) => (typeof x === "string" ? x : null);
  return {
    ok: true, owner: "", repo: "", prNumber: 0, title: "", htmlUrl: "", branch: "",
    status: v.status as "open" | "draft" | "merged" | "closed",
    unresolvedCount: isCount(v.unresolvedCount) ? v.unresolvedCount : null,
    checks: validChecks ? (checks as unknown as NonNullable<Extract<PrStatusResult, { ok: true }>["checks"]>) : null,
    ...("mergeState" in v ? { mergeState: text(v.mergeState) } : {}),
    ...("reviewDecision" in v ? { reviewDecision: text(v.reviewDecision) } : {}),
  };
}
function parsePrStatusSlots(value: unknown): PrStatusSlot[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap((slot) => {
    const s = slot as Record<string, unknown> | null;
    if (!s || typeof s.key !== "string" || !Array.isArray(s.fallback)) return [];
    const fallback = s.fallback.filter((x): x is string => typeof x === "string" && x.length <= 200).slice(0, 8);
    const status = parsePrStatus(s.status);
    return [{ key: s.key, fallback, ...(status ? { status } : {}) }];
  });
}
function parsePrSettingsMeta(value: unknown): PrSettingsMeta | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  const title = typeof v.title === "string" && v.title.trim() && v.title.length <= 64 ? v.title.trim() : undefined;
  const lines = Array.isArray(v.lines)
    ? v.lines.filter((line): line is string => typeof line === "string" && line.length > 0 && line.length <= 240).slice(0, 24)
    : [];
  return title || lines.length ? { ...(title ? { title } : {}), lines } : undefined;
}
type ParsedCard = {
  pluginId: string;
  revision: string;
  items: Action[];
  form: GhostCardFormField[] | null;
  formKey: string;
  changeAction?: string;
  mail?: MailCardData | null;
  legacyMail?: boolean;
  mailUpload?: boolean;
  live?: string;
  prSettings?: PrSettingsMeta;
  prStatus: PrStatusSlot[];
  taskArchive?: TaskArchive;
  structured?: StructuredParts;
  pending?: GhostCardPendingView | null;
};
const parsedCards = new WeakMap<object, ParsedCard | null>();
function parse(value: unknown): ParsedCard | null {
  if (!value || typeof value !== "object") return null;
  const cached = parsedCards.get(value);
  if (cached !== undefined) return cached;
  const parsed = parseCard(value);
  parsedCards.set(value, parsed);
  return parsed;
}
function parseCard(value: unknown): ParsedCard | null {
  const data = value as Record<string, unknown>;
  if (
    typeof data.pluginId !== "string" ||
    typeof data.revision !== "string" ||
    !Array.isArray(data.items) ||
    data.items.length > 64
  )
    return null;
  const items = data.items
    .filter(
      (item): item is Action =>
        item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        typeof item.label === "string" &&
        item.label.length <= 2048 &&
        typeof item.disabled === "boolean" &&
        (item.prompt === undefined || typeof item.prompt === "string") &&
        (item.submit === undefined || typeof item.submit === "boolean") &&
        (item.url === undefined || typeof item.url === "string") &&
        (item.primary === undefined || typeof item.primary === "boolean") &&
        (item.selected === undefined || typeof item.selected === "boolean") &&
        (item.prState === undefined || PR_STATES.includes(item.prState)) &&
        (item.toggle === undefined || (typeof item.toggle === "object" && item.toggle !== null &&
          typeof item.toggle.on === "boolean" && typeof item.toggle.title === "string" && item.toggle.title.length <= 200 &&
          (item.toggle.hint === undefined || (typeof item.toggle.hint === "string" && item.toggle.hint.length <= 400)))),
    )
    .map((item) => {
      const rawParts = (item as { displayParts?: unknown }).displayParts;
      const displayParts = Array.isArray(rawParts)
        ? rawParts.filter((part): part is string => typeof part === "string" && part.length > 0 && part.length <= 200).slice(0, 4)
        : undefined;
      const rawClear = (item as { clearAction?: unknown }).clearAction as Record<string, unknown> | undefined;
      const clearAction = rawClear && typeof rawClear === "object" &&
        typeof rawClear.id === "string" && rawClear.id.length > 0 && rawClear.id.length <= 128 &&
        typeof rawClear.label === "string" && rawClear.label.length > 0 && rawClear.label.length <= 64 &&
        typeof rawClear.selected === "boolean"
        ? { id: rawClear.id, label: rawClear.label, selected: rawClear.selected }
        : undefined;
      const { icon: _icon, iconOnly: _iconOnly, disclosure: _disclosure, zone: _zone, modelSelect: _modelSelect, pendingLabel: rawPendingLabel, ...rest } = item;
      const pendingLabel = normalizeGhostCardPendingLabel(rawPendingLabel);
      return {
        ...rest,
        ...(pendingLabel ? { pendingLabel } : {}),
        ...parseStructuredActionHints(item as unknown as Record<string, unknown>),
        displayParts: displayParts?.length ? displayParts : undefined,
        ...(clearAction ? { clearAction } : { clearAction: undefined }),
      };
    });
  const prSettings = parsePrSettingsMeta(data.prSettings);
  const structured = parseStructuredParts(data.structured);
  const form = parseGhostCardForm(data.form);
  const changeAction =
    typeof data.changeAction === "string" ? data.changeAction : undefined;
  return {
    mail: parseMailCard(data.mail),
    legacyMail: data.legacyMail === true,
    mailUpload: data.mailUpload === true,
    pluginId: data.pluginId,
    revision: data.revision,
    items,
    form,
    formKey: changeAction ?? JSON.stringify(form),
    changeAction,
    live: typeof data.live === "string" && data.live.length <= 64 ? data.live : undefined,
    ...(prSettings ? { prSettings } : {}),
    prStatus: parsePrStatusSlots(data.prStatus),
    ...(isTaskArchive(data.taskArchive) ? { taskArchive: { auto: data.taskArchive.auto } } : {}),
    ...(structured ? { structured } : {}),
    pending: parseGhostCardPendingView(data),
  };
}
function isTaskArchive(value: unknown): value is TaskArchive {
  return !!value && typeof value === "object" && typeof (value as { auto?: unknown }).auto === "boolean";
}
export function PluginCardActions({
  data,
  deviceId,
  sessionId,
  callId,
  onOpenAttachment,
  onOpenSessionLink,
  shortcutLabel,
  onDismissShortcut,
  minimized = false,
  onMinimize,
  text,
}: {
  data: unknown;
  deviceId?: string;
  sessionId: string;
  callId: string;
  shortcutLabel?: string;
  onDismissShortcut?: () => void;
  minimized?: boolean;
  onMinimize?: () => void;
  onOpenAttachment?: (url: string, name: string) => void;
  onOpenSessionLink?: (url: string) => void;
  text?: string;
}) {
  const parsed = parse(data);
  return parsed && !parsed.mail?.supersededBy && deviceId ? (
    <CardControls
      key={`${deviceId}:${sessionId}:${callId}:${parsed.pluginId}`}
      {...parsed}
      shortcutLabel={shortcutLabel}
      onDismissShortcut={onDismissShortcut}
      minimized={minimized}
      onMinimize={onMinimize}
      deviceId={deviceId}
      sessionId={sessionId}
      callId={callId}
      onOpenSessionLink={onOpenSessionLink}
      onOpenAttachment={onOpenAttachment}
      text={text}
    />
  ) : null;
}
function CardControls({
  form,
  changeAction,
  formKey,
  mail,
  legacyMail,
  mailUpload,
  pluginId,
  revision,
  items,
  live,
  prSettings,
  prStatus,
  taskArchive,
  structured,
  pending,
  deviceId,
  sessionId,
  callId,
  onOpenAttachment,
  onOpenSessionLink,
  shortcutLabel,
  onDismissShortcut,
  minimized = false,
  onMinimize,
  text,
}: {
  structured?: StructuredParts;
  pending?: GhostCardPendingView | null;
  text?: string;
  live?: string;
  prSettings?: PrSettingsMeta;
  prStatus: PrStatusSlot[];
  taskArchive?: TaskArchive;
  form: GhostCardFormField[] | null;
  changeAction?: string;
  formKey: string;
  mail?: MailCardData | null;
  legacyMail?: boolean;
  mailUpload?: boolean;
  pluginId: string;
  revision: string;
  items: Action[];
  deviceId: string;
  sessionId: string;
  callId: string;
  shortcutLabel?: string;
  onDismissShortcut?: () => void;
  minimized?: boolean;
  onMinimize?: () => void;
  onOpenAttachment?: (url: string, name: string) => void;
  onOpenSessionLink?: (url: string) => void;
}) {
  const { t } = useTranslation(),
    styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const history = !!mail?.supersededBy || !!legacyMail;
  const compact = !mail && !legacyMail;
  const projectedLines = compact && text ? text.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  const structuredCard = compact && !history && !prStatus.length && !taskArchive ? structured : undefined;
  const hasLegacySettings = items.some(action => ['prset:rename', 'prset:follow', 'prset:archive'].includes(action.id) && !action.toggle);
  const settingsAction = compact && !hasLegacySettings && projectedLines.length > 0 && ['cindy-github', 'cindy-gitlab', '_root__cindy-github', '_root__cindy-gitlab'].includes(pluginId ?? '')
    ? items.find(action => action.id === 'prui:settings') : undefined;
  const scopeTabs = settingsAction ? items.filter(action => action.id.startsWith('prset:scope:')) : [];
  const hasScopedSettings = scopeTabs.length > 0;
  const settingsOpen = !!settingsAction && (hasScopedSettings || items.some(action => action.toggle));
  const rawModelChoices = settingsAction && !hasScopedSettings ? items.filter(action => ['prset:modelTask', 'prset:model'].includes(action.id)) : [];
  const rawModelPicker = settingsAction ? items.find(action => action.id === 'prset:modelPick') : undefined;
  const scopedModelReset = settingsOpen && hasScopedSettings ? items.find(action => action.id === 'prset:modelTask') : undefined;
  const resetAllAction = settingsOpen && hasScopedSettings ? items.find(action => action.id === 'prset:resetAll') : undefined;
  const resetByKey = new Map(
    (settingsOpen && hasScopedSettings ? items.filter(action => action.id.startsWith('prset:reset:')) : [])
      .map(action => [action.id.slice('prset:reset:'.length), action]),
  );
  const followModeChoices = settingsOpen && hasScopedSettings ? items.filter(action => action.id.startsWith('prset:followMode:')) : [];
  const autoMergeConfirmActions = settingsOpen && hasScopedSettings
    ? items.filter(action => action.id === 'prset:autoMergeConfirm' || action.id === 'prset:autoMergeCancel')
    : [];
  const settingsNotes = prSettings?.lines.slice(hasScopedSettings ? 2 : 0) ?? [];
  const confirmationNote = autoMergeConfirmActions.length ? settingsNotes[0] : undefined;
  const remainingSettingsNotes = confirmationNote ? settingsNotes.slice(1) : settingsNotes;
  const { lines, settingsHeading, modelHeading, modelHint } = extractPrCardLines(
    projectedLines,
    settingsOpen,
    rawModelChoices.length === 2,
    !!rawModelPicker,
  );
  const modelChoices = settingsOpen ? rawModelChoices : [];
  const modelPicker = settingsOpen ? rawModelPicker : undefined;
  const prDetailLines = settingsAction ? lines.slice(2) : [];
  const headerSubLines = settingsAction ? lines.slice(1, 2) : lines.slice(1);
  const titleLink = findCardTitleLink(items, lines[0]);
  const titleKey = titleLink?.action.url && cardPrLinkKey(titleLink.action.url);
  const titlePr = titleKey ? prStatusVisual(titleLink?.action.prState ?? prStatus.find(slot => slot.key === titleKey)?.status?.status ?? null, colors) : undefined;
  const buttons = (history ? [] : items).filter((action) =>
    !action.toggle &&
    action !== titleLink?.action &&
    action !== settingsAction &&
    !rawModelChoices.includes(action) &&
    action !== rawModelPicker &&
    !(settingsAction && hasScopedSettings && action.id.startsWith('prset:')),
  );
  const { getAccessToken } = useAuth();
  const readonly = history || ['sent', 'sending', 'unconfirmed', 'deleting', 'deleted'].includes(mail?.state ?? '');
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const openShortcut = useContext(OpenTaskPluginShortcut);
  const { invoke } = useDeviceLinkActions();
  const status = useDeviceLinkStatus();
  const focused = useIsFocused(),
    focusedRef = useRef(focused);
  focusedRef.current = focused;
  const lifetime = useRef({ active: true, owner: getMobileAuthOwner() });
  const sending = useRef(false);
  const uploadAbort = useRef<AbortController | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const mailEditable = useRef(!readonly); mailEditable.current = !readonly;
  useEffect(() => { if (readonly) uploadAbort.current?.abort(); }, [readonly]);
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  const noticeClick = useRef<{ phase: 'preparing' | 'draining' | 'dispatched' } | null>(null);
  const activeNoticePoll = useRef<{ pageId: string; reply: Promise<PluginPagePoll> } | undefined>(undefined);
  const page = useRef<string | undefined>(undefined);
  const [lease, setLease] = useState<string>();
  const [appState, setAppState] = useState(AppState.currentState);
  const foreground = appState === "active";
  const autoArchive = !history && !!taskArchive?.auto;
  const armedRef = useRef<boolean | undefined>(undefined);
  const unmergedArchivePr = useRef<{ card: string; keys: Set<string> } | null>(null);
  useEffect(() => {
    const card = JSON.stringify([sessionId, callId]);
    if (unmergedArchivePr.current?.card !== card) unmergedArchivePr.current = { card, keys: new Set() };
    const { keys } = unmergedArchivePr.current;
    for (const { key, status } of prStatus) {
      if (status?.status === "open" || status?.status === "draft") keys.add(key);
      else if (status?.status === "closed") keys.delete(key);
    }
    if (armedRef.current === autoArchive) return;
    armedRef.current = autoArchive;
    const observedMerge = autoArchive && prStatus.some(({ key, status }) => status?.status === "merged" && keys.has(key));
    if (autoArchive) keys.clear();
    taskAutoArchive.setArmed(sessionId, callId, autoArchive, observedMerge);
  }, [sessionId, callId, autoArchive, prStatus]);
  const autoArchiveState = useSyncExternalStore(
    taskAutoArchive.onChange,
    () => taskAutoArchive.getState(sessionId),
  );
  const archiveHint = autoArchive && autoArchiveState !== "inactive" ? autoArchiveState : undefined;
  const [prompt, setPrompt] = useState<Action>();
  const [draft, setDraft] = useState("");
  const formRetired = history || ['sent', 'deleted'].includes(mail?.state ?? '');
  useEffect(() => () => releaseGhostCardFormDelivery(JSON.stringify([deviceId, sessionId]), callId),
    [deviceId, sessionId, callId, formKey, formRetired]);
  const changeQueue = useRef(Promise.resolve(true));
  const changeGeneration = useRef(0);
  const unconfirmedChange = useRef(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [invalidFields, setInvalidFields] = useState<Record<string, MailBodyValidationError>>({});
  const invalidFieldsRef = useRef<Record<string, MailBodyValidationError>>({});
  const formInvalid = Object.keys(invalidFields).length > 0;
  const setFieldValidationError = useCallback((fieldName: string, error: MailBodyValidationError | null) => {
    const currentError = invalidFieldsRef.current[fieldName] ?? null;
    if (currentError === error) return;
    const next = { ...invalidFieldsRef.current };
    if (error) next[fieldName] = error;
    else delete next[fieldName];
    invalidFieldsRef.current = next;
    setInvalidFields(next);
  }, []);
  useEffect(() => {
    invalidFieldsRef.current = {};
    setInvalidFields({});
  }, [formKey, readonly]);
  const incoming = Object.fromEntries(
    (form ?? []).map((field) => [field.name, field.value]),
  );
  const [formState, setFormState] = useState(() => ({
    key: formKey,
    values: incoming,
    base: incoming,
  }));
  const formValues =
    formState.key === formKey
      ? mergeGhostCardFormValues(formState.values, formState.base, incoming)
      : incoming;
  const latestValues = useRef(formValues); latestValues.current = formValues;
  if (
    formState.key !== formKey ||
    JSON.stringify(formState.base) !== JSON.stringify(incoming)
  ) {
    setFormState({ key: formKey, values: formValues, base: incoming });
  }
  const [confirm, setConfirm] = useState<PluginPageConfirm>();
  const [modelRequest, setModelRequest] = useState<PluginModelPickerRequest>();
  const lastAnsweredModel = useRef<string | undefined>(undefined);
  const [previewIntent, setPreviewIntent] = useState<Extract<NativeIntent, { kind: 'preview' }>>();
  const held = minimized && !!previewIntent;
  const readable = useRef(focused);
  readable.current = focused || held;
  const { onAppState, onReceipt, reconnecting, confirmed, retaining } = usePluginPreviewResume(
    focused || held ? previewIntent?.id : undefined, () => setPreviewIntent(undefined),
  );
  const holdingPreview = held || (reconnecting && status !== 'online') ||
    (!!previewIntent && focused && status === 'online' && canPausePreview(appState));
  const dismissedPreviews = useRef(new Set<string>());
  const [localClick, setLocalClick] = useState<GhostCardLocalClick | null>(null),
    [unknown, setUnknown] = useState(false),
    [actionFailed, setActionFailed] = useState(false),
    [pluginNotice, setPluginNotice] = useState(""),
    [answering, setAnswering] = useState(false);
  const inFlightClick = useRef<GhostCardLocalClick | null>(null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const busyState = resolveGhostCardBusy(localClick, pending);
  const busyAction = busyState?.actionId;
  const busy = busyAction !== undefined;
  const busyText = (action: Action, fallback: string) => (busyAction === action.id && busyState?.label) || fallback;
  const pendingNotice = busy ? null : ghostCardPendingNotice(pending);
  useEffect(() => {
    if (!localClick) return;
    const inFlight = inFlightClick.current === localClick;
    const release = () => {
      if (shouldReleaseGhostCardLocalClick(localClick, {
        revision: revisionRef.current, host: pendingRef.current, now: inFlight ? localClick.startedAt : Date.now(),
      })) setLocalClick(currentClick => currentClick === localClick ? null : currentClick);
    };
    release();
    if (inFlight) return;
    const timer = setTimeout(release, Math.max(0, localClick.startedAt + GHOST_CARD_PENDING_LEGACY_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [localClick, revision, pending]);
  const countdownNow = useDeadlineNow(
    focused && foreground && mail && busyAction !== `mail:now:${mail.key}` ? mail.pendingSend?.deadline : undefined,
    250,
  );
  const current = () =>
    lifetime.current.active && isMobileAuthOwnerCurrent(lifetime.current.owner);
  useEffect(() => {
    sending.current = false;
    unconfirmedChange.current = false;
    setUnknown(false);
    setActionFailed(false);
    setPluginNotice("");
  }, [revision]);
  useEffect(() => {
    const token = { active: true, owner: getMobileAuthOwner() };
    lifetime.current = token;
    const listener = AppState.addEventListener("change", (state) => {
      onAppState(state);
      setAppState(state);
      setConfirm(undefined);
    });
    return () => {
      token.active = false;
      uploadAbort.current?.abort();
      listener.remove();
      if (page.current && isMobileAuthOwnerCurrent(lifetime.current.owner))
        void invokePlugin(invoke, deviceId, pluginId, "close", {
          pageId: page.current,
        }).catch(() => {});
    };
  }, [invoke, deviceId, pluginId]);
  useEffect(() => {
    if (!lease) return;
    if ((!focused && !held) || !foreground || status !== "online") {
      setModelRequest(undefined);
      if (holdingPreview) return;
      setPreviewIntent(undefined);
      if (current() && status === "online")
        void invokePlugin(invoke, deviceId, pluginId, "suspend", {
          pageId: lease,
        }).catch(() => {});
      return;
    }
    let disposed = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const previous = activeNoticePoll.current;
      if (previous?.pageId === lease) await previous.reply.catch(() => {});
      if (disposed || !current() || page.current !== lease) return;
      const clickAtPoll = noticeClick.current;
      if (clickAtPoll?.phase === 'draining') {
        timer = setTimeout(() => void poll(), 1000);
        return;
      }
      const canShowNotices = clickAtPoll?.phase !== 'preparing';
      const token = lifetime.current;
      const pendingPoll = {
        pageId: lease,
        reply: invokePlugin<PluginPagePoll>(invoke, deviceId, pluginId, "poll", { pageId: lease, after: 0 }),
      };
      activeNoticePoll.current = pendingPoll;
      try {
        const result = await pendingPoll.reply;
        if (canShowNotices && lifetime.current === token && current() && page.current === lease && noticeClick.current === clickAtPoll) {
          const latestNotice = result.notifications?.map(item => typeof item?.text === "string" ? item.text.trim() : "").filter(Boolean).at(-1);
          if (latestNotice) setPluginNotice(latestNotice);
        }
        if (!disposed && current()) {
          onReceipt();
          setConfirm(result.confirms[0]);
          setModelRequest(result.modelPickers?.find(request => request.requestId !== lastAnsweredModel.current));
          setPreviewIntent(result.intents?.find(
            (intent): intent is Extract<NativeIntent, { kind: 'preview' }> =>
              intent.kind === 'preview' && !dismissedPreviews.current.has(intent.id),
          ));
        }
      } catch (error) {
        if (!disposed && current()) {
          setConfirm(undefined);
          setModelRequest(undefined);
          if (!held && !retaining()) setPreviewIntent(undefined);
          if (error instanceof Error && error.message.startsWith('[NOT_FOUND] ')
            && page.current === lease) {
            page.current = undefined;
            setLease(undefined);
            if (shortcutSent.current) setActionFailed(true);
            return;
          }
        }
      } finally {
        if (activeNoticePoll.current === pendingPoll) activeNoticePoll.current = undefined;
      }
      if (!disposed && current()) timer = setTimeout(() => void poll(), held ? MINIMIZED_KEEPALIVE_MS : 1000);
    };
    void poll();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [lease, focused, held, foreground, holdingPreview, status, invoke, deviceId, pluginId]);
  useEffect(() => {
    if (minimized && (!previewIntent || !lease)) onDismissShortcut?.();
  }, [minimized, previewIntent, lease, onDismissShortcut]);
  const submit = async (
    action: Action,
    text?: string,
    edits?: Record<string, string>,
    mailAttachment?: { url: string; name: string },
  ) => {
    const passive = edits !== undefined;
    if (
      (!passive && sending.current) ||
      (!passive && busy) ||
      (!passive && unknown) ||
      action.disabled || (readonly && !(!history && mail && (
        (mail.state === 'sent' && action.id === `mail:continue:${mail.key}`) ||
        (mail.pendingSend && [`mail:cancel:${mail.key}`, `mail:now:${mail.key}`].includes(action.id)) ||
        (mail.state === 'sending' && !!mail.cancelLabel && action.id === `mail:cancel:${mail.key}`)
      ))) ||
      (action.submit && (!form || (!passive && Object.keys(invalidFieldsRef.current).length > 0))) ||
      status !== "online" ||
      !focusedRef.current ||
      AppState.currentState !== "active"
    )
      return false;
    const token = lifetime.current,
      expectedRevision = revision;
    const expectedChangeGeneration = changeGeneration.current;
    const clickNotice: typeof noticeClick.current = passive ? null : { phase: 'preparing' };
    const valid = () =>
      token.active &&
      lifetime.current === token &&
      (!clickNotice || noticeClick.current === clickNotice) &&
      isMobileAuthOwnerCurrent(token.owner);
    let click: GhostCardLocalClick | null = null;
    if (!passive) {
      sending.current = true;
      const seenClickId = pendingRef.current?.clickId;
      click = {
        actionId: action.id, ...(action.pendingLabel ? { label: action.pendingLabel } : {}), startedAt: Date.now(), revision,
        ...(seenClickId ? { seenClickId } : {}),
      };
      inFlightClick.current = click;
      setLocalClick(click);
      setActionFailed(false);
      noticeClick.current = clickNotice;
      setPluginNotice("");
    }
    const endClick = () => {
      if (inFlightClick.current === click) inFlightClick.current = null;
      setLocalClick(currentClick => currentClick === click ? null : currentClick);
    };
    let leaseFailed = false;
    try {
      if (!passive && action.submit) {
        await changeQueue.current;
        if (Object.keys(invalidFieldsRef.current).length > 0) {
          if (valid()) {
            endClick();
            sending.current = false;
          }
          return false;
        }
        if (unconfirmedChange.current)
          throw new Error("CARD_FORM_SYNC_FAILED");
      }
      if (clickNotice) {
        clickNotice.phase = 'draining';
        const previousPoll = activeNoticePoll.current;
        if (previousPoll && previousPoll.pageId === page.current) await previousPoll.reply.catch(() => {});
        if (!valid()) return false;
      }
      if (!page.current) {
        let opened: { pageId: string };
        try {
          opened = await invokePlugin<{ pageId: string }>(
            invoke,
            deviceId,
            pluginId,
            "open-interaction",
          );
        } catch (error) {
          leaseFailed = true;
          throw error;
        }
        if (!valid()) {
          if (isMobileAuthOwnerCurrent(token.owner))
            void invokePlugin(
              invoke,
              deviceId,
              pluginId,
              "close",
              opened,
            ).catch(() => {});
          return false;
        }
        page.current = opened.pageId;
        setLease(opened.pageId);
      }
      if (clickNotice) clickNotice.phase = 'dispatched';
      await invoke(
        deviceId,
        REMOTE_RESOURCE_INVOKE_CHANNEL,
        [
          {
            client: {
              protocolVersion: 1,
              primitives: ["plugin-card-actions", "plugin-card-forms"],
            },
            collectionId: "plugin-results",
            resourceRef: {
              collectionId: "plugin-results",
              kind: "card",
              id: JSON.stringify([sessionId, callId]),
            },
            actionId: action.id,
            input: {
              revision,
              pageId: page.current,
              ...(text !== undefined ? { prompt: text } : {}),
              ...(action.submit ? { formValues: edits ?? latestValues.current } : {}),
              ...(mailAttachment ? { mailAttachment } : {}),
              ...(passive ? { formChange: true } : {}),
              ...(changeAction ? { formKey: changeAction } : {}),
            },
          },
        ],
        {
          preSend: () => {
            if (
              !valid() ||
              (mailAttachment && !mailEditable.current) ||
              !focusedRef.current ||
              AppState.currentState !== "active" ||
              (!passive &&
                !changeAction &&
                revisionRef.current !== expectedRevision)
            )
              throw new Error("PLUGIN_PAGE_CLOSED");
          },
        },
      );
      if (valid() && revisionRef.current === expectedRevision) {
        setPrompt(undefined);
        setDraft("");
        if (pendingRef.current !== undefined) {
          sending.current = false;
          if (click && inFlightClick.current === click) {
            const delivered = { ...click, startedAt: Date.now() };
            inFlightClick.current = null;
            setLocalClick(currentClick => currentClick === click ? delivered : currentClick);
          }
        } else if (!(action.submit || (mail && action.id === `mail:now:${mail.key}`))) {
          sending.current = false;
          endClick();
        } else if (click && inFlightClick.current === click) {
          const delivered = { ...click, startedAt: Date.now() };
          inFlightClick.current = null;
          setLocalClick(currentClick => currentClick === click ? delivered : currentClick);
        }
      } else if (click && inFlightClick.current === click) {
        inFlightClick.current = null;
        setLocalClick(currentClick => currentClick === click ? { ...click, startedAt: Date.now() } : currentClick);
      }
      if (valid()) {
        setActionFailed(false);
        if (passive) {
          unconfirmedChange.current = false;
          setUnknown(false);
        } else if (expectedChangeGeneration === changeGeneration.current) {
          releaseGhostCardFormDelivery(
            JSON.stringify([deviceId, sessionId]),
            callId,
          );
        }
      }
      return true;
    } catch {
      if (valid()) {
        if (leaseFailed) {
          setActionFailed(true);
        } else {
          if (passive) unconfirmedChange.current = true;
          setActionFailed(false);
          setUnknown(true);
        }
        if (!passive) {
          endClick();
          sending.current = false;
        }
      }
      return false;
    } finally {
      if (clickNotice) clickNotice.phase = 'dispatched';
    }
  };
  const shortcutSent = useRef(false);
  const waitingForShortcut = !!onDismissShortcut && !previewIntent && !pluginNotice &&
    !actionFailed && !unknown && !confirm && !modelRequest;
  useEffect(() => {
    if (!waitingForShortcut) return;
    const timer = setTimeout(() => setUnknown(true), GHOST_CARD_PENDING_UNCONFIRMED_MS);
    return () => clearTimeout(timer);
  }, [waitingForShortcut]);
  useEffect(() => {
    if (!onDismissShortcut || shortcutSent.current) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || shortcutSent.current || !current()) return;
      shortcutSent.current = true;
      const action = items[0];
      if (items.length !== 1 || !action || action.url !== undefined || action.prompt !== undefined ||
          action.toggle || action.submit || form || mail || changeAction) {
        setActionFailed(true);
        return;
      }
      void submit(action).then(sent => { if (!sent && current()) setActionFailed(true); });
    });
    return () => { cancelled = true; };
  }, [onDismissShortcut, items]);
  const choose = (action: Action) => {
    if (action.url) {
      if (ghostCardSessionLinkId(action.url)) {
        onOpenSessionLink?.(action.url);
        return;
      }
      let url: URL;
      try {
        url = new URL(action.url);
      } catch {
        return;
      }
      if (!["http:", "https:"].includes(url.protocol)) return;
      setActionFailed(false);
      if (isComputerLocalCardLink(url)) {
        Alert.alert(t("plugins.settingsComputerLink"));
        return;
      }
      void Linking.openURL(url.href).catch(() => { if (current()) setActionFailed(true); });
    } else if (action.prompt !== undefined) {
      setPrompt(action);
      setDraft("");
    } else if (action.taskShortcut && !onDismissShortcut && openShortcut) {
      openShortcut({ pluginId, callId, revision, item: action });
    } else void submit(action);
  };
  const answer = async (confirmed: boolean) => {
    if (!confirm || answering) return;
    setAnswering(true);
    try {
      await invokePlugin(invoke, deviceId, pluginId, "answer", {
        pageId: page.current,
        confirmId: confirm.id,
        confirmed,
      });
      if (current()) setConfirm(undefined);
    } catch {
      if (current()) {
        setUnknown(true);
        setConfirm(undefined);
      }
    } finally {
      if (current()) setAnswering(false);
    }
  };
  const changeField = (name: string, value: string, related?: Record<string, string>) => {
    if (readonly) return;
    const values = { ...formValues, ...related, [name]: value };
    setFormState({ key: formKey, values, base: incoming });
    if (changeAction) {
      changeGeneration.current += 1;
      const delivery = changeQueue.current.then(() =>
        submit(
          {
            id: changeAction,
            label: "",
            disabled: false,
            submit: true,
          },
          undefined,
          values,
        ),
      );
      let trackedDelivery!: Promise<boolean>;
      trackedDelivery = delivery.then(ok => {
        if (ok) {
          releaseGhostCardFormDelivery(
            JSON.stringify([deviceId, sessionId]),
            callId,
            trackedDelivery,
          );
        }
        return ok;
      });
      changeQueue.current = trackedDelivery;
      trackGhostCardFormDelivery(
        JSON.stringify([deviceId, sessionId]),
        callId,
        trackedDelivery,
      );
    }
  };
  const attach = async () => {
    if (!mail || readonly || busy || unknown || Object.keys(invalidFieldsRef.current).length > 0 || uploadAbort.current || status !== 'online') return;
    const controller = new AbortController(); uploadAbort.current = controller;
    setUploading(true); setUploadError('');
    const isActive = () => current() && !controller.signal.aborted && mailEditable.current;
    try {
      await pickMobileMailAttachment({ deviceId, getAccessToken, signal: controller.signal, isActive,
        deliver: file => isActive() ? submit({ id: `mail:attach:${mail.key}`, label: '', disabled: false, submit: true }, undefined, undefined, file) : Promise.resolve(false) });
    } catch (error) {
      if (isActive()) setUploadError(error instanceof Error && error.message === t('plugins.mailAttachTooLarge') ? error.message : t('plugins.mailAttachFailed'));
    } finally {
      if (uploadAbort.current === controller) uploadAbort.current = null;
      if (current()) setUploading(false);
    }
  };
  if (mail?.state === 'deleted') {
    const subject = mail.fields.find(f => f.name === 'subject')?.value;
    return <View style={[styles.mailCard, styles.deletedMail]} accessibilityLiveRegion="polite">
      <Text style={styles.note}>{mailCardStatus(mail)}</Text>
      {subject ? <Text numberOfLines={1} style={[styles.note, styles.deletedSubject]}>· {subject}</Text> : null}
    </View>;
  }
  return (
    <View style={onDismissShortcut ? undefined : [styles.root, mail && !history && styles.mailCard]}>
      {modelRequest && lease && focused && foreground && status === 'online' && current() && !previewIntent && !confirm && !prompt ? (
        <PluginModelPicker key={modelRequest.requestId} request={modelRequest} deviceId={deviceId} pushRefreshActive={focused}
          onAnswer={async route => {
            if (!current() || page.current !== lease || !focusedRef.current || AppState.currentState !== 'active')
              return { handled: false, accepted: false };
            const { requestId } = modelRequest;
            const result = await invokePlugin<{ handled: boolean; accepted: boolean }>(
              invoke, deviceId, pluginId, 'answer-model-picker', { pageId: lease, requestId, route },
            );
            if (current() && page.current === lease && (result.accepted || !result.handled)) {
              lastAnsweredModel.current = requestId;
              setModelRequest(pending => pending?.requestId === requestId ? undefined : pending);
            }
            return result;
          }}
        />
      ) : null}
      {previewIntent && lease && (focused || held) && ((foreground && status === 'online') || holdingPreview) && current() ? (
        <PluginNativeIntent
          key={previewIntent.id}
          reconnecting={reconnecting}
          intent={previewIntent}
          deviceId={deviceId}
          pushRefreshActive={focused}
          minimized={held}
          onMinimize={onMinimize}
          onClose={() => {
            const token = lifetime.current;
            const intentId = previewIntent.id;
            dismissedPreviews.current.add(intentId);
            setPreviewIntent(undefined);
            onDismissShortcut?.();
            void invokePlugin(invoke, deviceId, pluginId, 'intent:ack', { pageId: lease, intentId })
              .catch(() => { if (lifetime.current === token && current()) setUnknown(true); });
          }}
          readPreview={async (url, offset, revision, options, signal) => {
            await confirmed(signal);
            if (!current() || !readable.current || AppState.currentState !== 'active')
              throw new Error('PLUGIN_PAGE_CLOSED');
            return invokePlugin<PluginPageFetchResult>(invoke, deviceId, pluginId, 'preview:fetch', {
              pageId: lease, intentId: previewIntent.id, url, offset,
              ...options,
              ...(revision ? { revision } : {}),
            });
          }}
          readMedia={() => Promise.reject(new Error('PLUGIN_PAGE_CLOSED'))}
        />
      ) : null}
      {onDismissShortcut ? (!previewIntent && !confirm && !modelRequest ? (
        <Modal transparent visible={focused && foreground} onRequestClose={onDismissShortcut}>
          <View style={styles.scrim}>
            <View style={[styles.dialog, styles.shortcutDialog]} accessibilityViewIsModal>
              <ScrollView style={styles.shortcutScroll} contentContainerStyle={styles.shortcutContent}>
                <Text style={styles.title}>{shortcutLabel}</Text>
                {unknown || actionFailed || status !== 'online' ? (
                  <Text style={styles.note}>{t(unknown ? 'plugins.pageUnconfirmed' : 'plugins.actionFailed')}</Text>
                ) : pluginNotice ? <Text style={styles.note}>{pluginNotice}</Text> :
                  <ActivityIndicator color={colors.textPrimary} />}
              </ScrollView>
              <Pressable accessibilityRole="button" style={styles.button} onPress={onDismissShortcut}>
                <Text style={styles.label}>{t('plugins.cancel')}</Text>
              </Pressable>
            </View>
          </View>
        </Modal>
      ) : null) : <>
      {structuredCard ? (
        <PluginStructuredCard
          lines={projectedLines}
          structured={structuredCard}
          items={items}
          liveStatus={live ? <LiveStatus label={live} /> : undefined}
          busyAction={busyAction}
          busyLabel={busyState?.label}
          locked={busy || unknown || status !== "online"}
          choose={choose}
        />
      ) : lines.length ? (
        <View style={styles.headerBlock}>
          <View style={styles.headerRow}>
            {titlePr ? (
              <View style={styles.headerMark}><titlePr.Icon size={iconSize.action} strokeWidth={iconStroke.regular} color={titlePr.color} /></View>
            ) : settingsAction && !titleLink ? (
              <View style={styles.headerMark}><GitBranch size={iconSize.action} strokeWidth={iconStroke.regular} color={colors.textSecondary} /></View>
            ) : null}
            <View style={[styles.cardHeader, styles.headerContent]}>
              {titleLink ? (
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={`${lines[0]}: ${t("plugins.openLinkHost", { host: titleLink.host })}`}
                  hitSlop={{ top: spacing.xs, bottom: spacing.xs }}
                  onPress={() => choose(titleLink.action)}
                  style={({ pressed }) => [styles.titleRow, pressed && styles.pressed]}
                >
                  <Text style={[styles.cardTitle, styles.titleText]}>{lines[0]}</Text>
                  <ExternalLink size={iconSize.sm} strokeWidth={iconStroke.thin} color={colors.textTertiary} style={styles.titleIcon} />
                </Pressable>
              ) : settingsAction ? (
                <Text selectable style={styles.cardTitle}>{lines[0]}</Text>
              ) : (
                <Text selectable style={styles.cardTitle}>{lines[0]}</Text>
              )}
              {headerSubLines.map((line, index) => (
                <Text key={index} selectable style={styles.note}>{line}</Text>
              ))}
            </View>
            {settingsAction ? (() => {
              const disabled = settingsAction.disabled || busy || unknown || status !== "online";
              return <Pressable
                accessibilityRole="button"
                accessibilityLabel={settingsAction.label}
                accessibilityState={{ expanded: settingsOpen, busy: busyAction === settingsAction.id, disabled }}
                disabled={disabled}
                onPress={() => choose(settingsAction)}
                hitSlop={6}
                style={({ pressed }) => [styles.settingsButton, disabled && styles.disabled, pressed && !disabled && styles.pressed]}
              >
                {settingsOpen ? <View pointerEvents="none" style={styles.settingsButtonActive} /> : null}
                {busyAction === settingsAction.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : <Settings size={iconSize.md} strokeWidth={iconStroke.regular} color={settingsOpen ? colors.textPrimary : colors.textTertiary} />}
              </Pressable>;
            })() : null}
          </View>
          {prDetailLines.length ? (
            <View style={styles.detailBlock}>
              {prDetailLines.map((line, index) => (
                <Text key={index} selectable style={styles.note}>{line}</Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
      {history ? <Pressable accessibilityRole="button" accessibilityState={{ expanded: historyExpanded }} onPress={() => setHistoryExpanded(!historyExpanded)}>
        <Text style={styles.note}>{historyExpanded ? '▾ ' : '▸ '}{t(legacyMail ? 'plugins.mailLegacy' : 'plugins.mailUpdated')}{' · '}{form?.find(f => f.name === 'subject')?.value}</Text>
      </Pressable> : null}
      {history && historyExpanded ? <View style={styles.root}>{form?.filter(f => f.value && f.kind !== 'hidden' && (f.kind !== 'mail-attachments' || visibleMailAttachments(formValues, f.name).length)).map(field =>
        <View key={field.name}><Text style={styles.note}>{field.label}</Text>
          {field.kind === 'mail-html' ? <MobileMailHtmlPreview html={field.value} images={mailPreviewImages(formValues, mail?.images)} deviceId={deviceId} /> :
            <Text style={styles.body}>{field.kind === 'mail-attachments' ? visibleMailAttachments(formValues, field.name).map(file => file.filename).join(' · ') : field.value}</Text>}
        </View>
      )}</View> : null}
      {!history && form?.length ? <View style={styles.form}>
        {form?.map((field) => {
          if (field.kind === 'hidden') return null;
          if (field.kind === 'mail-html') return <MobileMailHtmlPreview key={field.name} html={formValues[field.name]} images={mailPreviewImages(formValues, mail?.images)} deviceId={deviceId}
            disabled={busy || uploading || unknown || status !== 'online'}
            onValidationErrorChange={readonly ? undefined : error => setFieldValidationError(field.name, error)}
            onChange={readonly ? undefined : (html, text) => {
              const plain = field.name === 'quoteHtml' ? 'quote' : 'body';
              changeField(field.name, html, plain in formValues ? { [plain]: text } : undefined);
            }} />;
          if (field.kind === 'mail-attachments') {
            const files = visibleMailAttachments(formValues, field.name);
            if (!files.length && (readonly || !mailUpload) && !uploadError) return null;
            const attachDisabled = busy || uploading || unknown || formInvalid || status !== 'online';
            const removeDisabled = busy || uploading;
            return <View key={field.name} style={styles.fullField}>
            {mailUpload && !readonly && <Pressable accessibilityRole="button" accessibilityState={{ disabled: attachDisabled }} disabled={attachDisabled} style={({ pressed }) => [styles.attachButton, attachDisabled && styles.disabled, pressed && !attachDisabled && styles.pressed]} onPress={() => void attach()}><Text style={styles.note}>{uploading ? t('plugins.mailAttaching') : t('plugins.mailAttach')}</Text></Pressable>}
            {files.map(file => <View key={file.key} style={styles.attachment}>
              <Pressable accessibilityRole="button" accessibilityLabel={file.filename} disabled={!file.previewUrl || !onOpenAttachment} style={styles.attachmentOpen} onPress={() => file.previewUrl && onOpenAttachment?.(file.previewUrl, file.filename)}>
                <FileTypeIcon name={file.filename} mimeType={file.mimeType} />
                <View style={styles.attachmentText}><Text numberOfLines={1} style={styles.note}>{file.filename}</Text><Text style={styles.note}>{file.filename.split('.').pop()?.toUpperCase()}{file.bytes !== undefined ? ' · ' + formatByteSize(file.bytes) : ''}</Text></View>
              </Pressable>
              {!readonly && canInsertMailImage(formValues, file) && <Pressable accessibilityRole="button" accessibilityState={{ disabled: attachDisabled }} disabled={attachDisabled} style={({ pressed }) => [styles.attachButton, attachDisabled && styles.disabled, pressed && !attachDisabled && styles.pressed]} onPress={() => {
                const next = insertMailImage(formValues, field.name, file.key);
                changeField(field.name, next[field.name], next);
              }}><Text style={styles.note}>{t('plugins.mailInsertImage')}</Text></Pressable>}
              {!readonly && <Pressable accessibilityRole="button" accessibilityState={{ disabled: removeDisabled }} disabled={removeDisabled} style={({ pressed }) => [styles.attachButton, removeDisabled && styles.disabled, pressed && !removeDisabled && styles.pressed]} accessibilityLabel={t('plugins.mailRemoveAttachment', { name: file.filename })} onPress={() => {
                const next = removeMailAttachment(formValues, field.name, file.key);
                changeField(field.name, next[field.name], next);
              }}><Text style={styles.note}>×</Text></Pressable>}
            </View>)}
            {uploadError ? <Text style={styles.note}>{uploadError}</Text> : null}
          </View>;
          }
          if (field.kind === "recipients") {
            const group = form.filter(
              (f) => f.kind === "recipients" && (!['sent', 'deleted'].includes(mail?.state ?? '') || formValues[f.name]?.trim()),
            );
            if (group[0] !== field) return null;
            return (
              <PluginCardRecipients
                key={field.name}
                fields={group.map((f) => ({ ...f, value: formValues[f.name] }))}
                disabled={busy || uploading || readonly}
                readOnly={['sent', 'deleted'].includes(mail?.state ?? '')}
                onChange={changeField}
              />
            );
          }
          return (
            <View
              key={field.name}
              style={[
                styles.root,
                styles.fullField,
                !field.multiline && !field.collapsed && styles.inlineField,
              ]}
            >
              {field.collapsed ? (
                <Pressable
                  onPress={() =>
                    setExpanded({
                      ...expanded,
                      [field.name]: !expanded[field.name],
                    })
                  }
                >
                  <Text style={styles.note}>
                    {expanded[field.name] ? "▾ " : "▸ "}
                    {field.label}
                  </Text>
                </Pressable>
              ) : !field.multiline ? (
                <Text style={styles.note}>{field.label}</Text>
              ) : null}
              {(!field.collapsed || expanded[field.name]) && (
                <TextInput
                  accessibilityLabel={field.label}
                  value={formValues[field.name]}
                  multiline={field.multiline}
                  editable={!busy && !uploading && !readonly}
                  maxLength={GHOST_CARD_FORM_MAX_VALUE}
                  onChangeText={(value) => changeField(field.name, value)}
                  style={[
                    styles.formInput,
                    field.multiline && styles.multiline,
                  ]}
                />
              )}
            </View>
          );
        })}
      </View> : null}
      {!structuredCard && ((mail && !history) || prStatus.length || buttons.length || live || taskArchive || settingsOpen || items.some((action) => action.toggle) || modelChoices.length || modelPicker) ? <View style={mail && !history ? styles.mailFooter : compact ? styles.compactFooter : undefined}>
        {mail && !history ? (
          <View style={styles.mailInfo}>
            <Text style={styles.note}>{mail.fromLabel}: {mail.from}</Text>
            {mail.attachments.length && !form?.some(f => f.kind === 'mail-attachments') ? (
              <Text style={styles.note}>{mail.attachments.join(' · ')}</Text>
            ) : null}
            <Text style={[styles.note, styles.mailStatusNote]}>
              {mailCardStatus(mail, countdownNow)}
            </Text>
          </View>
        ) : null}
        {prStatus.map((slot) => <PrStatusRow key={slot.key} slot={slot} />)}
        {settingsOpen || items.some(action => action.toggle) || modelChoices.length || modelPicker ? <View style={settingsOpen ? styles.settingsPanel : styles.root}>
        {hasScopedSettings ? (
          <View style={styles.scopeHeader}>
            {prSettings?.lines[0] ? <Text style={styles.sectionLabel}>{prSettings.lines[0]}</Text> : null}
            <View style={styles.modelChoices}>
              {scopeTabs.map((tab) => {
                const selected = tab.selected === true;
                const tabDisabled = tab.disabled || busy || unknown || status !== "online";
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="tab"
                    accessibilityLabel={tab.label}
                    accessibilityState={{ selected, busy: busyAction === tab.id, disabled: tabDisabled }}
                    disabled={tabDisabled}
                    hitSlop={{ top: 5, bottom: 5 }}
                    onPress={() => choose(tab)}
                    style={({ pressed }) => [styles.modelChoice, selected && styles.modelChoiceSelected, tabDisabled && styles.disabled, pressed && !tabDisabled && styles.pressed]}
                  >
                    <View style={styles.buttonContent}>
                      {busyAction === tab.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : null}
                      <Text numberOfLines={1} style={[styles.modelChoiceLabel, styles.buttonText, !selected && styles.quietLabel]}>
                        {modelChoiceLabel(tab)}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
            {(prSettings?.lines[1] || resetAllAction) ? (
              <View style={styles.scopeContextRow}>
                {prSettings?.lines[1] ? <Text style={[styles.note, styles.scopeContextText]}>{prSettings.lines[1]}</Text> : <View style={styles.scopeContextText} />}
                {resetAllAction ? (() => {
                  const resetAllDisabled = resetAllAction.disabled || busy || unknown || status !== "online";
                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={resetAllAction.label}
                      accessibilityState={{ busy: busyAction === resetAllAction.id, disabled: resetAllDisabled }}
                      disabled={resetAllDisabled}
                      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                      onPress={() => choose(resetAllAction)}
                      style={({ pressed }) => [styles.resetLinkButton, resetAllDisabled && styles.disabled, pressed && !resetAllDisabled && styles.pressed]}
                    >
                      {busyAction === resetAllAction.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : null}
                      <Text style={styles.resetLinkLabel}>{resetAllAction.displayParts?.[0] ?? resetAllAction.label}</Text>
                    </Pressable>
                  );
                })() : null}
              </View>
            ) : null}
          </View>
        ) : settingsHeading ? <Text style={styles.sectionLabel}>{settingsHeading}</Text> : null}
        {(history ? [] : items).filter((action) => action.toggle).map((action) => {
          const resetKey = TOGGLE_RESET_KEY[action.id];
          const resetAction = resetKey ? resetByKey.get(resetKey) : undefined;
          return (
            <View key={action.id}>
              <View style={[styles.toggleRow, settingsOpen && styles.settingRow]}>
                <View style={styles.toggleText}>
                  <Text style={styles.label}>{action.toggle!.title}</Text>
                  {action.toggle!.hint ? <Text style={styles.note}>{action.toggle!.hint}</Text> : null}
                </View>
                {resetAction ? (() => {
                  const resetDisabled = resetAction.disabled || busy || unknown || status !== "online";
                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={resetAction.label}
                      accessibilityState={{ busy: busyAction === resetAction.id, disabled: resetDisabled }}
                      disabled={resetDisabled}
                      hitSlop={6}
                      onPress={() => choose(resetAction)}
                      style={({ pressed }) => [styles.resetIconButton, resetDisabled && styles.disabled, pressed && !resetDisabled && styles.pressed]}
                    >
                      {busyAction === resetAction.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : <RotateCcw size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary} />}
                    </Pressable>
                  );
                })() : null}
                {busyAction === action.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : null}
                <Switch
                  accessibilityState={{ busy: busyAction === action.id }}
                  accessibilityLabel={action.toggle!.title}
                  value={action.toggle!.on}
                  disabled={action.disabled || busy || unknown || status !== "online"}
                  onValueChange={() => choose(action)}
                />
              </View>
              {action.id === 'prset:autoMerge' && autoMergeConfirmActions.length > 0 ? (
                <View style={styles.confirmBanner}>
                  {confirmationNote ? <Text style={styles.note}>{confirmationNote}</Text> : null}
                  <View style={styles.actions}>
                    {autoMergeConfirmActions.map((confirmAction) => {
                      const confirmDisabled = confirmAction.disabled || busy || unknown || status !== "online";
                      return (
                        <Pressable
                          key={confirmAction.id}
                          accessibilityRole="button"
                          accessibilityLabel={confirmAction.label}
                          accessibilityState={{ busy: busyAction === confirmAction.id, disabled: confirmDisabled }}
                          disabled={confirmDisabled}
                          onPress={() => choose(confirmAction)}
                          style={({ pressed }) => [
                            styles.button,
                            styles.compactButton,
                            confirmAction.primary ? styles.sendButton : styles.prSecondaryButton,
                            confirmDisabled && styles.disabled,
                            pressed && !confirmDisabled && styles.pressed,
                          ]}
                        >
                          <View style={styles.buttonContent}>
                            {busyAction === confirmAction.id ? <ActivityIndicator size="small" color={confirmAction.primary ? colors.ctaText : colors.textPrimary} /> : null}
                            <Text style={[styles.label, styles.compactLabel, confirmAction.primary && styles.sendLabel]}>
                              {confirmAction.displayParts?.[0] ?? confirmAction.label}
                            </Text>
                          </View>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}
              {action.id === 'prset:follow' && followModeChoices.length > 0 ? (
                <View style={styles.followSubRow}>
                  <View style={styles.followSubControls}>
                    <View style={[styles.modelChoices, styles.followSubSegment]}>
                      {followModeChoices.map((choice) => {
                        const selected = choice.selected === true;
                        const choiceDisabled = choice.disabled || busy || unknown || status !== "online";
                        return (
                          <Pressable
                            key={choice.id}
                            accessibilityRole="radio"
                            accessibilityLabel={choice.label}
                            accessibilityState={{ checked: selected, busy: busyAction === choice.id, disabled: choiceDisabled }}
                            disabled={choiceDisabled}
                            hitSlop={{ top: 5, bottom: 5 }}
                            onPress={() => choose(choice)}
                            style={({ pressed }) => [styles.modelChoice, selected && styles.modelChoiceSelected, choiceDisabled && styles.disabled, pressed && !choiceDisabled && styles.pressed]}
                          >
                            <View style={styles.buttonContent}>
                              {busyAction === choice.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : null}
                              <Text numberOfLines={1} style={[styles.modelChoiceLabel, styles.buttonText, !selected && styles.quietLabel]}>
                                {modelChoiceLabel(choice)}
                              </Text>
                            </View>
                          </Pressable>
                        );
                      })}
                    </View>
                    {resetByKey.get('independentFollow') ? (() => {
                      const resetFollowMode = resetByKey.get('independentFollow')!;
                      const resetFollowDisabled = resetFollowMode.disabled || busy || unknown || status !== "online";
                      return (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={resetFollowMode.label}
                          accessibilityState={{ busy: busyAction === resetFollowMode.id, disabled: resetFollowDisabled }}
                          disabled={resetFollowDisabled}
                          hitSlop={6}
                          onPress={() => choose(resetFollowMode)}
                          style={({ pressed }) => [styles.resetIconButton, resetFollowDisabled && styles.disabled, pressed && !resetFollowDisabled && styles.pressed]}
                        >
                          {busyAction === resetFollowMode.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : <RotateCcw size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary} />}
                        </Pressable>
                      );
                    })() : null}
                  </View>
                </View>
              ) : null}
            </View>
          );
        })}
        {modelChoices.length || modelPicker ? <View style={styles.modelSection}>
          {modelHeading || modelHint ? (
            <View style={styles.modelHeadingGroup}>
              {modelHeading ? <Text style={styles.settingLabel}>{modelHeading}</Text> : null}
              {modelHint ? <Text style={styles.note}>{modelHint}</Text> : null}
            </View>
          ) : null}
          {modelChoices.length ? <View style={styles.modelChoices}>
            {modelChoices.map(action => {
              const selected = action.id === (modelPicker ? 'prset:model' : 'prset:modelTask');
              const choiceDisabled = action.disabled || busy || unknown || status !== 'online';
              return <Pressable key={action.id} accessibilityRole="radio"
                accessibilityLabel={action.label} accessibilityState={{ checked: selected, busy: busyAction === action.id, disabled: choiceDisabled }}
                disabled={choiceDisabled}
                hitSlop={{ top: 5, bottom: 5 }}
                onPress={() => choose(action)}
                style={({ pressed }) => [styles.modelChoice, selected && styles.modelChoiceSelected, choiceDisabled && styles.disabled, pressed && !choiceDisabled && styles.pressed]}>
                <View style={styles.buttonContent}>
                  {busyAction === action.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : null}
                  <Text numberOfLines={1} style={[styles.modelChoiceLabel, styles.buttonText, !selected && styles.quietLabel]}>{modelChoiceLabel(action)}</Text>
                </View>
              </Pressable>;
            })}
          </View> : null}
          {modelPicker ? (() => {
            const picker = modelPickerDisplay(modelPicker);
            const resetModel = resetByKey.get('followModel') ?? scopedModelReset;
            const clearTaskAction = modelPicker.clearAction;
            const showClearAction = clearTaskAction && !clearTaskAction.selected
              && resetModel?.id !== clearTaskAction.id
              && !modelChoices.some(choice => choice.id === clearTaskAction.id);
            const pickerDisabled = modelPicker.disabled || busy || unknown || status !== 'online';
            const clearDisabled = busy || unknown || status !== 'online';
            return (
              <View style={styles.modelPickerGroup}>
                <View style={styles.modelPickerRow}>
                  <Pressable accessibilityRole="button" accessibilityLabel={modelPicker.label}
                    accessibilityState={{ busy: busyAction === modelPicker.id, disabled: pickerDisabled }}
                    disabled={pickerDisabled}
                    onPress={() => choose(modelPicker)}
                    style={({ pressed }) => [styles.modelPicker, styles.modelPickerFlex, pickerDisabled && styles.disabled, pressed && !pickerDisabled && styles.pressed]}>
                    <View style={styles.modelPickerBody}>
                      <View style={styles.modelPickerPrimaryRow}>
                        <Text numberOfLines={1} style={[styles.settingLabel, styles.modelPickerName]}>{picker.primary}</Text>
                        {picker.extras.length ? (
                          <Text numberOfLines={1} style={styles.note}>{picker.extras.join(" · ")}</Text>
                        ) : null}
                      </View>
                      {picker.secondary ? (
                        <Text numberOfLines={1} style={styles.note}>{picker.secondary}</Text>
                      ) : null}
                    </View>
                    {busyAction === modelPicker.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : <ChevronDown size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary} />}
                  </Pressable>
                  {resetModel ? (() => {
                    const resetModelDisabled = resetModel.disabled || busy || unknown || status !== 'online';
                    return (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={resetModel.label}
                        accessibilityState={{ busy: busyAction === resetModel.id, disabled: resetModelDisabled }}
                        disabled={resetModelDisabled}
                        hitSlop={6}
                        onPress={() => choose(resetModel)}
                        style={({ pressed }) => [styles.resetIconButton, resetModelDisabled && styles.disabled, pressed && !resetModelDisabled && styles.pressed]}
                      >
                        {busyAction === resetModel.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : <RotateCcw size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary} />}
                      </Pressable>
                    );
                  })() : null}
                </View>
                {showClearAction ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={clearTaskAction.label}
                    accessibilityState={{ busy: busyAction === clearTaskAction.id, disabled: clearDisabled }}
                    disabled={clearDisabled}
                    hitSlop={{ top: 4, bottom: 4 }}
                    onPress={() => choose({ id: clearTaskAction.id, label: clearTaskAction.label, disabled: false })}
                    style={({ pressed }) => [styles.resetLinkButton, styles.modelClearLink, clearDisabled && styles.disabled, pressed && !clearDisabled && styles.pressed]}
                  >
                    {busyAction === clearTaskAction.id ? <ActivityIndicator size="small" color={colors.textPrimary} /> : null}
                    <Text style={styles.resetLinkLabel}>{clearTaskAction.label}</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })() : null}
        </View> : null}
        {settingsOpen ? remainingSettingsNotes.map((note, index) => (
          <Text key={index} style={styles.note}>{note}</Text>
        )) : null}
        </View> : null}
        {archiveHint ? <View style={styles.archiveHint} accessibilityLiveRegion="polite">
          <Text style={[styles.note, styles.archiveHintText]}>{t(archiveHint === "pending" ? "plugins.taskArchive.pending" : "plugins.taskArchive.cancelled")}</Text>
          {archiveHint === "pending" ? <Pressable accessibilityRole="button" accessibilityLabel={t("plugins.taskArchive.cancel")}
            hitSlop={{ top: spacing.xs, bottom: spacing.xs }}
            style={({ pressed }) => [styles.button, styles.compactButton, styles.quietButton, pressed && styles.pressed]}
            onPress={() => taskAutoArchive.cancel(sessionId)}>
            <Text style={[styles.label, styles.compactLabel, styles.quietLabel]}>{t("plugins.taskArchive.cancel")}</Text>
          </Pressable> : null}
        </View> : null}
        {buttons.length || live || (taskArchive && !history) ? <View style={[styles.actions, compact && (settingsAction ? styles.prActions : styles.compactActions)]}>
          {live && settingsAction ? <View style={styles.liveStart}><LiveStatus label={live} /></View> : null}
          {buttons.map((action) => {
            const sendNow = !!mail?.pendingSend && action.id === `mail:now:${mail.key}`;
            const canCancelPreparing = !history && mail?.state === 'sending' && !!mail.cancelLabel && action.id === `mail:cancel:${mail.key}`;
            const primary = action.primary || (!!mail && action.id === `mail:send:${mail.key}`);
            const host = action.url && !ghostCardSessionLinkId(action.url) ? linkHost(action.url) : undefined;
            const label = host ? t("plugins.openLinkHost", { host }) : action.label;
            const prSecondary = !!settingsAction && !primary && !host && !sendNow;
            const externalLink = !!action.url && !ghostCardSessionLinkId(action.url);
            const disabled = action.disabled || Boolean(action.submit && formInvalid) || (!externalLink && (busy || uploading || unknown || status !== "online")) || (readonly && !mail?.pendingSend && !canCancelPreparing && !action.id.startsWith('mail:continue:'));
            return (
              <Pressable
                key={action.id}
                accessibilityRole={action.url ? "link" : "button"}
                accessibilityState={{ busy: busyAction === action.id, disabled }}
                accessibilityLabel={sendNow && mail ? `${action.label}, ${mailCardStatus(mail, countdownNow)}` : host ? `${label}: ${action.label}` : action.label}
                disabled={disabled}
                hitSlop={compact ? { top: spacing.xs, bottom: spacing.xs } : undefined}
                style={({ pressed }) => [
                  styles.button,
                  compact && styles.compactButton,
                  prSecondary && styles.prSecondaryButton,
                  primary && styles.sendButton,
                  sendNow && styles.sendNowButton,
                  host && styles.quietButton,
                  disabled && styles.disabled,
                  pressed && !disabled && styles.pressed,
                ]}
                onPress={() => choose(action)}
              >
                {sendNow && mail ? (
                  <View pointerEvents="none" accessible={false} style={StyleSheet.absoluteFill}>
                    <View style={[styles.countdownFill, { width: `${(1 - mailSendRemainingFraction(mail, countdownNow)) * 100}%` }]} />
                  </View>
                ) : null}
                <View style={styles.buttonContent}>
                  {busyAction === action.id ? <ActivityIndicator size="small" color={primary ? colors.ctaText : colors.textPrimary} /> : null}
                  <Text style={[styles.label, styles.buttonText, compact && styles.compactLabel, primary && styles.sendLabel, host && styles.quietLabel]}>{busyText(action, label)}</Text>
                </View>
              </Pressable>
            );
          })}
          {taskArchive && !history ? (() => {
            const archiveDisabled = status !== "online";
            return <Pressable accessibilityRole="button" accessibilityLabel={t("plugins.taskArchive.now")}
              accessibilityState={{ disabled: archiveDisabled }}
              disabled={archiveDisabled}
              hitSlop={compact ? { top: spacing.xs, bottom: spacing.xs } : undefined}
              style={({ pressed }) => [styles.button, compact && styles.compactButton, styles.prSecondaryButton, archiveDisabled && styles.disabled, pressed && !archiveDisabled && styles.pressed]}
              onPress={() => taskAutoArchive.requestArchive(sessionId)}>
              <Text style={[styles.label, compact && styles.compactLabel]}>{t("plugins.taskArchive.now")}</Text>
            </Pressable>;
          })() : null}
          {live && !settingsAction ? <View style={compact && styles.liveEnd}><LiveStatus label={live} /></View> : null}
        </View> : null}
      </View> : null}
      {unknown || actionFailed ? (
        <Text style={styles.note}>
          {t(unknown ? "plugins.pageUnconfirmed" : "plugins.actionFailed")}
        </Text>
      ) : busyState?.slow || pendingNotice ? (
        <Text accessibilityLiveRegion="polite" style={styles.note}>
          {busyState?.slow ? t("plugins.actionSlow")
            : pendingNotice?.kind === "rejected" ? (pendingNotice.note ?? t("plugins.actionRejected"))
              : t("plugins.actionUnconfirmed")}
        </Text>
      ) : null}
      {pluginNotice ? (
        <Text accessibilityLiveRegion="polite" style={styles.note}>
          {pluginNotice}
        </Text>
      ) : null}
      </>}
      <Modal
        visible={Boolean(focused && foreground && (prompt || confirm))}
        transparent
        onRequestClose={() => {
          if (confirm) void answer(false);
          else setPrompt(undefined);
        }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          style={styles.scrim}
        >
          <View style={styles.dialog} accessibilityViewIsModal>
            <Text style={styles.title}>{confirm?.title ?? prompt?.label}</Text>
            {confirm ? (
              <Text style={styles.body}>{confirm.body}</Text>
            ) : (
              <TextInput
                autoFocus
                multiline
                value={draft}
                onChangeText={setDraft}
                maxLength={2000}
                placeholder={prompt?.prompt}
                style={styles.input}
              />
            )}
            <View style={styles.actions}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: answering }}
                style={({ pressed }) => [styles.button, answering && styles.disabled, pressed && !answering && styles.pressed]}
                disabled={answering}
                onPress={() => {
                  if (confirm) void answer(false);
                  else setPrompt(undefined);
                }}
              >
                <Text style={styles.label}>
                  {confirm?.cancelText ?? t("plugins.cancel")}
                </Text>
              </Pressable>
              {(() => {
                const confirmDisabled = answering || (!confirm && (!draft.trim() || busy || unknown));
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: confirmDisabled }}
                    style={({ pressed }) => [styles.button, confirmDisabled && styles.disabled, pressed && !confirmDisabled && styles.pressed]}
                    disabled={confirmDisabled}
                    onPress={() => {
                      if (confirm) void answer(true);
                      else if (prompt) void submit(prompt, draft.trim());
                    }}
                  >
                    <Text style={[styles.label, confirm?.danger && styles.danger]}>
                      {confirm?.confirmText ?? t("plugins.confirm")}
                    </Text>
                  </Pressable>
                );
              })()}
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}
const TOGGLE_RESET_KEY: Record<string, string> = {
  'prset:autoMerge': 'autoMerge',
  'prset:follow': 'autoFollow',
  'prset:rename': 'autoRename',
  'prset:archive': 'autoArchive',
};

function extractPrCardLines(
  projectedLines: string[],
  settingsOpen: boolean,
  hasModelChoices: boolean,
  hasModelPicker: boolean,
): {
  lines: string[];
  settingsHeading?: string;
  modelHeading?: string;
  modelHint?: string;
} {
  const modelLineCount = hasModelChoices ? (hasModelPicker ? 1 : 2) : 0;
  if (settingsOpen) {
    const count = 1 + modelLineCount;
    if (projectedLines.length > count) {
      const tail = projectedLines.slice(-count);
      return {
        lines: projectedLines.slice(0, -count),
        settingsHeading: tail[0],
        modelHeading: tail[1],
        modelHint: tail[2],
      };
    }
    return { lines: projectedLines };
  }
  if (modelLineCount > 0) {
    if (projectedLines.length >= 2 + modelLineCount) {
      const modelLines = projectedLines.slice(2, 2 + modelLineCount);
      return {
        lines: [...projectedLines.slice(0, 2), ...projectedLines.slice(2 + modelLineCount)],
        modelHeading: modelLines[0],
        modelHint: modelLines[1],
      };
    }
    if (projectedLines.length > modelLineCount) {
      const modelLines = projectedLines.slice(-modelLineCount);
      return {
        lines: projectedLines.slice(0, -modelLineCount),
        modelHeading: modelLines[0],
        modelHint: modelLines[1],
      };
    }
  }
  return { lines: projectedLines };
}

function modelChoiceLabel(action: Action): string {
  const clean = action.displayParts?.[0]?.trim();
  if (clean) return clean;
  return action.label.replace(/\s*(?:（(?:当前|現在)）|\((?:current|현재)\))\s*$/, "").trim() || action.label;
}

function modelPickerDisplay(action: Action): { primary: string; secondary?: string; extras: string[] } {
  const parts = action.displayParts?.filter(Boolean) ?? [];
  const unwrapped = parts[0]
    ?? action.label.match(/^.+?(?:（(?:当前|現在)：|\((?:now\s+|현재:\s*))(.+)[）)]$/)?.[1]?.trim()
    ?? action.label;
  const extras = parts.slice(1);
  const sep = unwrapped.indexOf(" · ");
  if (sep > 0) {
    const primary = unwrapped.slice(0, sep).trim();
    const secondary = unwrapped.slice(sep + 3).trim();
    if (primary && secondary) return { primary, secondary, extras };
  }
  return { primary: unwrapped, extras };
}

const CHECK_ICONS = { checksFailed: CircleX, checksPending: Clock, checksPassed: Check, checksSkipped: CircleMinus } as const;

function PrStatusRow({ slot }: { slot: PrStatusSlot }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (!slot.status) {
    if (!slot.fallback.length) return null;
    return (
      <View style={styles.statusRow}>
        {slot.fallback.map((label, index) => (
          <View key={`${index}:${label}`} style={styles.statusItem}>
            <View style={[styles.statusDot, styles.dotWait]} />
            <Text style={styles.note}>{label}</Text>
          </View>
        ))}
      </View>
    );
  }
  const items = prStatusItemKeys(slot.status);
  if (!items.length) return null;
  return (
    <View style={styles.statusRow}>
      {items.map(({ tone, key, count }) => {
        if (key in CHECK_ICONS) {
          const Icon = CHECK_ICONS[key as keyof typeof CHECK_ICONS];
          const failed = key === "checksFailed";
          return (
            <View key={key} style={styles.statusItem}>
              <Icon size={iconSize.xs} strokeWidth={iconStroke.regular}
                color={failed ? colors.statusError : key === "checksPassed" ? colors.statusDone : colors.textSecondary} />
              <Text style={styles.note}>
                <Text style={styles.statusCount}>{count}</Text> {t(`plugins.prStatus.${key}`)}
              </Text>
            </View>
          );
        }
        const color = key === "threadsOpen" ? styles.statusAccentText : tone === "bad" ? styles.statusBadText
          : key === "merged" ? styles.statusMergedText : key === "mergeReady" ? styles.statusGoodText : undefined;
        return (
          <Text key={key} style={[styles.note, color]}>
            {t(`plugins.prStatus.${key}`, count === undefined ? undefined : { count })}
          </Text>
        );
      })}
    </View>
  );
}

function LiveStatus({ label }: { label: string }) {
  const styles = useThemedStyles(makeStyles);
  const pulse = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    let loop: Animated.CompositeAnimation | undefined;
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
      if (cancelled || reduced) return;
      loop = Animated.loop(Animated.timing(pulse, { toValue: 1, duration: 1800, useNativeDriver: true }));
      loop.start();
    });
    return () => { cancelled = true; loop?.stop(); };
  }, [pulse]);
  return (
    <View style={styles.liveStatus} accessibilityRole="text" accessibilityLabel={label}>
      <View style={styles.liveDotWrap}>
        <Animated.View style={[styles.liveDot, styles.dotGood, {
          opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.55, 0] }),
          transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 2.6] }) }],
        }]} />
        <View style={[styles.liveDot, styles.dotGood]} />
      </View>
      <Text style={styles.note}>{label}</Text>
    </View>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    root: { gap: spacing.sm },
    mailCard: { borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, borderRadius: radius.container, padding: spacing.md, backgroundColor: c.surfaceElevated },
    deletedMail: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.sm },
    deletedSubject: { flex: 1, minWidth: 0 },
    attachButton: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.sm },
    attachment: { flexDirection: 'row', alignItems: 'center', borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, borderRadius: radius.container, marginBottom: spacing.xs },
    attachmentOpen: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.sm, minHeight: 44, flex: 1, minWidth: 0 },
    attachmentText: { flex: 1, minWidth: 0 },
    mailFooter: {
      gap: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      paddingVertical: spacing.sm,
    },
    mailInfo: { minWidth: 0, gap: 0 },
    form: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
    inlineField: {
      flexDirection: "row",
      alignItems: "center",
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    fullField: { width: "100%" },
    formInput: {
      color: c.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
      padding: spacing.xs,
      flex: 1,
      minWidth: 0,
      minHeight: 36,
      borderRadius: radius.pill,
    },
    multiline: {
      minHeight: 140,
      width: "100%",
      flex: 0,
      borderRadius: radius.control,
      textAlignVertical: "top",
    },
    actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: 'flex-end', gap: spacing.sm },
    compactActions: { justifyContent: "flex-start", alignItems: "center" },
    prActions: { justifyContent: "flex-end", alignItems: "center" },
    compactButton: { minHeight: 36, paddingVertical: 0, paddingHorizontal: spacing.md },
    prSecondaryButton: { backgroundColor: c.surfaceChip },
    compactLabel: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
    liveEnd: { marginLeft: "auto" },
    liveStart: { marginRight: "auto" },
    archiveHint: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", columnGap: spacing.sm, rowGap: spacing.xs },
    archiveHintText: { flexShrink: 1 },
    compactFooter: { gap: spacing.md },
    headerBlock: { gap: spacing.sm },
    detailBlock: { gap: spacing.xs },
    headerRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
    headerMark: { marginTop: (lineHeight.body - iconSize.action) / 2 },
    headerContent: { flex: 1, minWidth: 0 },
    cardHeader: { gap: 2 },
    settingsButton: { width: 32, height: 32, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
    settingsButtonActive: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, borderRadius: radius.pill, backgroundColor: c.textPrimary, opacity: 0.07 },
    settingsPanel: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.border, paddingTop: spacing.md },
    scopeHeader: { gap: spacing.xs, paddingBottom: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: c.border },
    scopeContextRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
    scopeContextText: { flex: 1, minWidth: 0 },
    resetLinkButton: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingVertical: 2 },
    resetLinkLabel: { color: c.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
    resetIconButton: { width: 32, height: 32, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
    confirmBanner: { gap: spacing.xs, paddingVertical: spacing.sm, paddingHorizontal: spacing.md, borderRadius: radius.control, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, backgroundColor: c.surface, marginBottom: spacing.sm },
    followSubRow: { paddingLeft: spacing.md, paddingBottom: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: c.border },
    followSubControls: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    followSubSegment: { flex: 1 },
    sectionLabel: { color: c.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.semibold, marginBottom: spacing.xs },
    settingRow: { paddingVertical: spacing.md, alignItems: 'flex-start', borderBottomWidth: StyleSheet.hairlineWidth, borderColor: c.border },
    settingLabel: { color: c.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
    modelHeadingGroup: { gap: 2 },
    modelSection: { gap: spacing.sm, paddingTop: spacing.md },
    modelPickerGroup: { gap: spacing.xs },
    modelPickerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    modelPickerFlex: { flex: 1, minWidth: 0 },
    modelClearLink: { alignSelf: 'flex-start' },
    modelChoices: { flexDirection: 'row', padding: spacing.xs, gap: spacing.xs, backgroundColor: c.surfaceListExpanded, borderRadius: radius.pill },
    modelChoice: { flex: 1, minWidth: 0, minHeight: 34, paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: 'transparent' },
    modelChoiceSelected: { backgroundColor: c.sheetActionSurface, borderColor: c.border },
    modelChoiceLabel: { color: c.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
    modelPicker: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44, paddingVertical: spacing.sm, paddingHorizontal: spacing.md, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, borderRadius: radius.control, backgroundColor: c.surface },
    modelPickerBody: { flex: 1, minWidth: 0, gap: 2 },
    modelPickerPrimaryRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    modelPickerName: { flexShrink: 1 },
    cardTitle: { color: c.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold },
    titleRow: { flexDirection: "row", alignItems: "flex-start", alignSelf: "flex-start", maxWidth: "100%", gap: 6 },
    titleText: { flexShrink: 1 },
    titleIcon: { marginTop: (lineHeight.body - iconSize.sm) / 2 },
    pressed: { opacity: 0.72 },
    disabled: { opacity: 0.45 },
    sendButton: { backgroundColor: c.cta },
    quietButton: { backgroundColor: "transparent", paddingHorizontal: spacing.sm },
    quietLabel: { color: c.textSecondary },
    toggleRow: { flexDirection: "row", alignItems: "center", gap: spacing.md, minHeight: 44 },
    toggleText: { flex: 1, minWidth: 0 },
    statusRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: spacing.md, rowGap: spacing.xs },
    statusItem: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
    statusDot: { width: 7, height: 7, borderRadius: radius.pill },
    statusGoodText: { color: c.statusDone },
    statusMergedText: { color: c.prMerged },
    statusBadText: { color: c.errorText },
    statusAccentText: { color: c.statusAccent },
    statusCount: { fontWeight: fontWeight.medium, fontVariant: ["tabular-nums"] },
    dotGood: { backgroundColor: c.statusDone },
    dotBad: { backgroundColor: c.statusError },
    dotWait: { borderWidth: 1.5, borderColor: c.textTertiary },
    liveStatus: { flexDirection: "row", alignItems: "center", gap: spacing.sm, minHeight: 44, paddingHorizontal: spacing.xs },
    liveDotWrap: { width: 7, height: 7 },
    liveDot: { position: "absolute", width: 7, height: 7, borderRadius: radius.pill },
    sendLabel: { color: c.ctaText },
    countdownFill: { height: "100%", backgroundColor: c.textPrimary, opacity: 0.14 },
    sendNowButton: { backgroundColor: c.surface, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth, borderColor: c.border },
    buttonText: { flexShrink: 1 },
    buttonContent: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
    button: {
      minHeight: 44,
      padding: spacing.md,
      borderRadius: radius.pill,
      justifyContent: "center",
      backgroundColor: c.surfaceChip,
    },
    label: {
      color: c.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    note: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    mailStatusNote: {
      fontVariant: ["tabular-nums"],
    },
    body: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    title: {
      color: c.textPrimary,
      fontSize: typeScale.title,
      lineHeight: lineHeight.title,
      fontWeight: fontWeight.semibold,
    },
    input: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
      minHeight: 100,
      padding: spacing.md,
      borderRadius: radius.control,
      backgroundColor: c.surface,
    },
    danger: { color: c.destructive },
    shortcutDialog: { maxHeight: '90%' },
    shortcutScroll: { flexGrow: 0, flexShrink: 1 },
    shortcutContent: { gap: spacing.md },
    scrim: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: spacing.lg,
      backgroundColor: c.overlay,
    },
    dialog: {
      backgroundColor: c.surfaceElevated,
      padding: spacing.lg,
      gap: spacing.md,
      borderRadius: radius.container,
      width: "100%",
      maxWidth: 420,
    },
  });
