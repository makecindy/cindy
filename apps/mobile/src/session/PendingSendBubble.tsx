import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { OutboxUploadStatus } from './OutboxUploadStatus';
import { useTranslation } from 'react-i18next';
import { humanizeOutboxFailureError } from '@/device-link/remoteStatus';
import { ActivityIndicator, Animated, Easing, Pressable, StyleSheet, View, type GestureResponderEvent, type LayoutChangeEvent } from 'react-native';
import { userImageTileHeight } from '@cindy/maker-shared/user-image-strip';
import { AttachmentImageRow } from '@/session/AttachmentImageRow';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { CompanionFadeIn } from '@/session/CompanionEntering';
import { LOCAL_SEND_STATUS_DELAY_MS, localSendStartedAt } from '@/session/localSendMotion';
import { Text, TextInput } from '@/components/AppText';
import { MessageDeleteMenu } from './MessageDeleteMenu';
import { maintenanceDraftText } from './maintenanceOutboxDraft';
import type { DurableOutboxRecord } from './durableOutbox';
import { NativePullDownMenu, usesNativePullDownMenu, type NativePullDownAction } from '@/platform/chrome/NativePullDownMenu';
import { AnchoredPullDownMenu } from '@/platform/chrome/AnchoredPullDownMenu';
import { buildMessageContentLayout } from '@/session/messageContentLayout';
import { summarizeMessageBubblePresentation } from '@/session/messagePresentation';
import { LONG_USER_MESSAGE_COLLAPSED_LINES, LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD, mayExceedVisualLineThreshold, resolveUserMessageCollapse } from '@/session/userMessageCollapse';
import { sentInlineTokensDisplayText } from '@/session/sentMessageAtoms';
import { SentInlineAtomBody } from '@/session/SentInlineAtomBody';
import { MessageBodyTapBoundary } from '@/session/ShareMessageCheckbox';
import { shareSelectionTapMoved, shouldCommitShareSelectionTap, type ShareSelectionTapPoint } from '@/session/shareSelectionTap';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronDown,
  CircleAlert,
  Clock,
  Ghost,
  ListEnd,
  Monitor,
  Paperclip,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Send,
  Smartphone,
  Timer,
  Trash2,
  type LucideIcon,
} from 'lucide-react-native';
import { shouldShowSourceDevice } from '@cindy/maker-shared/message-source';
import { sourceDeviceLabel } from '@/session/messageSourceLabels';
import { useRemoteDeviceIdentity } from '@/session/remoteSessionStore';
import { useSentAttachmentThumbUri } from '@/session/sentAttachmentThumbStore';
import {
  isPendingSendItemInteractive,
  isPendingSendItemSelected,
  pendingSendSpins,
  type MobilePendingSendItem,
  type MobilePendingSendSourceKind,
} from '@/session/pendingSendItems';
import {
  isDesktopLocalMediaUrl,
  type ResolveRemoteMediaFn,
} from '@/session/remoteMedia';
import type { MobileOutboxThumb } from '@/session/sessionOutbox';
import type { MessagePayload } from '@/session/messagePayload';
import { pendingSendGalleryImage } from '@/session/pendingSendImages';
import { CompanionTaskLetterPill } from '@/session/CompanionTaskLinks';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  motionDuration,
  motionEasing,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { radius, spacing, typeScale } from '@/theme/tokens';
import { createReadingStyles } from '@/theme/useReadingStyles';
import { useUserBubbleAppearance } from '@/theme/userBubblePreference';
import { isWallpaperActive, useWallpaper, wallpaperRaisedFill } from '@/theme/wallpaper';

function sourceIcon(kind: MobilePendingSendSourceKind): LucideIcon {
  switch (kind) {
    case 'automation': return Timer;
    case 'orca': return Bot;
    case 'plugin': return Ghost;
    default: return Send;
  }
}

export interface PendingSendBubbleActions {
  selectedClientId: string | null;
  onSelect(clientId: string | null): void;
  onRemove(clientId: string): void;
  onBeginEdit(clientId: string): void;
  onSteer(clientId: string): void;
  onMove(clientId: string, direction: 'up' | 'down'): void;
  onSetHold?(clientId: string, held: boolean): void;
  waitingComputerName?: string;
  onReconnectComputer?(): void;
  onRetryOutbox(clientId: string): void;
  onSaveMaintenanceDraft?(record: DurableOutboxRecord, text: string): Promise<boolean>;
  onRemoveOutbox(clientId: string): void;
  onMutateUnsent?(mutation: import('@cindy/device-link').UnsentInputMutation): void;
  busy?: boolean;
}

function useThumbCellUri(
  thumb: MobileOutboxThumb,
  resolveRemoteMedia?: ResolveRemoteMediaFn,
  failedUris: readonly string[] = [],
): string | null {
  const identity = thumb.uri ?? thumb.ossRef ?? thumb.key;
  const previewRef = thumb.previewRef ?? thumb.ossRef;
  const durableUri = useSentAttachmentThumbUri(previewRef);
  const localUri = [durableUri, thumb.uri].find((uri) => uri && !failedUris.includes(uri)) ?? null;
  const [remoteState, setRemoteState] = useState<{ uri: string; identity: string } | null>(null);
  const remoteUri = remoteState?.identity === identity && !failedUris.includes(remoteState.uri) ? remoteState.uri : null;
  const remoteCandidate = localUri ? null : thumb.ossRef;
  useEffect(() => {
    if (!remoteCandidate || !resolveRemoteMedia || !isDesktopLocalMediaUrl(remoteCandidate)) {
      return undefined;
    }
    let cancelled = false;
    const controller = new AbortController();
    void (async () => {
      try {
        const resolved = await resolveRemoteMedia(
          { kind: 'image', url: remoteCandidate, previewable: false, thumbnail: true },
          { signal: controller.signal },
        );
        if (!cancelled && resolved.url) setRemoteState({ uri: resolved.url, identity });
      } catch {
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [identity, remoteCandidate, resolveRemoteMedia]);
  const candidate = localUri ?? remoteUri;
  const shownRef = useRef<{ uri: string; identity: string } | null>(null);
  const shown = shownRef.current?.identity === identity && !failedUris.includes(shownRef.current.uri) ? shownRef.current.uri : null;
  useLayoutEffect(() => {
    if (candidate && !shown) {
      shownRef.current = { uri: candidate, identity };
    }
  }, [candidate, identity, shown]);
  return shown ?? candidate;
}

function ThumbCell({
  thumb,
  slot,
  tileHeight,
  resolveRemoteMedia,
  renderImage,
  onOpenImage,
  onRetry,
}: {
  renderImage: (uri: string | null, sourceUri: string | null, onError: () => void, tileHeight: number) => ReactNode;
  thumb: MobileOutboxThumb;
  slot: number;
  tileHeight: number;
  onRetry?: () => void;
  resolveRemoteMedia?: ResolveRemoteMediaFn;
  onOpenImage?: (payload: MessagePayload) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [failedUris, setFailedUris] = useState<readonly string[]>([]);
  const uri = useThumbCellUri(thumb, resolveRemoteMedia, failedUris);
  const image = pendingSendGalleryImage(thumb, uri, slot);
  const canOpen = !!image && !!onOpenImage;
  return (
    <Pressable
      accessibilityLabel={image?.title}
      accessibilityRole="button"
      accessibilityState={{ disabled: !canOpen }}
      disabled={!canOpen}
      onPress={(event) => {
        event.stopPropagation();
        if (image) onOpenImage?.(image.payload);
      }}
      style={styles.thumbCell}
      testID={`pendingSend.image.${thumb.key}`}
    >
      {renderImage(uri, thumb.uri, () => {
        if (uri) setFailedUris((failed) => failed.includes(uri) ? failed : [...failed, uri]);
      }, tileHeight)}
      {thumb.uploading ? (
        <View pointerEvents="none" style={styles.thumbUploadingOverlay}>
          <ActivityIndicator color={colors.ctaText} size="small" />
        </View>
      ) : thumb.failed ? (
        <View pointerEvents="box-none" style={styles.thumbUploadingOverlay}>
          <Pressable
            accessibilityLabel={t('message.queue.retryImage')}
            accessibilityRole="button"
            disabled={!onRetry}
            hitSlop={6}
            onPress={(event) => { event.stopPropagation(); onRetry?.(); }}
            style={({ pressed }) => [styles.thumbRetry, pressed && styles.pressed]}
            testID={`pendingSend.imageRetry.${thumb.key}`}
          >
            <RotateCcw color={colors.errorText} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          </Pressable>
        </View>
      ) : null}
    </Pressable>
  );
}

function AttachmentThumbStrip({
  align,
  thumbs,
  resolveRemoteMedia,
  renderImage,
  onOpenImage,
  onRetry,
}: {
  align: 'left' | 'right';
  renderImage: (uri: string | null, sourceUri: string | null, onError: () => void, tileHeight: number) => ReactNode;
  onRetry?: () => void;
  thumbs: readonly MobileOutboxThumb[];
  resolveRemoteMedia?: ResolveRemoteMediaFn;
  onOpenImage?: (payload: MessagePayload) => void;
}) {
  if (thumbs.length === 0) return null;
  const tileHeight = userImageTileHeight(thumbs.length);
  return (
    <AttachmentImageRow align={align} tileHeight={tileHeight} testID="pendingSend.thumbStrip">
      {thumbs.map((thumb, slot) => (
        <ThumbCell renderImage={renderImage} key={thumb.key} resolveRemoteMedia={resolveRemoteMedia}
          thumb={thumb} slot={slot} tileHeight={tileHeight} onOpenImage={onOpenImage} onRetry={onRetry} />
      ))}
    </AttachmentImageRow>
  );
}

function useLocalSendStatusShown(key: string): boolean | 'revealed' {
  const sentAt = localSendStartedAt(key);
  const remaining = sentAt === null ? 0 : sentAt + LOCAL_SEND_STATUS_DELAY_MS - Date.now();
  const waiting = remaining > 0;
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  useEffect(() => {
    if (!waiting || sentAt === null) return undefined;
    const timer = setTimeout(() => setRevealedKey(key), Math.max(0, sentAt + LOCAL_SEND_STATUS_DELAY_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [key, sentAt, waiting]);
  if (revealedKey === key) return 'revealed';
  return !waiting;
}

function useAnimatedOpacity(target: number): Animated.Value {
  const reduceMotion = useReduceMotionEnabled();
  const value = useRef(new Animated.Value(target)).current;
  useEffect(() => {
    if (reduceMotion !== false) {
      value.setValue(target);
      return undefined;
    }
    const timing = Animated.timing(value, {
      toValue: target, duration: motionDuration.fast, easing: Easing.bezier(...motionEasing.out), useNativeDriver: true,
    });
    timing.start();
    return () => timing.stop();
  }, [reduceMotion, target, value]);
  return value;
}

export function PendingSendBubble({
  item,
  actions,
  resolveRemoteMedia,
  renderImage,
  renderText,
  renderFile,
  renderReplyQuote,
  screenWidth,
  viewerDeviceId,
  hostDeviceId,
  taskLetter,
  onOpenImage,
}: {
  viewerDeviceId?: string | null;
  hostDeviceId?: string;
  taskLetter?: MobilePendingSendItem['taskLetter'];
  renderImage: (uri: string | null, sourceUri: string | null, onError: () => void, tileHeight: number) => ReactNode;
  renderText: (text: string, index: number, longMessage: boolean) => ReactNode;
  renderFile: (name: string, index: number) => ReactNode;
  renderReplyQuote?: (quote: NonNullable<MobilePendingSendItem['replyQuote']>) => ReactNode;
  screenWidth?: number;
  item: MobilePendingSendItem;
  actions: PendingSendBubbleActions;
  resolveRemoteMedia?: ResolveRemoteMediaFn;
  onOpenImage?: (payload: MessagePayload) => void;
}) {
  const styles = usePendingReadingStyles();
  const { colors, mode } = useTheme();
  const { selected: wallpaper, appearance: paperAppearance } = useWallpaper();
  const { t } = useTranslation();
  const { colors: userBubbleColors } = useUserBubbleAppearance();
  const spinning = pendingSendSpins(item.phase);
  const editing = item.phase === 'editing';
  const failed = item.phase === 'failed';
  const accepted = item.phase === 'accepted';
  const [draftEdit, setDraftEdit] = useState<{ record: DurableOutboxRecord; text: string } | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const maintenanceDraft = item.maintenanceDraft;
  const saveMaintenanceDraft = actions.onSaveMaintenanceDraft;
  const activeEdit = draftEdit && draftEdit.record === item.maintenanceDraft ? draftEdit : null;
  const mutateFailed = (action: 'retry' | 'delete') => {
    if (item.unsentGeneration) {
      actions.onMutateUnsent?.({ clientId: item.clientId, generation: item.unsentGeneration, action });
    } else if (action === 'retry') actions.onRetryOutbox(item.clientId);
    else actions.onRemoveOutbox(item.clientId);
  };
  const errorText = humanizeOutboxFailureError(item.errorText);
  const interactive = isPendingSendItemInteractive(item);
  const outbox = interactive && item.actions === null;
  const selected = isPendingSendItemSelected(item, actions.selectedClientId);
  const bubbleLabel = item.text || t('message.queue.attachmentMessage');
  const uploadsPending = item.phase === 'uploading';
  const statusShown = useLocalSendStatusShown(item.key);
  const waiting = item.phase === 'waiting';
  const pendingText = item.pendingDelivery && item.phase === 'sending';
  const queued = item.phase === 'queued' && !!item.actions;
  const failedImages = item.thumbs.filter((thumb) => thumb.failed).length;
  const contentOpacity = useAnimatedOpacity(editing ? 0.38 : 1);
  const layout = buildMessageContentLayout({ screenWidth });
  const rendersSentInlineBody = item.sentInlineTokens.some((token) => token.kind !== 'text');
  const displayBody = rendersSentInlineBody ? sentInlineTokensDisplayText(item.sentInlineTokens) : item.text;
  const density = summarizeMessageBubblePresentation({ kind: 'user', body: displayBody, attachmentCount: item.attachmentCount }).density;
  const [measuredBody, setMeasuredBody] = useState<{ body: string; lines: number } | null>(null);
  const [expandedBody, setExpandedBody] = useState<string | null>(null);
  const measureBody = mayExceedVisualLineThreshold(displayBody);
  const collapseResolved = measureBody && resolveUserMessageCollapse(
    displayBody, measuredBody?.body === displayBody ? measuredBody.lines : null,
    LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
  );
  const [collapseLatchBody, setCollapseLatchBody] = useState<string | null>(null);
  const collapseLatched = collapseLatchBody === displayBody;
  useEffect(() => {
    if (collapseResolved && !collapseLatched) setCollapseLatchBody(displayBody);
  }, [collapseResolved, collapseLatched, displayBody]);
  const shouldCollapse = (measureBody && collapseLatched) || collapseResolved;
  const expanded = expandedBody === displayBody;
  const collapsedLines = shouldCollapse && !expanded ? LONG_USER_MESSAGE_COLLAPSED_LINES : undefined;
  const hasBody = !!displayBody;
  const hasAttachments = item.thumbs.length > 0 || !!item.fileNames?.length;
  const [letterClientId, setLetterClientId] = useState<string | null>(null);
  const letterExpanded = letterClientId === item.clientId;
  const letterActive = Boolean(taskLetter) && !editing && !activeEdit;
  const letterSending = letterActive && (item.phase === 'sending' || item.phase === 'settling');
  const letterPreview = displayBody.trimStart().split('\n', 1)[0]!.trimEnd();
  const [badgeAnchor, setBadgeAnchor] = useState<{ clientId: string; left: number } | null>(null);
  const bubbleTouchOriginRef = useRef<{ start: ShareSelectionTapPoint; startedAt: number } | null>(null);
  const pendingCommitFrameRef = useRef<number | null>(null);
  const cancelBubbleTouch = useCallback(() => {
    bubbleTouchOriginRef.current = null;
    if (pendingCommitFrameRef.current !== null) cancelAnimationFrame(pendingCommitFrameRef.current);
    pendingCommitFrameRef.current = null;
  }, []);
  useLayoutEffect(() => cancelBubbleTouch, [cancelBubbleTouch, item.clientId, interactive, selected]);
  const handleBubbleTouchStart = (event: GestureResponderEvent) => {
    cancelBubbleTouch();
    if (event.nativeEvent.touches.length !== 1) return;
    bubbleTouchOriginRef.current = { start: event.nativeEvent, startedAt: Date.now() };
  };
  const handleBubbleTouchMove = (event: GestureResponderEvent) => {
    const origin = bubbleTouchOriginRef.current;
    if (!origin) return;
    if (shareSelectionTapMoved(origin.start, event.nativeEvent)) cancelBubbleTouch();
  };
  const handleBubbleTouchEnd = (event: GestureResponderEvent) => {
    const origin = bubbleTouchOriginRef.current;
    bubbleTouchOriginRef.current = null;
    if (origin && event.nativeEvent.touches.length === 0 && shouldCommitShareSelectionTap({
      durationMs: Date.now() - origin.startedAt,
      moved: shareSelectionTapMoved(origin.start, event.nativeEvent),
    })) {
      pendingCommitFrameRef.current = requestAnimationFrame(() => {
        pendingCommitFrameRef.current = null;
        actions.onSelect(selected ? null : item.clientId);
      });
    }
  };
  const measureBadgeAnchor = (event: LayoutChangeEvent) => {
    const left = Math.max(0, event.nativeEvent.layout.x - 28 - spacing.sm);
    setBadgeAnchor((current) => current?.clientId === item.clientId && current.left === left
      ? current : { clientId: item.clientId, left });
  };
  const badgePosition = badgeAnchor?.clientId === item.clientId
    ? { left: badgeAnchor.left } : { right: 0, opacity: 0 };
  const statusLabel = item.historyConfirmation
    ? `${bubbleLabel} · ${t('message.queue.deliveryUnconfirmed')}`
    : failed ? t('message.queue.sendFailedMessage', { text: bubbleLabel })
    : item.phase === 'saving' ? `${bubbleLabel} · ${t('message.queue.savingLocally')}`
    : item.waitingFor === 'previous'
      ? `${bubbleLabel} · ${t('message.queue.waitingForPrevious')}`
    : waiting || item.waitingForRemoteAccount
      ? t('message.queue.waitingMessage', { text: bubbleLabel })
    : spinning
      ? t('message.queue.sendingMessage', { text: bubbleLabel })
      : item.queueIndex !== null
        ? item.workdirMissing
          ? `${bubbleLabel} · ${t('message.queue.workdirMissingStatus')}`
          : t('message.queue.queuedMessageLabel', { index: item.queueIndex, text: bubbleLabel })
        : t('message.queue.sendingMessage', { text: bubbleLabel });
  const SourceIcon = item.source ? sourceIcon(item.source.kind) : null;
  const [sourceIdVisible, setSourceIdVisible] = useState(false);
  const [deviceIdVisible, setDeviceIdVisible] = useState(false);
  const directory = useRemoteDeviceIdentity();
  const showDevice = shouldShowSourceDevice(item.sourceDevice, viewerDeviceId);
  const deviceLabel = showDevice && item.sourceDevice ? sourceDeviceLabel(item.sourceDevice, directory) : null;
  const deviceIdText = showDevice && item.sourceDevice
    ? t('message.renderer.sourceDeviceId', { id: item.sourceDevice.deviceId })
    : null;
  const DeviceIcon = item.sourceDevice?.platform === 'mobile' ? Smartphone : Monitor;

  return (
    <View style={[styles.rowWrap, letterActive && styles.rowWrapLetter]} testID={`pendingSend.row.${item.clientId}`}>
      {item.sharedAuthorName ? (
        <View style={styles.sourceStack}>
          <View
            accessible
            accessibilityLabel={t('message.renderer.sharedAuthor', { name: item.sharedAuthorName })}
            accessibilityRole="text"
            style={styles.sourceRow}
            testID={`pendingSend.sharedAuthor.${item.clientId}`}
          >
            <Text numberOfLines={1} style={styles.sourceText}>{item.sharedAuthorName}</Text>
          </View>
        </View>
      ) : null}
      {!letterActive && item.source && SourceIcon ? (
        <View style={styles.sourceStack}>
          <Pressable
            accessibilityHint={item.source.idText}
            accessibilityLabel={item.source.label}
            accessibilityRole="text"
            disabled={!item.source.idText}
            hitSlop={8}
            onLongPress={item.source.idText ? () => setSourceIdVisible((visible) => !visible) : undefined}
            style={styles.sourceRow}
            testID={`pendingSend.source.${item.clientId}`}
          >
            <SourceIcon color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />
            <Text numberOfLines={1} style={styles.sourceText}>{item.source.label}</Text>
          </Pressable>
          {sourceIdVisible && item.source.idText ? (
            <Text selectable style={styles.sourceText} testID={`pendingSend.sourceId.${item.clientId}`}>
              {item.source.idText}
            </Text>
          ) : null}
        </View>
      ) : null}
      {!letterActive && deviceLabel && deviceIdText ? (
        <View style={styles.sourceStack}>
          <Pressable
            accessibilityHint={deviceIdText}
            accessibilityLabel={deviceLabel}
            accessibilityRole="text"
            hitSlop={8}
            onLongPress={() => setDeviceIdVisible((visible) => !visible)}
            style={styles.sourceRow}
            testID={`pendingSend.sourceDevice.${item.clientId}`}
          >
            <DeviceIcon color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />
            <Text numberOfLines={1} style={styles.sourceText}>{deviceLabel}</Text>
          </Pressable>
          {deviceIdVisible ? (
            <Text selectable style={styles.sourceText} testID={`pendingSend.sourceDeviceId.${item.clientId}`}>
              {deviceIdText}
            </Text>
          ) : null}
        </View>
      ) : null}
      <View style={[styles.bubbleRow, letterActive && styles.bubbleRowLetter]}>
        {!letterActive && !queued && !accepted ? <Pressable
          accessibilityHint={item.hint ?? undefined}
          accessibilityLabel={item.source
            ? t('message.queue.withSource', { source: item.source.label, message: statusLabel })
            : statusLabel}
          accessibilityRole="button"
          accessibilityState={{ expanded: selected, disabled: !interactive }}
          disabled={!interactive}
          hitSlop={spacing.sm}
          onPress={() => actions.onSelect(selected ? null : item.clientId)}
          style={({ pressed }) => [styles.badge, badgePosition, pressed && styles.pressed]}
          testID={`pendingSend.badge.${item.phase}`}
        >
          {failed ? (
            <AlertCircle color={colors.statusError} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          ) : editing ? (
            <Pencil color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          ) : !statusShown ? null : (
            <CompanionFadeIn distance={0} duration={motionDuration.fast} play={statusShown === 'revealed'}>
              {spinning ? (
                <ActivityIndicator color={colors.textTertiary} size="small" />
              ) : waiting ? (
                <Clock color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              ) : (
                <ListEnd color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              )}
            </CompanionFadeIn>
          )}
        </Pressable> : null}
        <Animated.View
          style={[styles.content, { opacity: contentOpacity }]}
          testID={`pendingSend.bubble.${item.clientId}`}
        >
          {hasAttachments ? (
            <View key={`attachments:${item.clientId}`} onLayout={measureBadgeAnchor}
              style={[styles.attachmentStrip, letterActive && styles.attachmentStripLetter, { gap: layout.attachmentGap }]}
              testID={`pendingSend.attachments.${item.clientId}`}>
              <AttachmentThumbStrip
                align={letterActive ? 'left' : 'right'}
                onOpenImage={onOpenImage}
                onRetry={failed && !item.unsentGeneration ? () => actions.onRetryOutbox(item.clientId) : undefined}
                renderImage={renderImage}
                resolveRemoteMedia={resolveRemoteMedia}
                thumbs={item.thumbs}
              />
              {item.fileNames?.length ? (
                <View style={[styles.thumbStrip, letterActive && styles.thumbStripLetter, { gap: layout.attachmentGap, maxWidth: layout.fileChipMaxWidth }]}>
                  {item.fileNames.map(renderFile)}
                </View>
              ) : null}
            </View>
          ) : null}
          {letterActive ? (
            <View style={styles.letterWrap}>
              {item.replyQuote && renderReplyQuote ? renderReplyQuote(item.replyQuote) : null}
              <CompanionTaskLetterPill
                senderSessionId={taskLetter?.senderSessionId}
                senderTitle={taskLetter?.senderTitle ?? null}
                hostDeviceId={hostDeviceId}
                preview={letterExpanded ? '' : letterPreview}
                expanded={letterExpanded}
                onToggle={() => setLetterClientId(letterExpanded ? null : item.clientId)}
              />
              {letterExpanded && hasBody ? (
                <View style={styles.letterBody} testID={`pendingSend.letterBody.${item.clientId}`}>
                  {renderText(displayBody, 0, shouldCollapse)}
                </View>
              ) : null}
            </View>
          ) : null}
          {!letterActive && (activeEdit || hasBody || (item.replyQuote && renderReplyQuote)) ? (
            <MessageBodyTapBoundary value={cancelBubbleTouch}>
            <View
              key={`body:${item.clientId}`}
              onLayout={hasAttachments ? undefined : measureBadgeAnchor}
              onTouchEnd={interactive ? handleBubbleTouchEnd : undefined}
              onTouchMove={interactive ? handleBubbleTouchMove : undefined}
              onTouchStart={interactive ? handleBubbleTouchStart : undefined}
              onTouchCancel={cancelBubbleTouch}
              style={[
                styles.bubble,
                density === 'compact' && styles.bubbleCompact,
                density === 'rich' && styles.bubbleRich,
                isWallpaperActive(wallpaper, paperAppearance) && { backgroundColor: wallpaperRaisedFill(colors.surfaceElevated, mode, paperAppearance) },
                userBubbleColors && { backgroundColor: userBubbleColors.background, borderColor: userBubbleColors.border },
              ]}
              testID={`pendingSend.body.${item.clientId}`}
            >
              {item.replyQuote && renderReplyQuote ? renderReplyQuote(item.replyQuote) : null}
              {activeEdit ? (
                <TextInput testID={`pendingSend.maintenanceText.${item.clientId}`} multiline autoFocus editable={!savingDraft} style={styles.bubbleText} value={activeEdit.text}
                  accessibilityLabel={t('message.queue.edit')}
                  onChangeText={text => setDraftEdit({ ...activeEdit, text })} />
              ) : rendersSentInlineBody ? (
                <SentInlineAtomBody
                  interactiveAtoms={false}
                  maxVisibleLines={collapsedLines}
                  numberOfLines={collapsedLines}
                  renderText={collapsedLines ? undefined : (text, index) => (
                    <View key={`text:${index}`} style={styles.textChunk}>{renderText(text, index, shouldCollapse)}</View>
                  )}
                  testID="pendingSend.sentInlineAtoms"
                  textStyle={styles.bubbleText}
                  tokens={item.sentInlineTokens}
                />
              ) : item.text && !collapsedLines ? renderText(item.text, 0, shouldCollapse) : item.text ? (
                <Text numberOfLines={collapsedLines} style={styles.bubbleText}>
                  {item.text}
                </Text>
              ) : null}
            {measureBody ? (
              <View accessibilityElementsHidden accessible={false} importantForAccessibility="no-hide-descendants"
                pointerEvents="none" style={styles.collapseMeasureWrap}>
                <Text numberOfLines={LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD + 1}
                  onTextLayout={(event) => setMeasuredBody({ body: displayBody, lines: event.nativeEvent.lines.length })}
                  style={styles.bubbleText}>{displayBody}</Text>
              </View>
            ) : null}
            {shouldCollapse ? (
              <Text accessibilityRole="button" suppressHighlighting
                accessibilityLabel={expanded ? t('message.renderer.collapseMessage') : t('message.renderer.expandMessage')}
                onPress={(event) => {
                  event.stopPropagation();
                  cancelBubbleTouch();
                  setExpandedBody(expanded ? null : displayBody);
                }}
                style={styles.collapseToggleText}>
                {expanded ? t('message.renderer.collapse') : t('message.renderer.expand')}
              </Text>
            ) : null}
            </View>
            </MessageBodyTapBoundary>
          ) : null}
          {waiting && item.uploadKey && item.attachmentCount === 1 && item.uploadedCount === 0 ? (
            <OutboxUploadStatus uploadKey={item.uploadKey} renderActive={label => (
              <Text style={styles.attachmentLineText}>{label}</Text>
            )} />
          ) : null}
          {(item.fileCount > 0 && !item.fileNames?.length) || (uploadsPending && (item.thumbs.length === 0 || item.attachmentCount === 1)) ? (
            <View style={styles.attachmentLine}>
              <Paperclip color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              <Text style={styles.attachmentLineText}>
                {uploadsPending && item.attachmentCount === 1
                  ? <OutboxUploadStatus uploadKey={item.uploadKey} />
                  : uploadsPending ? t('message.queue.uploadingAttachments', {
                      uploaded: item.uploadedCount,
                      total: item.attachmentCount,
                    })
                  : t('message.queue.attachmentCount', { n: item.fileCount })}
              </Text>
            </View>
          ) : null}
          {editing ? (
            <Text style={styles.editingHint} testID={`pendingSend.editingHint.${item.clientId}`}>
              {t('message.queue.editingInComposer')}
            </Text>
          ) : null}
        </Animated.View>
      </View>
      <View style={[styles.statusRow, letterActive && styles.statusRowLetter, failed && !item.historyConfirmation && styles.failureRow]} testID={`pendingSend.statusRow.${item.clientId}`}>
        {item.historyConfirmation ? (
          <OutboxHistoryConfirmationRow clientId={item.clientId}
            requested={item.historyConfirmation === 'requested'} onConfirm={actions.onRetryOutbox}
            onRemove={actions.onRemoveOutbox} />
        ) : letterSending && statusShown && !pendingText ? (
          <CompanionFadeIn distance={0} duration={motionDuration.fast} play={statusShown === 'revealed'}>
            <View style={styles.statusActions} testID={`pendingSend.letterSending.${item.clientId}`}>
              <ActivityIndicator color={colors.textTertiary} size="small" />
              <Text numberOfLines={1} style={styles.queueStatusText}>{t('message.queue.letterSending')}</Text>
            </View>
          </CompanionFadeIn>
        ) : failed && !item.hideFailureNotice ? (
          <>
            <Text style={styles.statusError}>
              {failedImages > 0 ? t('message.queue.imagesNotUploaded', { count: failedImages }) : t('session.recovery.retained')}
            </Text>
            <View style={styles.statusDivider} />
            {maintenanceDraft && saveMaintenanceDraft && (
              <StatusAction busy={actions.busy || savingDraft} disabled={savingDraft || (!!activeEdit && !activeEdit.text.trim() && !hasAttachments)}
                label={t(activeEdit ? 'devices.common.save' : 'message.queue.edit')}
                onPress={() => {
                  if (!activeEdit) {
                    setDraftEdit({ record: maintenanceDraft, text: maintenanceDraftText(maintenanceDraft) });
                  } else {
                    setSavingDraft(true);
                    void saveMaintenanceDraft(activeEdit.record, activeEdit.text).then(saved => {
                      if (saved) setDraftEdit(current => current === activeEdit ? null : current);
                    }).finally(() => setSavingDraft(false));
                  }
                }} testID={`pendingSend.maintenanceEdit.${item.clientId}`} />
            )}
            {activeEdit && <StatusAction busy={savingDraft} disabled={savingDraft} label={t('devices.common.cancel')}
              onPress={() => setDraftEdit(null)} testID={`pendingSend.maintenanceCancel.${item.clientId}`} />}
            <StatusAction busy={actions.busy} disabled={actions.busy || !!activeEdit || (!!item.unsentGeneration && !actions.onMutateUnsent)}
              label={t('message.queue.retry')} primary
              onPress={() => mutateFailed('retry')} testID={`pendingSend.outboxRetry.${item.clientId}`} />
            {item.canCancel !== false ? (
              <MessageDeleteMenu disabled={actions.busy || !!activeEdit || (!!item.unsentGeneration && !actions.onMutateUnsent)}
                onDelete={() => mutateFailed('delete')} testID={`pendingSend.outboxMenu.${item.clientId}`} />
            ) : null}
          </>
        ) : waiting && statusShown ? (
          <CompanionFadeIn distance={0} duration={motionDuration.fast} play={statusShown === 'revealed'}>
          <View style={styles.statusActions}>
            <Text numberOfLines={1} style={item.waitingFor === 'previous' ? styles.queueStatusText : styles.statusText}>
              {item.waitingFor === 'previous' ? t('message.queue.waitingForPrevious')
                : item.waitingFor === 'computer' && actions.waitingComputerName
                  ? t('message.queue.waitingForNamedComputer', { name: actions.waitingComputerName })
                  : t(item.waitingFor === 'network' ? 'message.queue.waitingForNetwork' : 'message.queue.waitingForComputer')}
            </Text>
            {item.waitingFor === 'computer' && actions.onReconnectComputer ? (
              <StatusAction busy={actions.busy} label={t('message.queue.reconnectComputer')}
                onPress={actions.onReconnectComputer} testID={`pendingSend.reconnect.${item.clientId}`} />
            ) : null}
            {outbox && item.canCancel !== false && (item.waitingFor !== 'previous' || item.attachmentCount > 0 || selected) ? (
              <>
                <View style={styles.statusDivider} />
                <StatusAction busy={actions.busy} label={t('message.queue.cancel')}
                  onPress={() => actions.onRemoveOutbox(item.clientId)} testID={`pendingSend.outboxRemove.${item.clientId}`} />
              </>
            ) : null}
          </View>
          </CompanionFadeIn>
        ) : item.actions && item.phase === 'queued' && statusShown ? (
          <CompanionFadeIn distance={0} duration={motionDuration.fast} play={statusShown === 'revealed'}>
            <QueuedSendMenu item={item} actions={actions} accessibilityLabel={item.source
              ? t('message.queue.withSource', { source: item.source.label, message: statusLabel })
              : statusLabel} />
          </CompanionFadeIn>
        ) : item.phase === 'saving' ? (
          <Text style={styles.statusText}>{t('message.queue.savingLocally')}</Text>
        ) : pendingText && statusShown ? (
          <CompanionFadeIn distance={0} duration={motionDuration.fast} play={statusShown === 'revealed'}>
          <View style={styles.statusActions}>
            <Text accessibilityRole="button" style={styles.statusText} onPress={() => actions.onSelect(selected ? null : item.clientId)}>
              {t('message.queue.pendingDelivery')}
            </Text>
            {selected && item.canCancel !== false ? (
              <StatusAction busy={actions.busy} label={t('message.queue.cancel')}
                onPress={() => actions.onRemoveOutbox(item.clientId)} testID={`pendingSend.outboxRemove.${item.clientId}`} />
            ) : null}
          </View>
          </CompanionFadeIn>
        ) : !failed && (uploadsPending || selected) && outbox && item.canCancel !== false ? (
          <View style={styles.statusActions} testID={`pendingSend.outboxActions.${item.clientId}`}>
            <StatusAction busy={actions.busy} label={t('message.queue.cancel')}
              onPress={() => actions.onRemoveOutbox(item.clientId)} testID={`pendingSend.outboxRemove.${item.clientId}`} />
          </View>
        ) : null}
      </View>
      {!item.historyConfirmation && !item.hideFailureNotice && errorText && (failedImages === 0 || selected) ? (
        <Text style={styles.errorReason} testID={`pendingSend.error.${item.clientId}`}>{errorText}</Text>
      ) : null}
      {selected && pendingText && statusShown ? (
        <Text style={styles.rowHint}>{t('message.queue.pendingDeliveryHint')}</Text>
      ) : null}
      {selected && item.hint ? (
        <Text style={styles.rowHint} testID={`pendingSend.hint.${item.clientId}`}>{item.hint}</Text>
      ) : null}
    </View>
  );
}

function QueuedSendMenu({ item, actions, accessibilityLabel }: {
  item: MobilePendingSendItem;
  actions: PendingSendBubbleActions;
  accessibilityLabel: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const choices: NativePullDownAction[] = [
    { id: 'steer', title: t('message.queue.steer'), image: 'arrow.up', icon: ArrowUp },
    { id: 'edit', title: t('message.queue.edit'), image: 'pencil', icon: Pencil },
    { id: 'moveUp', title: t('message.queue.moveUp'), image: 'arrow.up', icon: ArrowUp },
    { id: 'moveDown', title: t('message.queue.moveDown'), image: 'arrow.down', icon: ArrowDown },
    { id: 'hold', title: t('message.queue.hold'), image: 'pause', icon: Pause },
    { id: 'release', title: t('message.queue.releaseHold'), image: 'play', icon: Play },
    { id: 'remove', title: t('message.queue.cancelSend'), image: 'trash', icon: Trash2, destructive: true },
  ].filter((choice) => {
    if (choice.id === 'hold' || choice.id === 'release') {
      return !actions.busy && !!actions.onSetHold && item.holdAction?.kind === choice.id && !item.holdAction.disabled;
    }
    const availability = item.actions?.[choice.id as keyof NonNullable<MobilePendingSendItem['actions']>];
    return !actions.busy && availability && !availability.disabled;
  });
  const statusKey = item.held ? 'message.queue.held'
    : item.waitingForRemoteAccount ? 'message.queue.waitingForComputer'
      : item.workdirMissing ? 'message.queue.workdirMissingStatus' : 'message.queue.queued';
  const StatusIcon = item.held ? Pause : item.workdirMissing ? CircleAlert : ListEnd;
  const disabled = choices.length === 0;
  const trigger = (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={item.hint ?? undefined}
      accessibilityRole="button"
      accessibilityState={{ disabled, busy: actions.busy || undefined }}
      disabled={disabled}
      style={({ pressed }) => [styles.queueMenuTrigger, pressed && styles.pressed]}
      testID={`pendingSend.queueStatus.${item.clientId}`}
    >
      <StatusIcon color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      <Text style={styles.queueStatusText}>{t(statusKey)}</Text>
      {!disabled && <ChevronDown color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />}
    </Pressable>
  );
  if (disabled) return trigger;
  const Menu = usesNativePullDownMenu() ? NativePullDownMenu : AnchoredPullDownMenu;
  return (
    <Menu actions={choices} testID={`pendingSend.queueMenu.${item.clientId}`}
      onAction={(id) => {
        if (item.phase !== 'queued' || !choices.some((choice) => choice.id === id && !choice.disabled)) return;
        if (id === 'steer') actions.onSteer(item.clientId);
        else if (id === 'edit') actions.onBeginEdit(item.clientId);
        else if (id === 'remove') actions.onRemove(item.clientId);
        else if (id === 'moveUp') actions.onMove(item.clientId, 'up');
        else if (id === 'moveDown') actions.onMove(item.clientId, 'down');
        else if (id === 'hold') actions.onSetHold?.(item.clientId, true);
        else if (id === 'release') actions.onSetHold?.(item.clientId, false);
      }}>
      {trigger}
    </Menu>
  );
}

export function OutboxHistoryConfirmationRow({ clientId, requested, onConfirm, onRemove }: {
  clientId: string;
  requested: boolean;
  onConfirm(clientId: string): void;
  onRemove(clientId: string): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.confirmationActions} testID={`pendingSend.outboxConfirmation.${clientId}`}>
      <Text style={styles.statusError}>{t('message.queue.deliveryUnconfirmed')}</Text>
      <View style={styles.statusDivider} />
      <StatusAction busy={requested} disabled={requested} label={t('message.queue.retry')} primary
        onPress={() => onConfirm(clientId)} testID={`pendingSend.outboxRecheck.${clientId}`} />
      <StatusAction disabled={requested} label={t('message.queue.delete')}
        onPress={() => onRemove(clientId)} testID={`pendingSend.outboxRemove.${clientId}`} />
    </View>
  );
}

function StatusAction({
  busy,
  disabled,
  disabledReason,
  label,
  onPress,
  primary,
  testID,
}: {
  busy?: boolean;
  disabled?: boolean;
  disabledReason?: string | null;
  label: string;
  onPress(): void;
  primary?: boolean;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      accessibilityHint={disabledReason ?? undefined}
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ busy: busy || undefined, disabled }}
      disabled={disabled}
      onPress={disabled ? undefined : onPress}
      style={({ pressed }) => [styles.statusAction, primary && styles.primaryAction, pressed && styles.pressed]}
      testID={testID}
    >
      <Text style={[styles.statusActionText, primary && styles.statusActionTextPrimary, disabled && styles.statusActionTextDisabled]}>
        {label}
      </Text>
    </Pressable>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  rowWrap: { alignItems: 'flex-end', gap: spacing.sm, width: '100%' },
  rowWrapLetter: { alignItems: 'flex-start' },
  bubbleRowLetter: { justifyContent: 'flex-start' },
  statusRowLetter: { justifyContent: 'flex-start' },
  letterWrap: { alignSelf: 'stretch', gap: spacing.xs, maxWidth: '100%' },
  letterBody: {
    alignSelf: 'stretch',
    borderLeftColor: colors.border,
    borderLeftWidth: 2,
    marginTop: spacing.xs,
    paddingLeft: spacing.md,
  },
  sourceStack: { alignItems: 'flex-end', gap: 2, maxWidth: '86%' },
  sourceRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs },
  sourceText: { color: colors.textTertiary, flexShrink: 1, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  bubbleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'flex-end',
    width: '100%',
  },
  badge: { alignItems: 'center', justifyContent: 'center', width: 28, minHeight: 44, position: 'absolute', top: 0, zIndex: 1 },
  textChunk: { flexBasis: '100%', flexShrink: 1, maxWidth: '100%' },
  content: { alignItems: 'flex-end', gap: 2, width: '100%' },
  bubbleCompact: { gap: 6, paddingVertical: spacing.sm },
  bubbleRich: { gap: spacing.sm },
  bubble: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    maxWidth: '86%',
    minWidth: 0,
    overflow: 'hidden',
    padding: spacing.md,
  },
  collapseMeasureWrap: { left: spacing.md, right: spacing.md, top: 0, opacity: 0, position: 'absolute' },
  collapseToggleText: { alignSelf: 'flex-start', color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, paddingVertical: spacing.xs },
  bubbleText: {
    color: colors.textPrimary,
    fontSize: typeScale.bodyLarge,
    lineHeight: lineHeight.bodyLarge,
  },
  attachmentLine: { alignItems: 'center', flexDirection: 'row', gap: 4 },
  attachmentLineText: { flexShrink: 1, fontVariant: ['tabular-nums'], color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  attachmentStrip: { alignItems: 'flex-end', marginBottom: spacing.xs, maxWidth: '100%' },
  attachmentStripLetter: { alignItems: 'flex-start' },
  thumbStrip: { alignItems: 'flex-end', maxWidth: '100%' },
  thumbStripLetter: { alignItems: 'flex-start' },
  thumbCell: { borderRadius: radius.container, overflow: 'hidden' },
  thumbUploadingOverlay: {
    alignItems: 'center',
    backgroundColor: colors.overlay,
    bottom: 0,
    justifyContent: 'center',
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  thumbRetry: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 32,
    justifyContent: 'center',
    width: 32,
  },
  editingHint: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  errorReason: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'right' },
  rowHint: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    textAlign: 'right',
  },
  failureRow: { height: 'auto', minHeight: 46, flexWrap: 'wrap' },
  statusRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs, height: 46, justifyContent: 'flex-end', marginTop: -spacing.sm, maxWidth: '100%' },
  statusActions: { maxWidth: '100%', alignItems: 'center', alignSelf: 'stretch', flexDirection: 'row', gap: spacing.xs },
  confirmationActions: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs, maxWidth: '100%' },
  queueMenuTrigger: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs, minHeight: 44, minWidth: 44 },
  queueStatusText: { color: colors.textTertiary, flexShrink: 1, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  statusText: { color: colors.textSecondary, flexShrink: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  statusError: { color: colors.errorText, flexShrink: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  statusDivider: { backgroundColor: colors.border, height: spacing.md, width: StyleSheet.hairlineWidth },
  statusAction: { alignItems: 'center', justifyContent: 'center', minHeight: 44, minWidth: 44 },
  statusActionText: { color: colors.textSecondary, fontSize: typeScale.footnote, fontWeight: fontWeight.medium, lineHeight: lineHeight.caption },
  primaryAction: { paddingHorizontal: spacing.md },
  statusActionTextPrimary: { color: colors.textPrimary, fontWeight: fontWeight.semibold },
  statusActionTextDisabled: { color: colors.textTertiary, fontWeight: fontWeight.regular },
  pressed: { opacity: 0.72 },
});

const usePendingReadingStyles = createReadingStyles(makeStyles, ['bubbleText']);
