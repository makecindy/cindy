import '@/styles/chatContentDirection.css';
import { BotChatQuoteInBubble } from '@/features/bots/BotChatQuoteViews';
import { useBotChatQuote } from '@/features/bots/botChatQuoteContext';
import { botReplyQuoteFor } from '@/features/bots/botDmQuote';
import type { ChatReplyQuote } from '../../../shared/chatReplyQuote';
import { BotDmThreadPreview } from '@/features/bots/BotDmThreadPreview';
import { useBotDmThreadForMessage } from '@/features/bots/botDmThreadsContext';
import { letterBlockId } from '@/features/bots/silentTurnPresentation';
import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';
import { Badge } from '@/components/ui/badge';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import type { ImMessageSource } from '../../../shared/imMessageSource';
import { isSharedTaskPeer } from '@cindy/device-link';
import { messageDispatchRouteLabel, messageDispatchRouteMismatch, type MessageDispatchRoute } from '@cindy/maker-shared/message-source';
import { ErrorNotice } from '@/components/ui/error-notice';
import { hasEmbeddedImPrompt } from './userMessageDisplayText';

import { isDesktopOwnUserBubble } from '@/appearance/userBubblePreference';
import { ChatBubble, CHAT_BUBBLE_COLUMN_CLASS } from './ChatBubble';
import { MarkdownRenderer } from './MarkdownRenderer';
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileText,
  Folder as FolderIcon,
  Sparkles,
  Target,
} from 'lucide-react';
import { readAgentInputReferences } from '@cindy/maker-shared/agent-input-projection';
import { isRemoteExecBackgroundWakeupClientId } from '@cindy/maker-shared/synthetic-trigger';
import {
  projectSlashCommandsInText,
  slashCommandDisplayLabel,
} from '@cindy/maker-shared/composer-palette';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { cn } from '@/lib/utils';
import {
  resolveLocalPath,
  resolveLocalPathSmart,
  resolveLocalPathSmartCached,
  toLocalFileUrl,
} from '@/lib/localPathResolver';
import { isBrowserOpenablePath } from '../../../shared/browserOpenableExts';
import { toast } from '@/lib/toast';
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
import { clearComposerVoiceDictation, saveDraft as saveComposerDraft } from '@/lib/composerDraftStore';
import { emitPatch as emitSessionPatch } from '@/lib/sessionsBus';
import { makerChatStore } from '@/lib/makerChatStore';
import { readUserMessageEditDraft } from '@/lib/userMessageEditDrafts';
import type {
  Session,
  AgentKind as RendererAgentKind,
  MessageAutomationOrigin,
} from '@/lib/ccAgent.types';
import type {
  MessageSourceDevice,
  MessageSourcePlugin,
} from '@cindy/maker-shared/message-source';
import { isRealAutomationOrigin, orcaMessageSender } from '@/lib/messageAutomationOrigin';
import { SHARE_EXCLUDE_ATTR, SHARE_SOURCE_ATTR, SHARE_STRIP_CLASS_ATTR } from '@/lib/shareConversationImage';
import type { PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import type { AgentInputReference } from '../../../shared/agentInputQueue';
import {
  buildRewindDraftAttachments,
  startRewindSourceProbe,
  type RewindSourceProbe,
} from '@/lib/rewindDraftAttachments';
import {
  useAgentCapabilities,
  type AgentKind as MakerAgentKind,
} from '@/hooks/useAgentCapabilities';
import { useChatSessionFile } from './ChatSessionFileContext';
import { isRemoteFileOrigin, originDeviceId, toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { rewriteToRemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import { isPluginEngineKind } from '../../../shared/pluginEngines';
import { ImageLightbox } from './ImageLightbox';
import {
  joinChatQuoteTextSegments,
  locateChatQuoteTextSegmentStarts,
  parseChatQuoteSegments,
  stripChatQuoteMarkerLines,
  type ChatQuoteSegment,
} from '@/lib/chatQuotes';
import { quoteSegmentsToComposerDocument } from '@/lib/composerQuoteDocument';
import { structuredQueueDocument } from '@/lib/queueComposerEdit';
import { hasFenceMarkerNearRanges } from '@/lib/composerListDocument';
import { ChatImageView } from './ChatImageView';
import { UserImageStrip } from './UserImageStrip';
import { userImageTileHeight } from '@cindy/maker-shared/user-image-strip';
import { repeatIndexes, structuredImageOccurrence } from './ImageGalleryContext';
import { TextLightbox } from './lazyPreviewLightboxes';
import { ToolPayloadLightbox } from './ToolPayloadLightbox';
import { MessageActionBar } from './MessageActionBar';
import { renderPluginUiBody, type PluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { shareSelectionStore } from './shareSelectionStore';
import { ErrorMessageCard } from './ErrorMessageCard';
import { useForkAtMessage, textToTiptapDoc } from './useForkAtMessage';
import { useDeleteMessage } from './useDeleteMessage';
import {
  isInteractiveSessionNavigationMode,
  useSessionNavigationMode,
} from '@/features/cc-agent/embeddedSessionNavigation';
import { RewindPreviewDialog } from './RewindPreviewDialog';
import { UserMessageEditBox } from './UserMessageEditBox';
import HookTaskCard, { usePluginRelayPlatform } from './HookTaskCard';
import { useFileChipContextMenu } from './useFileChipContextMenu';
import { UserAttachmentChip } from './UserAttachmentChip';
import { UserMessageImageLink } from './UserMessageImageLink';
import {
  AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
  LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
  mayExceedVisualLineThreshold,
  useUserMessageAutoCollapse,
} from './userMessageCollapse';
import { findLinkifyMatches } from './userMessageLinkify';
import { SessionLinkChip } from './SessionLinkChip';
import { ProjectLinkChip } from './ProjectLinkChip';
import { buildSessionMessageDeepLink } from '@/lib/deepLink';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { insertSessionLinkIntoComposer } from '@/lib/composerActionsBus';
import { MENTION_TOKEN_SPLIT, parseMentionToken } from '@/lib/mentionRefFormat';
import { ghostCommandTokenLength, parseGhostCommandToken, splitGhostDirective } from '@/cindy-brain/ghostCommand';
import { splitHostCapabilityDirective } from '@/cindy-brain/hostCapabilityInvocation';
import {
  GhostFulfillmentContext,
  GhostSummonCard,
  type GhostSummonDisplay,
} from './GhostSummonCard';
import { MessageSourceLabels } from './MessageSourceLabels';
import { AutomationRequestOpen, AutomationRequestPill } from './AutomationOriginBadge';
import { BotTaskLetterOpen, BotTaskLetterPill } from './BotStartedTasks';
import { OrcaMessageHeading } from './OrcaMessageHeading';
import { UserAgentMessage } from './UserAgentMessage';
import { UserMessageUrlLink } from './UserMessageUrlLink';
import { InlineReferenceChip } from './InlineReferenceChip';
import { QuoteChip } from './QuoteChip';
import type { AnnotationMark } from '@cindy/maker-shared/image-annotation-marks';
import { SentAgentReferenceChip, sentAgentReferenceDisplayLabel } from './SentAgentReferenceChip';
import {
  parseOrcaCommunicationContent,
  resolveHookGroupContext,
  resolveUserDisplayText,
} from './userMessageDisplayText';

type UserImageItem =
  | {
      url: string;
      mimeType: string;
      originalName: string;
      annotationSourceUrl?: string;
      annotationStrokes?: AnnotationMark[];
    }
  | { base64: string; mimeType: string; originalName?: string };

interface UserMessageProps {
  inputNotice?: 'oversized-input-skipped';
  pluginUi: PluginUiMessageCandidates;
  pendingActions?: ReactNode;
  pendingEditing?: boolean;
  pendingIndicator?: ReactNode;
  pendingAttachmentNames?: readonly string[];
  sharedAuthorName?: string;
  sharedAuthorMemberId?: string;
  sharedAuthorAccountId?: string;
  viewerAccountId?: string | null;
  ownBubble?: boolean;
  isSyntheticTrigger?: boolean;
  isLocalPending?: boolean;
  workingDir: string;
  allowPrivilegedLinks?: boolean;
  content: string;
  quotesEncoded?: boolean;
  agentReferences?: AgentInputReference[];
  pastedTextRanges?: PastedTextRange[];
  slashCommandRanges?: SlashCommandRange[];
  images?: UserImageItem[];
  files?: Array<{ name: string; path: string }>;
  createdAt?: string;
  sessionId?: string;
  agentKind?: RendererAgentKind;
  remoteHostId?: string | null;
  messageClientId?: string;
  clientId?: string;
  sessionRunning?: boolean;
  delivery?: 'turn' | 'steer';
  queuedBatchHeadClientId?: string;
  isFirstUserMessage?: boolean;
  isLastUserMessage?: boolean;
  isPendingPersist?: boolean;
  cloudOnly?: boolean;
  simplifiedBotConversation?: boolean;
  replyQuote?: ChatReplyQuote;
  automationOrigin?: MessageAutomationOrigin;
  hookSource?: ImMessageSource;
  sourceDevice?: MessageSourceDevice;
  dispatchRoute?: MessageDispatchRoute;
  sourcePlugin?: MessageSourcePlugin;
  goalBadge?: { updated: boolean };
  blockedByGhost?: { ghostId: string; ghostName: string; reason: string };
}

export function shouldBlockUserFork(
  sessionRunning?: boolean,
  delivery?: 'turn' | 'steer',
): boolean {
  return sessionRunning === true && delivery === 'steer';
}

function UserFileChip({
  refText,
  fileName,
  workingDir,
  onClick,
}: {
  refText: string;
  fileName: string;
  workingDir: string;
  onClick: (e: React.MouseEvent<HTMLElement>) => void | Promise<void>;
}) {
  const chipRemote = isRemoteFileOrigin(useChatSessionFile().origin);
  const [resolvedPath, setResolvedPath] = useState<string | null>(null);
  const resolutionVersionRef = useRef(0);
  useEffect(() => {
    let cancelled = false;
    const version = ++resolutionVersionRef.current;
    setResolvedPath(null);
    if (chipRemote) return () => {
      cancelled = true;
    };
    void resolveLocalPathSmartCached(refText, workingDir).then((result) => {
      if (
        cancelled ||
        resolutionVersionRef.current !== version ||
        result.status !== 'unique' ||
        result.kind === 'directory'
      ) return;
      setResolvedPath(result.absPath);
    });
    return () => {
      cancelled = true;
    };
  }, [chipRemote, refText, workingDir]);
  const refreshResolvedPath = () => {
    if (chipRemote) return;
    const version = ++resolutionVersionRef.current;
    setResolvedPath(null);
    void resolveLocalPathSmart(refText, workingDir, { refresh: true }).then((result) => {
      if (resolutionVersionRef.current !== version) return;
      if (result.status === 'unique' && result.kind !== 'directory') {
        setResolvedPath(result.absPath);
        return;
      }
      setResolvedPath(null);
    });
  };
  const ctxMenu = useFileChipContextMenu({
    fileName: refText,
    getAbsPath: async () => {
      if (chipRemote) return resolveLocalPath(refText, workingDir);
      const r = await resolveLocalPathSmart(refText, workingDir);
      if (r.status === 'unique') return r.absPath;
      if (r.status === 'multiple') return r.candidates[0] ?? refText;
      return r.fallbackAbsPath;
    },
    location: resolvedPath ? { absPath: resolvedPath } : undefined,
    canOpenInBrowser: isBrowserOpenablePath(refText),
  });
  return (
    <>
      <InlineReferenceChip
        label={fileName}
        icon={<FileTypeIcon name={fileName} />}
        tooltip={refText}
        tooltipMono
        ariaLabel={fileName}
        onClick={(event) => ctxMenu.onActivate(event, () => onClick(event))}
        onAuxClick={(event) => {
          if (event.button === 1) ctxMenu.onActivate(event, () => onClick(event));
        }}
        onContextMenu={(event) => {
          ctxMenu.onContextMenu(event);
          refreshResolvedPath();
        }}
        className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle"
      />
      {ctxMenu.menu}
    </>
  );
}

function renderTextWithLinks(
  text: string,
  keyPrefix: string,
  onImageClick: ((xdtFileUrl: string) => void) | undefined,
  sessionId?: string,
  interactive = true,
): React.ReactNode[] {
  if (!interactive) return [text];

  const result: React.ReactNode[] = [];
  const matches = findLinkifyMatches(text);
  let lastIndex = 0;

  for (const match of matches) {
    if (match.index > lastIndex) {
      result.push(text.slice(lastIndex, match.index));
    }
    if (match.kind === 'url') {
      const url = match.text;
      result.push(
        <UserMessageUrlLink
          key={`${keyPrefix}-url-${match.index}`}
          url={url}
          sessionId={sessionId}
        />,
      );
    } else if (match.kind === 'session') {
      result.push(
        <SessionLinkChip
          key={`${keyPrefix}-session-${match.index}`}
          href={match.href}
          label={match.label}
        />,
      );
    } else if (match.kind === 'project') {
      result.push(
        <ProjectLinkChip
          key={`${keyPrefix}-project-${match.index}`}
          href={match.href}
          label={match.label}
        />,
      );
    } else {
      const p = match.text;
      result.push(
        <UserMessageImageLink
          key={`${keyPrefix}-img-${match.index}`}
          path={p}
          onOpen={onImageClick}
        />,
      );
    }
    lastIndex = match.index + match.length;
  }

  if (lastIndex < text.length) {
    result.push(text.slice(lastIndex));
  }
  return result;
}

function looksLikePath(ref: string): boolean {
  if (ref.includes('/')) return true;
  if (/\.\w{1,10}$/.test(ref)) return true;
  if (ref.startsWith('.')) return true;
  return false;
}

function looksLikeCommand(word: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_-]{0,29}$/.test(word);
}

function renderContentWithoutPastedText(
  content: string,
  workingDir: string,
  onFileChipClick:
    ((abs: string, name: string, chip: HTMLElement) => void | Promise<void>) | undefined,
  onImageClick: ((xdtFileUrl: string) => void) | undefined,
  t: TFunction,
  sessionId?: string,
  remoteJoin = false,
  renderLegacySlashCommands = true,
  interactive = true,
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const lines = content.split('\n');

  for (let li = 0; li < lines.length; li++) {
    if (li > 0) nodes.push('\n');
    let line = lines[li];

    const slashMatch = line.match(/^\/(\S+)/);
    if (renderLegacySlashCommands && slashMatch && looksLikeCommand(slashMatch[1])) {
      const slashLabel = `/${slashMatch[1]}`;
      nodes.push(
        <InlineReferenceChip
          key={`s-${li}`}
          label={slashLabel}
          tooltip={slashLabel}
          className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle text-[var(--msg-user-text)]"
        />,
      );
      line = line.slice(slashMatch[0].length);
    }

    const parts = line.split(MENTION_TOKEN_SPLIT);
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi];
      if (!part) continue;

      if (part.startsWith('@')) {
        const { ref } = parseMentionToken(part);

        const prev = parts[pi - 1];
        if (prev && prev.length > 0 && !/\s$/.test(prev)) {
          nodes.push(
            ...renderTextWithLinks(
              part,
              `${li}-${pi}`,
              onImageClick,
              sessionId,
              interactive,
            ),
          );
          continue;
        }

        if (!looksLikePath(ref)) {
          nodes.push(
            ...renderTextWithLinks(
              part,
              `${li}-${pi}`,
              onImageClick,
              sessionId,
              interactive,
            ),
          );
          continue;
        }

        const key = `${li}-${pi}`;

        if (ref.startsWith('.claude/agents/')) {
          const name = ref.replace('.claude/agents/', '').replace(/\.md$/, '');
          nodes.push(
            <InlineReferenceChip
              key={key}
              label={name}
              icon={<Sparkles aria-hidden />}
              tooltip={name}
              className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle"
            />,
          );
        } else if (ref.endsWith('/')) {
          const dirName = ref.slice(0, -1).split(/[\\/]/).filter(Boolean).pop() || ref;
          nodes.push(
            <InlineReferenceChip
              key={key}
              label={`${dirName}/`}
              icon={<FolderIcon aria-hidden />}
              tooltip={ref}
              tooltipMono
              className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle"
            />,
          );
        } else {
          const fileName = ref.split(/[\\/]/).pop() || ref;
          nodes.push(
            interactive && onFileChipClick ? (
              <UserFileChip
                key={key}
                refText={ref}
                fileName={fileName}
                workingDir={workingDir}
                onClick={async (e) => {
                  const chip = e.currentTarget;
                  if (remoteJoin) {
                    await onFileChipClick(resolveLocalPath(ref, workingDir), fileName, chip);
                    return;
                  }
                  const result = await resolveLocalPathSmart(ref, workingDir);
                  if (result.status === 'multiple') {
                    toast.error(
                      t('chat.markdownRenderer.duplicateFiles', {
                        count: result.candidates.length,
                      }),
                    );
                    return;
                  }
                  const abs = result.status === 'unique' ? result.absPath : result.fallbackAbsPath;
                  await onFileChipClick(abs, fileName, chip);
                }}
              />
            ) : (
              <InlineReferenceChip
                key={key}
                label={fileName}
                icon={<FileTypeIcon name={fileName} />}
                tooltip={ref}
                tooltipMono
                ariaLabel={fileName}
                className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle"
              />
            ),
          );
        }
      } else {
        nodes.push(
          ...renderTextWithLinks(
            part,
            `${li}-${pi}`,
            onImageClick,
            sessionId,
            interactive,
          ),
        );
      }
    }
  }
  return nodes;
}

export type SentInlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'slash'; text: string }
  | { kind: 'pasted'; text: string; display: string }
  | { kind: 'agent-reference'; text: string; reference: AgentInputReference };

type SentInlineRange =
  | { tokenKind: 'pasted'; start: number; end: number; display: string }
  | { tokenKind: 'slash'; start: number; end: number }
  | {
      tokenKind: 'agent-reference';
      start: number;
      end: number;
      reference: AgentInputReference;
    };

export function buildSentInlineTokens(
  content: string,
  pastedTextRanges: readonly PastedTextRange[] = [],
  slashCommandRanges: readonly SlashCommandRange[] = [],
  agentReferences: readonly AgentInputReference[] = [],
): SentInlineToken[] {
  const ranges: SentInlineRange[] = [
    ...pastedTextRanges.map(({ start, end, display }): SentInlineRange => ({
      tokenKind: 'pasted',
      start,
      end,
      display,
    })),
    ...slashCommandRanges.map(({ start, end }): SentInlineRange => ({
      tokenKind: 'slash',
      start,
      end,
    })),
    ...agentReferences.map((reference): SentInlineRange => ({
      tokenKind: 'agent-reference',
      start: reference.start,
      end: reference.end,
      reference,
    })),
  ].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.tokenKind === 'agent-reference' && b.tokenKind !== 'agent-reference') return -1;
    if (b.tokenKind === 'agent-reference' && a.tokenKind !== 'agent-reference') return 1;
    return a.end - b.end;
  });
  const tokens: SentInlineToken[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (
      range.start < cursor ||
      range.start < 0 ||
      range.end > content.length ||
      range.end <= range.start
    ) {
      continue;
    }
    if (range.start > cursor)
      tokens.push({ kind: 'text', text: content.slice(cursor, range.start) });
    const text = content.slice(range.start, range.end);
    if (range.tokenKind === 'pasted') {
      tokens.push({ kind: 'pasted', text, display: range.display });
    } else if (range.tokenKind === 'slash') {
      tokens.push({ kind: 'slash', text });
    } else {
      tokens.push({ kind: 'agent-reference', text, reference: range.reference });
    }
    cursor = range.end;
  }
  if (cursor < content.length) tokens.push({ kind: 'text', text: content.slice(cursor) });
  return tokens;
}

export function projectSentPastedPlainText(
  content: string,
  pastedTextRanges: readonly PastedTextRange[] = [],
): string {
  if (pastedTextRanges.length === 0) return content;
  return buildSentInlineTokens(content, pastedTextRanges)
    .map((token) => (token.kind === 'pasted' ? token.display : token.text))
    .join('');
}

export function projectSentInlinePlainText(
  content: string,
  pastedTextRanges: readonly PastedTextRange[] = [],
  agentReferences: readonly AgentInputReference[] = [],
): string {
  if (pastedTextRanges.length === 0 && agentReferences.length === 0) return content;
  return buildSentInlineTokens(content, pastedTextRanges, [], agentReferences)
    .map((token) =>
      token.kind === 'pasted'
        ? token.display
        : token.kind === 'agent-reference'
          ? sentAgentReferenceDisplayLabel(token.reference)
          : token.text,
    )
    .join('');
}

export { locateChatQuoteTextSegmentStarts };

export function projectSentRanges<T extends { start: number; end: number }>(
  ranges: readonly T[],
  sourceStart: number | null,
  textLength: number,
): T[] {
  if (sourceStart === null) return [];
  const sourceEnd = sourceStart + textLength;
  return ranges
    .filter((range) => range.start >= sourceStart && range.end <= sourceEnd)
    .map((range) => ({
      ...range,
      start: range.start - sourceStart,
      end: range.end - sourceStart,
    }));
}

export function renderContent(
  content: string,
  workingDir: string,
  onFileChipClick:
    ((abs: string, name: string, chip: HTMLElement) => void | Promise<void>) | undefined,
  onImageClick: ((xdtFileUrl: string) => void) | undefined,
  t: TFunction,
  sessionId?: string,
  remoteJoin = false,
  pastedTextRanges: readonly PastedTextRange[] = [],
  slashCommandRanges?: readonly SlashCommandRange[],
  onPastedTextChipClick?: (text: string, chip: HTMLElement) => void,
  agentReferences: readonly AgentInputReference[] = [],
  interactive = true,
): React.ReactNode[] {
  const tokens = buildSentInlineTokens(
    content,
    pastedTextRanges,
    slashCommandRanges ?? [],
    agentReferences,
  );
  const useLegacySlashHeuristic = slashCommandRanges === undefined;
  return tokens.map((token, index) => {
    if (token.kind === 'slash') {
      const slashLabel = slashCommandDisplayLabel(token.text);
      return (
        <InlineReferenceChip
          key={`slash-chip-${index}`}
          label={slashLabel}
          tooltip={slashLabel}
          className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle text-[var(--msg-user-text)]"
        />
      );
    }
    if (token.kind === 'pasted') {
      return (
        <InlineReferenceChip
          key={`pasted-chip-${index}`}
          label={token.display}
          icon={<FileText aria-hidden />}
          tooltip={token.text}
          tooltipMono
          tooltipContentClassName="max-h-64 w-80 max-w-[70vw] overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]"
          ariaLabel={token.display}
          className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle"
          {...(interactive && onPastedTextChipClick
            ? {
                onClick: (event) => onPastedTextChipClick(token.text, event.currentTarget),
              }
            : {})}
        />
      );
    }
    if (token.kind === 'agent-reference') {
      return (
        <SentAgentReferenceChip
          key={`agent-reference-chip-${index}`}
          interactive={interactive}
          reference={token.reference}
        />
      );
    }
    return (
      <span key={`text-${index}`}>
        {renderContentWithoutPastedText(
          token.text,
          workingDir,
          onFileChipClick,
          onImageClick,
          t,
          sessionId,
          remoteJoin,
          useLegacySlashHeuristic,
          interactive,
        )}
      </span>
    );
  });
}

export function UserMessage({
  pluginUi,
  pendingActions,
  pendingEditing,
  pendingIndicator,
  pendingAttachmentNames,
  sharedAuthorName,
  sharedAuthorMemberId,
  sharedAuthorAccountId,
  viewerAccountId,
  ownBubble: ownBubbleProp,
  isSyntheticTrigger,
  isLocalPending,
  workingDir,
  allowPrivilegedLinks = true,
  content,
  quotesEncoded,
  agentReferences,
  pastedTextRanges,
  slashCommandRanges,
  images,
  files,
  createdAt,
  sessionId,
  agentKind,
  remoteHostId,
  messageClientId,
  clientId,
  sessionRunning,
  delivery,
  queuedBatchHeadClientId,
  isFirstUserMessage,
  isLastUserMessage,
  isPendingPersist,
  cloudOnly = false,
  simplifiedBotConversation = false,
  replyQuote,
  automationOrigin,
  hookSource,
  sourceDevice,
  dispatchRoute,
  sourcePlugin,
  goalBadge,
  blockedByGhost,
  inputNotice,
}: UserMessageProps) {
  const { t } = useTranslation();
  const relayPlatform = usePluginRelayPlatform(hookSource?.im, sourcePlugin, sessionId);
  const makerKind: MakerAgentKind =
    agentKind === 'codex' || agentKind === 'pi' ? agentKind : 'claude-code';
  const pluginEngineTask = isPluginEngineKind(agentKind);
  const sessionFileCtx = useChatSessionFile();
  const remoteDeviceId = originDeviceId(sessionFileCtx.origin);
  const sharedGuest = isSharedTaskPeer(remoteDeviceId ?? '');
  const ownBubble = ownBubbleProp ?? isDesktopOwnUserBubble(
    {
      sharedAuthorName,
      sharedAuthorAccountId,
      sourcePlugin,
      automationOrigin,
      hookSource,
      isSyntheticTrigger,
      isLocalPending: Boolean(isLocalPending || isPendingPersist),
    },
    { accountId: viewerAccountId ?? null, remoteDeviceId: remoteDeviceId ?? undefined },
  );
  const remoteMediaOrigin = useMemo(
    () => toRemoteMediaOrigin(sessionFileCtx.origin, sessionFileCtx.workingDir),
    [sessionFileCtx],
  );
  const { capabilities } = useAgentCapabilities(pluginEngineTask ? null : makerKind, remoteDeviceId);
  const isRemote = Boolean(remoteHostId);
  const forkSupported =
    !isRemote && (pluginEngineTask || !agentKind || (capabilities?.fork?.supported ?? true));
  const rewindSupported =
    !isRemote &&
    (!agentKind || pluginEngineTask || (capabilities?.rewind?.supported ?? true));

  const hasImages = images && images.length > 0;
  const hasFiles = files && files.length > 0;
  const hasFileChips = hasFiles || Boolean(pendingAttachmentNames?.length);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [textLightboxFile, setTextLightboxFile] = useState<{
    path: string;
    name: string;
  } | null>(null);
  const [orcaExpanded, setOrcaExpanded] = useState(false);
  const letterClientId = automationOrigin && (messageClientId ?? clientId);
  const { expanded: letterExpanded, setExpanded: setLetterExpanded } = useExpandedBlockMemory(
    letterClientId ? letterBlockId(letterClientId) : undefined,
  );
  const [automationExpanded, setAutomationExpanded] = useState(false);
  const [longMessageExpanded, setLongMessageExpanded] = useState(false);
  const [pastedTextPreview, setPastedTextPreview] = useState<string | null>(null);
  const activeFileChipRef = useRef<HTMLElement | null>(null);
  const handlePastedTextChipClick = useCallback((text: string, chip: HTMLElement) => {
    activeFileChipRef.current = chip;
    setPastedTextPreview(text);
  }, []);

  const orcaCommunication = parseOrcaCommunicationContent(content);
  const orcaSourceDirection = orcaCommunication?.orcaSource;
  const orcaSender = useMemo(
    () => (orcaSourceDirection ? orcaMessageSender(orcaSourceDirection, automationOrigin) : null),
    [orcaSourceDirection, automationOrigin],
  );
  const displayContent = resolveUserDisplayText({ content, hookSource, automationOrigin }, orcaCommunication);
  const forwardedDraftBody = !hookSource && !orcaCommunication
    && automationOrigin?.kind === 'session' && displayContent !== content ? content : undefined;
  const groupContext = useMemo(
    () => resolveHookGroupContext({ content, hookSource }),
    [content, hookSource],
  );
  const validAgentReferences = useMemo(
    () => readAgentInputReferences(agentReferences, content),
    [agentReferences, content],
  );
  const ghostSplit =
    orcaCommunication || hookSource
      ? null
      : (splitGhostDirective(displayContent) ?? splitHostCapabilityDirective(displayContent));
  const ghostDirective = ghostSplit?.directive ?? null;
  const ghostBody = ghostSplit?.body ?? displayContent;
  const quoteSegments = useMemo<ChatQuoteSegment[]>(
    () =>
      orcaCommunication || !quotesEncoded
        ? ghostBody
          ? [{ kind: 'text', text: ghostBody }]
          : []
        : parseChatQuoteSegments(ghostBody),
    [ghostBody, orcaCommunication, quotesEncoded],
  );
  const ghostBodySourceStart = useMemo(() => {
    const start = content.indexOf(ghostBody);
    return start >= 0 ? start : null;
  }, [content, ghostBody]);
  const quoteTextSegmentStarts = useMemo(
    () => locateChatQuoteTextSegmentStarts(ghostBody, quoteSegments),
    [ghostBody, quoteSegments],
  );
  const bubbleBody = useMemo(() => joinChatQuoteTextSegments(quoteSegments), [quoteSegments]);
  const draftBody = forwardedDraftBody ?? bubbleBody;
  const inlineQuoteCount = quoteSegments.reduce(
    (count, segment) => count + (segment.kind === 'quote' ? 1 : 0),
    0,
  );
  const quoteDraftDocument = useMemo(() => {
    if (forwardedDraftBody !== undefined) return textToTiptapDoc(forwardedDraftBody);
    const trimmedEnd = content.trimEnd();
    const rawStart = !ghostSplit && ghostBody && trimmedEnd.endsWith(ghostBody) ? trimmedEnd.length - ghostBody.length : ghostBodySourceStart;
    const draftStart = rawStart !== null && content.startsWith(ghostBody, rawStart) ? rawStart : null;
    const matchSlice = (r: { start: number; end: number }) => draftStart !== null && ghostBody.slice(r.start, r.end) === content.slice(r.start + draftStart, r.end + draftStart);
    const draftRefs = projectSentRanges(validAgentReferences, draftStart, ghostBody.length).filter(matchSlice);
    const draftPasted = projectSentRanges(pastedTextRanges ?? [], draftStart, ghostBody.length).filter(matchSlice);
    if (draftRefs.length > 0 || draftPasted.length > 0) {
      const doc = structuredQueueDocument({ chatMessage: { quotesEncoded, agentReferences: draftRefs, pastedTextRanges: draftPasted } }, ghostBody);
      const hasListMultilinePaste = (node: typeof doc, inList = false): boolean =>
        Boolean(node && (node.type === 'pastedTextChip' ? inList && /[\r\n]|^(?:\s|[-+*•]|\d+[.)、]|>)/.test(String(node.attrs?.text ?? '')) : node.content?.some((child) => hasListMultilinePaste(child, inList || node.type === 'bulletList' || node.type === 'orderedList' ||
          (/^[ \t]+(?:[-+*•]|\d+[.)、])/.test(node.content?.[0]?.text ?? '') &&
            Boolean(node.content?.some((sibling) => sibling.type === 'composerQuote')))))));
      if (!hasListMultilinePaste(doc) && !hasFenceMarkerNearRanges(ghostBody, draftPasted)) return doc;
    }
    return quotesEncoded ? quoteSegmentsToComposerDocument(quoteSegments) : undefined;
  }, [content, forwardedDraftBody, ghostBody, ghostBodySourceStart, ghostSplit, pastedTextRanges, quoteSegments, quotesEncoded, validAgentReferences]);
  const ghostCmd =
    ghostDirective?.kind === 'command' ? parseGhostCommandToken(bubbleBody) : null;
  const ghostCmdToken = ghostCmd ? bubbleBody.slice(0, 1 + ghostCommandTokenLength(ghostCmd)) : null;
  const ghostPromptBody = ghostCmdToken ? bubbleBody.slice(ghostCmdToken.length).trim() : '';
  const ghostFulfillment = useContext(GhostFulfillmentContext);
  const ghostCalls = messageClientId ? ghostFulfillment.get(messageClientId) : undefined;
  const ghostFulfilledIds = ghostCalls?.ghostIds;
  const ghostSemanticDisplay: GhostSummonDisplay | null =
    !ghostDirective &&
    !orcaCommunication &&
    !hookSource &&
    ghostFulfilledIds &&
    ghostFulfilledIds.size > 0
      ? { kind: 'semantic', ghostIds: [...ghostFulfilledIds] }
      : null;
  const ghostCardDisplay: GhostSummonDisplay | null = ghostDirective ?? ghostSemanticDisplay;
  const ghostPillForm = ghostDirective?.kind === 'mention' && !ghostFulfilledIds?.size;
  const ghostChipDisplay = simplifiedBotConversation || ghostPillForm ? null : ghostCardDisplay;
  const ghostPillDisplay = !simplifiedBotConversation && ghostPillForm ? ghostDirective : null;
  const displayBubbleBody = ghostCmdToken ? ghostPromptBody : bubbleBody;
  const displayBubbleSourceStart = useMemo(() => {
    if (!ghostCmdToken) return ghostBodySourceStart;
    if (!ghostPromptBody || ghostBodySourceStart === null) return null;
    const localStart = ghostBody.indexOf(ghostPromptBody);
    return localStart >= 0 ? ghostBodySourceStart + localStart : null;
  }, [ghostCmdToken, ghostPromptBody, ghostBody, ghostBodySourceStart]);
  const isScheduledAutomation = isRealAutomationOrigin(automationOrigin);
  const collapseThreshold = isScheduledAutomation
    ? AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD
    : LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD;
  const bubblePastedRanges = useMemo(
    () =>
      projectSentRanges(pastedTextRanges ?? [], displayBubbleSourceStart, displayBubbleBody.length),
    [displayBubbleBody.length, displayBubbleSourceStart, pastedTextRanges],
  );
  const bubbleAgentReferences = useMemo(
    () =>
      projectSentRanges(validAgentReferences, displayBubbleSourceStart, displayBubbleBody.length),
    [displayBubbleBody.length, displayBubbleSourceStart, validAgentReferences],
  );
  const collapseMeasureBody = useMemo(
    () =>
      bubbleBody === ghostBody
        ? projectSentInlinePlainText(displayBubbleBody, bubblePastedRanges, bubbleAgentReferences)
        : displayBubbleBody,
    [bubbleAgentReferences, bubbleBody, bubblePastedRanges, displayBubbleBody, ghostBody],
  );
  const collapseMeasureEnabled =
    !orcaCommunication &&
    !hookSource &&
    mayExceedVisualLineThreshold(collapseMeasureBody, collapseThreshold);
  const { mirrorRef: collapseMirrorRef, shouldCollapse: shouldCollapseLongMessage } =
    useUserMessageAutoCollapse(collapseMeasureBody, collapseMeasureEnabled, collapseThreshold);
  const longMessageCollapsed = shouldCollapseLongMessage && !longMessageExpanded;

  const projectedSource = projectSlashCommandsInText(ghostBody, slashCommandRanges);
  const copyBody = quotesEncoded ? stripChatQuoteMarkerLines(projectedSource) : projectedSource;
  const visibleSource = quotesEncoded ? stripChatQuoteMarkerLines(ghostBody) : ghostBody;
  const originalImText = hookSource?.contentFormat === 'user-text'
    ? hookSource.userText ?? content
    : undefined;
  const editSubmitText = forwardedDraftBody ?? (
    originalImText !== undefined && originalImText !== displayContent
      ? originalImText
      : quotesEncoded
        ? ghostBody
        : copyBody !== visibleSource ? visibleSource : undefined
  );
  const copyText = hasFiles
    ? `${copyBody}\n\n${t('chat.userMessage.attachmentPrefix')}${files!.map((f) => f.name).join(', ')}`
    : copyBody;
  const messageDeepLink =
    sessionId && messageClientId
      ? buildSessionMessageDeepLink(sessionId, messageClientId, {
          deviceId: getStickySessionDeviceId(sessionId),
        })
      : undefined;
  const botQuote = useBotChatQuote(simplifiedBotConversation ? sessionId : undefined);
  const handleAddToChat = useCallback(() => {
    if (botQuote && messageClientId) {
      const quote = botReplyQuoteFor({ clientId: messageClientId, role: 'user', content, images, files, automationOrigin, hookSource });
      if (quote) botQuote.quote(quote);
      return;
    }
    if (!sessionId || !messageDeepLink) return;
    insertSessionLinkIntoComposer({
      targetSessionId: sessionId,
      href: messageDeepLink,
      ...(cloudOnly ? { messageText: content } : {}),
    });
  }, [botQuote, cloudOnly, content, files, images, automationOrigin, hookSource, messageClientId, messageDeepLink, sessionId]);

  const handleShareAsImage = useMemo(
    () =>
      sessionId && messageClientId
        ? () => shareSelectionStore.enter(sessionId, messageClientId)
        : undefined,
    [messageClientId, sessionId],
  );

  const forkSourceProbeRef = useRef<RewindSourceProbe<UserImageItem> | null>(null);
  const resolveForkDraftAttachments = useCallback(() => {
    const probe = forkSourceProbeRef.current;
    return remoteDeviceId ? [] : buildRewindDraftAttachments({
      images: probe && probe.images === images ? probe.imagesForDraft() : images,
      files,
    });
  }, [remoteDeviceId, images, files]);
  const handleFork = useForkAtMessage({
    sessionId,
    messageClientId,
    forkBlocked: shouldBlockUserFork(sessionRunning, delivery),
    draftText: quotesEncoded ? undefined : draftBody,
    draftDocument: quoteDraftDocument,
    draftAttachments: resolveForkDraftAttachments,
  });
  const handleForkClick = useCallback(async (options?: Parameters<typeof handleFork>[0]) => {
    const probe = !remoteDeviceId && images ? startRewindSourceProbe(images) : null;
    forkSourceProbeRef.current = probe;
    try { await handleFork(options); } finally { if (forkSourceProbeRef.current === probe) forkSourceProbeRef.current = null; }
  }, [handleFork, images, remoteDeviceId]);
  const handleDelete = useDeleteMessage({
    sessionId,
    messageClientId,
    blocked: sessionRunning || Boolean(blockedByGhost),
  });

  const navigationMode = useSessionNavigationMode();
  const canFork =
    !sharedGuest &&
    !isPendingPersist &&
    !cloudOnly &&
    isInteractiveSessionNavigationMode(navigationMode) &&
    Boolean(sessionId && messageClientId) &&
    !isFirstUserMessage &&
    forkSupported &&
    !orcaCommunication &&
    !hasEmbeddedImPrompt(hookSource);

  const [rewindOpen, setRewindOpen] = useState(false);
  const rewindSourceProbeRef = useRef<RewindSourceProbe<UserImageItem> | null>(null);

  const handleRewind = useCallback(() => {
    if (!sessionId || !messageClientId) return;
    rewindSourceProbeRef.current = images ? startRewindSourceProbe(images, undefined, remoteDeviceId) : null;
    setRewindOpen(true);
  }, [sessionId, messageClientId, images, remoteDeviceId]);

  const handleRewindCommitted = useCallback(
    (session: Session) => {
      if (!sessionId) return;
      const draftText = quoteDraftDocument ?? textToTiptapDoc(draftBody);
      const probe = rewindSourceProbeRef.current;
      rewindSourceProbeRef.current = null;
      const draftImages = probe && probe.images === images ? probe.imagesForDraft() : images;
      const draftAttachments = buildRewindDraftAttachments({ images: draftImages, files, remoteDeviceId });
      if (draftText || draftAttachments.length > 0) {
        clearComposerVoiceDictation(sessionId);
        saveComposerDraft(sessionId, {
          text: draftText,
          attachments: draftAttachments,
        });
      }
      emitSessionPatch(sessionId, {
        sdkSessionId: session.sdkSessionId,
        contextTokens: 0,
        contextWindow: 0,
        updatedAt: session.updatedAt,
        userSendAt: session.userSendAt,
      });
      makerChatStore.reloadMessages(sessionId, { rewindFromClientId: queuedBatchHeadClientId ?? messageClientId });
    },
    [sessionId, messageClientId, queuedBatchHeadClientId, draftBody, quoteDraftDocument, images, files, remoteDeviceId],
  );

  const canRewindTarget =
    !cloudOnly &&
    !sharedGuest &&
    Boolean(sessionId && messageClientId) &&
    rewindSupported &&
    !orcaCommunication &&
    !hasEmbeddedImPrompt(hookSource);
  const canRewind = canRewindTarget && !isPendingPersist;

  const [editing, setEditing] = useState(() =>
    !sharedGuest &&
    Boolean(sessionId && messageClientId) &&
    readUserMessageEditDraft(sessionId ?? '', messageClientId ?? '') !== undefined,
  );
  const [focusEditOnMount, setFocusEditOnMount] = useState(false);
  const isBlocked = Boolean(blockedByGhost);
  const batchFollower = !!queuedBatchHeadClientId && queuedBatchHeadClientId !== messageClientId;
  const batchEditDisabledReason = batchFollower && canRewindTarget && isLastUserMessage
    ? t('chat.userMessage.editQueuedBatchFollower') : undefined;
  const canEdit = !batchFollower && !sharedGuest && (isBlocked
    ? Boolean(sessionId && messageClientId)
    : canRewindTarget && Boolean(isLastUserMessage));
  const editSendBlockedReason = batchFollower
    ? t('chat.userMessage.editQueuedBatchFollower')
    : !isBlocked && !isLastUserMessage
      ? t('chat.userMessage.editNotLast')
      : undefined;

  const stopForEdit = useCallback(() => {
    if (!sessionId) return;
    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true, stopTrigger: 'edit-message' });
  }, [sessionId]);

  const handleEdit = useCallback(() => {
    if (
      sessionId &&
      makerChatStore.getSnapshot(sessionId).pendingQueue.some(
        (entry) => !isRemoteExecBackgroundWakeupClientId(entry.clientId),
      )
    ) {
      toast.error(t('chat.userMessage.editQueueNotEmpty'));
      return;
    }
    setFocusEditOnMount(true);
    setEditing(true);
  }, [sessionId, t]);

  const exitEditing = useCallback(() => setEditing(false), []);

  useEffect(() => {
    if (!editing || !sessionId) return;
    const exitWhenSharing = () => {
      if (shareSelectionStore.isActive(sessionId)) exitEditing();
    };
    exitWhenSharing();
    return shareSelectionStore.subscribe(exitWhenSharing);
  }, [editing, exitEditing, sessionId]);

  useEffect(() => {
    if (!editing || !editSendBlockedReason || !sessionId || !messageClientId) return;
    if (readUserMessageEditDraft(sessionId, messageClientId) === undefined) setEditing(false);
  }, [editing, editSendBlockedReason, sessionId, messageClientId]);

  const botLetter =
    simplifiedBotConversation && !editing && !orcaCommunication && !hookSource
    && automationOrigin?.kind === 'session' && !automationOrigin.orca;
  const pluginBodyOptions: Parameters<typeof renderPluginUiBody>[0] = pluginUi.messageBody ? {
    position: 'message.body',
    role: 'user',
    sessionId,
    clientId: messageClientId ?? clientId,
    disabled: isRemoteFileOrigin(sessionFileCtx.origin),
    plugin: sourcePlugin?.pluginId,
    context: () => ({ message: { clientId: messageClientId, role: 'user', content } }),
  } : undefined;
  const collapsedAutomationRequest =
    isScheduledAutomation && !editing && !orcaCommunication && !hookSource && !botLetter;
  const letterPreview = botLetter
    ? (displayContent.split('\n').find((line) => line.trim()) ?? '').trim()
    : '';
  const showAutomationPluginBody = collapsedAutomationRequest && automationExpanded && !!pluginBodyOptions;
  const automationBodyClass = 'chat-content-text w-full select-text whitespace-pre-wrap text-12 leading-[1.55] text-[var(--text-secondary)] [overflow-wrap:anywhere]';
  const attachmentsInBubble =
    simplifiedBotConversation && !editing && !orcaCommunication && !hookSource && !botLetter && !collapsedAutomationRequest && (hasImages || hasFileChips);
  const bubbleActions = simplifiedBotConversation && !editing && !orcaCommunication && !hookSource && !botLetter && !collapsedAutomationRequest
    && Boolean(inlineQuoteCount > 0 || displayBubbleBody.trim() || ghostChipDisplay || attachmentsInBubble);
  const dmThread = useBotDmThreadForMessage(
    simplifiedBotConversation && !sharedGuest && !isBlocked && !isPendingPersist && !automationOrigin && !orcaCommunication && !hookSource ? sessionId : undefined,
    messageClientId,
  );

  const messageActions = pendingActions ?? (
    <MessageActionBar
      pluginUi={pluginUi}
      createdAt={createdAt}
      copyText={copyText}
      copyLinkText={messageDeepLink}
      align={hookSource || botLetter || collapsedAutomationRequest ? 'left' : 'right'}
      messageRole={collapsedAutomationRequest ? 'user' : undefined}
      simplifiedBotConversation={simplifiedBotConversation}
      companionFooter={bubbleActions}
      replyAction={dmThread && bubbleActions ? {
        inline: true,
        onClick: dmThread.open,
        label: dmThread.thread
          ? t('bots.groupChat.server.openTopic', { count: dmThread.thread.replyCount })
          : t('bots.groupChat.server.startTopic'),
      } : undefined}
      onFork={!isBlocked && canFork ? handleForkClick : undefined}
      onAddToChat={!isBlocked && messageDeepLink ? handleAddToChat : undefined}
      onShareAsImage={handleShareAsImage}
      onDelete={!cloudOnly && !sharedGuest && !isBlocked && !isPendingPersist && sessionId && messageClientId ? handleDelete : undefined}
      onEdit={canEdit ? handleEdit : undefined}
      editDisabledReason={batchEditDisabledReason}
      editInMenu={sessionRunning === true && !batchEditDisabledReason}
      onRewind={!isBlocked && canRewind ? handleRewind : undefined}
      rewindInFlight={rewindOpen}
    />
  );

  const agentMessageActions = orcaSender ? (pendingActions ?? (
    <MessageActionBar
      pluginUi={pluginUi}
      createdAt={createdAt}
      copyText={copyText}
      copyLinkText={messageDeepLink}
      align="left"
      onAddToChat={!isBlocked && messageDeepLink ? handleAddToChat : undefined}
    />
  )) : null;

  const imageSrcs = hasImages
    ? images.map((img) => ('url' in img ? img.url : `data:${img.mimeType};base64,${img.base64}`))
    : [];
  const imageRepeats = repeatIndexes(imageSrcs);
  const imageTileHeight = userImageTileHeight(imageSrcs.length);
  const imageAttachmentNodes =
    !orcaCommunication && hasImages
      ? (
          <UserImageStrip
            tileHeight={imageTileHeight}
            align={hookSource || botLetter || collapsedAutomationRequest || attachmentsInBubble ? 'start' : 'end'}
          >
            {images.map((img, idx) => {
              const isUrlMode = 'url' in img;
              const src = imageSrcs[idx]!;
              const filename = isUrlMode ? img.originalName : (img.originalName ?? `image-${idx + 1}`);
              return (
                <ChatImageView
                  key={`img-${idx}`}
                  src={src}
                  filename={filename ?? `image-${idx + 1}`}
                  variant="user-attached"
                  tileHeight={imageTileHeight}
                  sessionId={sessionId}
                  annotationSourceUrl={isUrlMode ? img.annotationSourceUrl : undefined}
                  annotationStrokes={isUrlMode ? img.annotationStrokes : undefined}
                  galleryOccurrence={structuredImageOccurrence(imageRepeats[idx]!)}
                />
              );
            })}
          </UserImageStrip>
        )
      : null;

  const fileAttachmentNodes =
    !orcaCommunication && hasFileChips ? (
      <div
        className={cn(
          'flex flex-wrap items-end gap-1.5',
          hookSource || botLetter || collapsedAutomationRequest || attachmentsInBubble ? 'justify-start' : 'justify-end',
        )}
      >
        {pendingAttachmentNames?.map((name, idx) => (
          <Badge key={idx} size="md" className="max-w-[min(280px,100%)]" icon={<FileTypeIcon name={name} size={14} />}>
            <span className="truncate" title={name}>{name}</span>
          </Badge>
        ))}
        {files?.map((f, idx) => (
          <UserAttachmentChip
            key={`file-${idx}-${f.path}`}
            file={f}
            onOpenTextPreview={(chip) => {
              activeFileChipRef.current = chip;
              setTextLightboxFile({ path: f.path, name: f.name });
            }}
          />
        ))}
      </div>
    ) : null;

  const historyNotice = inputNotice === 'oversized-input-skipped' ? (
    <p className="text-12 leading-[1.667] text-[var(--text-secondary)]" data-input-notice="">
      {t('chat.userMessage.oversizedInputSkipped')}
    </p>
  ) : null;

  return (
    <div
      {...(messageClientId ? { 'data-user-msg-id': messageClientId } : {})}
      data-selection-quote-scope=""
      data-automation-summary={collapsedAutomationRequest && !automationExpanded && !simplifiedBotConversation
        && !hasImages && !hasFiles && !historyNotice && !pendingIndicator && !sharedAuthorName
        && !(dispatchRoute?.selected && messageDispatchRouteMismatch(dispatchRoute)) ? '' : undefined}
      className={cn(
        'flex w-full',
        orcaCommunication || hookSource || botLetter || collapsedAutomationRequest ? 'justify-start' : 'justify-end',
        'group/message',
        simplifiedBotConversation && 'chat-bubble-layout',
        (botLetter || collapsedAutomationRequest) && 'group/letter',
        (botLetter || (collapsedAutomationRequest && simplifiedBotConversation)) && 'pl-[38px]',
        collapsedAutomationRequest && !automationExpanded && simplifiedBotConversation && '-mb-1.5',
      )}
    >
      {pendingIndicator && <span className="mr-2 flex h-12 shrink-0 items-center text-[var(--text-secondary)]">{pendingIndicator}</span>}
      <div
        className={cn(
          'flex min-w-0 flex-col gap-2',
          botLetter || (collapsedAutomationRequest && simplifiedBotConversation) || (simplifiedBotConversation && hookSource)
            ? cn(CHAT_BUBBLE_COLUMN_CLASS, 'w-full items-start')
            : collapsedAutomationRequest
            ? 'w-full min-w-0 items-start'
            : orcaSender
            ? 'w-full min-w-0 items-start'
            : orcaCommunication || hookSource
            ? 'w-full max-w-[560px] items-start'
            : simplifiedBotConversation
            ? cn(CHAT_BUBBLE_COLUMN_CLASS, 'items-end', editing && 'w-full')
            : editing
            ? 'w-full max-w-[720px] items-end'
            : 'max-w-[488px] items-end',
        )}
      >
        {dispatchRoute && messageDispatchRouteMismatch(dispatchRoute) && dispatchRoute.selected && (
          <ErrorNotice
            message={t('newChat.modelSelector.preparation.usingPrevious', {
              actual: messageDispatchRouteLabel(
                dispatchRoute,
                t('newChat.pluginEngines.genericName'),
                t('newChat.pluginEngines.defaultModel'),
              ),
              target: messageDispatchRouteLabel(
                dispatchRoute.selected,
                t('newChat.pluginEngines.genericName'),
                t('newChat.pluginEngines.defaultModel'),
              ),
            })}
            details={dispatchRoute.switchError}
          />
        )}
        {sharedAuthorName && (
          <span
            {...{ [SHARE_SOURCE_ATTR]: '' }}
            className="text-12 text-[var(--text-secondary)]"
            title={
              sharedAuthorMemberId
                ? t('chat.userMessage.sourceIds.member', { id: sharedAuthorMemberId })
                : undefined
            }
          >
            {sharedAuthorName}
          </span>
        )}
        {orcaSender && orcaCommunication ? (
          <UserAgentMessage
            sender={orcaSender}
            text={displayContent}
            followUpEvent={automationOrigin?.kind === 'session' && automationOrigin.orcaFollowUpEvent}
            hostSessionId={sessionId}
            allowPrivilegedLinks={allowPrivilegedLinks}
            footer={historyNotice}
            actions={agentMessageActions}
          />
        ) : orcaCommunication ? (
          <>
            <MessageSourceLabels
              automationOrigin={automationOrigin}
              sourceDevice={sourceDevice}
              sourcePlugin={sourcePlugin}
              hostSessionId={sessionId}
              align="start"
            />
            <div
              className={cn(
                'w-full rounded-lg border border-[var(--msg-tool-card-border)]',
                'bg-[var(--msg-tool-card-bg)] text-[var(--msg-tool-card-text)]',
                'overflow-hidden',
              )}
            >
              <button
                type="button"
                className={cn(
                  'flex w-full items-center gap-2 px-3 py-2 text-left',
                  'text-13 font-medium leading-none',
                  'hover:bg-[var(--cmd-palette-item-hover)] transition-colors',
                )}
                aria-expanded={orcaExpanded}
                onClick={() => setOrcaExpanded((value) => !value)}
              >
                <OrcaMessageHeading source={orcaCommunication.orcaSource} origin={automationOrigin} />
                {orcaExpanded ? (
                  <ChevronDown size={14} className="shrink-0 text-[var(--msg-tool-card-chevron)]" />
                ) : (
                  <ChevronRight size={14} className="shrink-0 text-[var(--msg-tool-card-chevron)]" />
                )}
              </button>
              {orcaExpanded && (
                <div className="border-t border-[var(--msg-tool-card-border)] px-3 py-2">
                  <div
                    data-selection-quote-body=""
                    className="chat-content-text min-w-0 text-13 text-foreground [&_.msg-markdown>*:first-child]:mt-0 [&_.msg-markdown>*:last-child]:mb-0"
                  >
                    <MarkdownRenderer
                      content={displayContent}
                      workingDir={workingDir}
                      currentSessionId={sessionId}
                      allowPrivilegedLinks={allowPrivilegedLinks}
                    />
                  </div>
                </div>
              )}
            </div>
            {historyNotice}
          </>
        ) : botLetter ? (
          <>
            <div className="flex w-full items-center gap-2">
              <BotTaskLetterPill
                senderSessionId={automationOrigin?.kind === 'session' ? automationOrigin.senderSessionId : undefined}
                senderTitle={automationOrigin?.kind === 'session' ? automationOrigin.senderSessionTitle ?? null : null}
                hostSessionId={sessionId}
                preview={letterPreview}
                expanded={letterExpanded}
                onToggle={() => setLetterExpanded((value) => !value)}
              />
              {pendingActions && <div className="shrink-0">{pendingActions}</div>}
            </div>
            {letterExpanded && (
              <div className="flex w-full flex-col items-start gap-1.5 border-l-2 border-[var(--border-default)] pl-3">
                <div className="chat-content-text w-full select-text whitespace-pre-wrap text-13 leading-5 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                  {displayContent}
                </div>
                <BotTaskLetterOpen
                  senderSessionId={automationOrigin?.kind === 'session' ? automationOrigin.senderSessionId : undefined}
                  senderMessageClientId={automationOrigin?.kind === 'session' ? automationOrigin.senderMessageClientId : undefined}
                  hostSessionId={sessionId}
                />
              </div>
            )}
            {imageAttachmentNodes}
            {fileAttachmentNodes}
            {historyNotice}
            {letterExpanded && !pendingActions && (
              <div className="opacity-0 transition-opacity group-hover/letter:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
                {messageActions}
              </div>
            )}
          </>
        ) : collapsedAutomationRequest && automationOrigin ? (
          <>
            <AutomationRequestPill
              automationOrigin={automationOrigin}
              expanded={automationExpanded}
              onToggle={() => setAutomationExpanded((value) => !value)}
            />
            {(automationExpanded || displayBubbleBody.trim()) && (
              <div
                data-testid="automation-request-body"
                {...{ [SHARE_STRIP_CLASS_ATTR]: 'hidden' }}
                className={cn(
                  'w-full flex-col items-start gap-1.5 border-l border-[var(--border-default)] pl-2.5',
                  automationExpanded ? 'flex' : 'hidden',
                )}
              >
                {displayBubbleBody.trim() && (
                  <div
                    data-selection-quote-body={automationExpanded && !showAutomationPluginBody ? '' : undefined}
                    {...(showAutomationPluginBody ? { [SHARE_STRIP_CLASS_ATTR]: 'hidden' } : {})}
                    className={cn(automationBodyClass, showAutomationPluginBody && 'hidden')}
                  >
                    {displayBubbleBody}
                  </div>
                )}
                {showAutomationPluginBody && displayBubbleBody.trim() && (
                  <div className="w-full" {...{ [SHARE_EXCLUDE_ATTR]: '' }}>
                    {renderPluginUiBody(pluginBodyOptions,
                      <div data-selection-quote-body="" className={automationBodyClass}>{displayBubbleBody}</div>
                    )}
                  </div>
                )}
                {automationExpanded && <AutomationRequestOpen automationOrigin={automationOrigin} />}
              </div>
            )}
            {imageAttachmentNodes}
            {fileAttachmentNodes}
            {historyNotice}
            {automationExpanded && (
              <div className="opacity-0 transition-opacity group-hover/letter:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
                {messageActions}
              </div>
            )}
          </>
        ) : hookSource && !editing ? (
          <>
            <MessageSourceLabels
              sourceDevice={sourceDevice}
              sourcePlugin={sourcePlugin}
              hostSessionId={sessionId}
              align="start"
            />
            {imageAttachmentNodes}
            {fileAttachmentNodes}
            <HookTaskCard
              im={hookSource.im}
              platformName={relayPlatform.name}
              platformIcon={relayPlatform.icon}
              origin={hookSource.origin}
              userText={displayContent}
              collapseUserText={hookSource.contentFormat === 'user-text'}
              threadContext={hookSource.threadContext}
              groupContext={groupContext}
              replyContext={hookSource.contextSnapshot?.replyContext}
              groupMessageCount={hookSource.contextSnapshot?.groupMessageCount}
              replyMessageCount={hookSource.contextSnapshot?.replyMessageCount}
            />
            {historyNotice}
            {!hasEmbeddedImPrompt(hookSource) && messageActions}
          </>
        ) : (
          <>
            <MessageSourceLabels
              automationOrigin={automationOrigin}
              hookIm={hookSource?.im}
              sourceDevice={sourceDevice}
              sourcePlugin={sourcePlugin}
              hostSessionId={sessionId}
            />
            {goalBadge && (
              <Badge className="max-w-full" icon={<Target size={11} strokeWidth={2} />}>
                <span className="min-w-0 truncate">
                  {goalBadge.updated ? t('goal.objectiveBadgeUpdated') : t('goal.objectiveBadge')}
                </span>
              </Badge>
            )}
            {!attachmentsInBubble && imageAttachmentNodes}
            {!attachmentsInBubble && fileAttachmentNodes}
            {editing && sessionId && messageClientId ? (
              <UserMessageEditBox
                sessionId={sessionId}
                messageClientId={messageClientId}
                initialText={copyBody}
                initialSubmitText={editSubmitText}
                images={images}
                files={files}
                workingDir={workingDir}
                quotesEncoded={quotesEncoded}
                agentReferences={agentReferences}
                pastedTextRanges={pastedTextRanges}
                slashCommandRanges={slashCommandRanges}
                sessionRunning={sessionRunning}
                isPendingPersist={isPendingPersist}
                ownBubble={ownBubble}
                focusOnMount={focusEditOnMount}
                sendBlockedReason={editSendBlockedReason}
                onRequestStop={stopForEdit}
                onCancel={exitEditing}
                onSent={exitEditing}
                {...(isBlocked
                  ? {
                      onCommitOverride: (submission) =>
                        makerChatStore.resendBlockedMessage(
                          sessionId,
                          messageClientId,
                          submission.text,
                          {
                            ...(submission.quotesEncoded ? { quotesEncoded: true } : {}),
                            ...(submission.agentReferences?.length
                              ? { agentReferences: submission.agentReferences }
                              : {}),
                            ...(submission.pastedTextRanges?.length
                              ? { pastedTextRanges: submission.pastedTextRanges }
                              : {}),
                            ...(submission.slashCommandRanges !== undefined
                              ? { slashCommandRanges: submission.slashCommandRanges }
                              : {}),
                          },
                        ),
                    }
                  : {})}
              />
            ) : (
              <>
                {(inlineQuoteCount > 0 || displayBubbleBody.trim() || ghostChipDisplay || attachmentsInBubble) && (
                  <ChatBubble
                    data-plugin-appearance-region
                    data-plugin-appearance-speaker="user"
                    speaker="user"
                    own={ownBubble}
                    {...(inlineQuoteCount === 0 && !displayBubbleBody.trim() && !attachmentsInBubble
                      ? { [SHARE_SOURCE_ATTR]: '' }
                      : {})}
                    className={cn("select-text", pendingEditing && "opacity-40 transition-opacity motion-reduce:transition-none")}
                  >
                    {ghostChipDisplay && (
                      <GhostSummonCard
                        directive={ghostChipDisplay}
                        commandNamespace={ghostCmd?.namespace ?? undefined}
                        running={ghostCalls?.running ?? false}
                        {...(messageClientId ? { messageClientId } : {})}
                        className={
                          inlineQuoteCount > 0 || displayBubbleBody.trim()
                            ? 'mb-2.5 border-b border-[var(--msg-user-border)] pb-2.5'
                            : undefined
                        }
                      />
                    )}
                    {replyQuote && botQuote ? (
                      <div className="mb-1.5 flex min-w-0">
                        <BotChatQuoteInBubble quote={replyQuote} context={botQuote} align="left" />
                      </div>
                    ) : null}
                    {collapseMeasureEnabled && (
                      <div
                        ref={collapseMirrorRef}
                        aria-hidden="true"
                        className={cn(
                          'invisible absolute inset-x-4 top-0 max-h-0 overflow-hidden',
                          'chat-content-text whitespace-pre-wrap [overflow-wrap:anywhere]',
                        )}
                      >
                        {collapseMeasureBody}
                      </div>
                    )}
                    {inlineQuoteCount > 0 ? (
                      <div
                        data-selection-quote-body=""
                        className={cn(
                          'chat-content-text min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]',
                          longMessageCollapsed &&
                            (isScheduledAutomation ? 'line-clamp-3' : 'line-clamp-10'),
                        )}
                      >
                        {quoteSegments.map((segment, index) =>
                          segment.kind === 'quote' ? (
                            <span
                              key={index}
                              className="mx-1 inline-flex max-w-[min(240px,55vw)] select-none align-middle"
                            >
                              <QuoteChip quote={segment.quote} />
                            </span>
                          ) : (
                            <span
                              key={index}
                            >
                              {renderContent(
                                segment.text,
                                workingDir,
                                longMessageCollapsed || !allowPrivilegedLinks
                                  ? undefined
                                  : async (abs, name, chip) => {
                                      if (
                                        !(await shouldOpenTextLightboxForOrigin(
                                          sessionFileCtx,
                                          abs,
                                        ))
                                      )
                                        return;
                                      activeFileChipRef.current = chip;
                                      setTextLightboxFile({ path: abs, name });
                                    },
                                longMessageCollapsed || !allowPrivilegedLinks
                                  ? undefined
                                  : (xdtFileUrl) => setLightboxSrc(xdtFileUrl),
                                t,
                                sessionId,
                                isRemoteFileOrigin(sessionFileCtx.origin),
                                projectSentRanges(
                                  pastedTextRanges ?? [],
                                  quoteTextSegmentStarts[index] === null ||
                                    ghostBodySourceStart === null
                                    ? null
                                    : ghostBodySourceStart + quoteTextSegmentStarts[index]!,
                                  segment.text.length,
                                ),
                                slashCommandRanges === undefined
                                  ? undefined
                                  : projectSentRanges(
                                      slashCommandRanges,
                                      quoteTextSegmentStarts[index] === null ||
                                        ghostBodySourceStart === null
                                        ? null
                                        : ghostBodySourceStart + quoteTextSegmentStarts[index]!,
                                      segment.text.length,
                                    ),
                                longMessageCollapsed ? undefined : handlePastedTextChipClick,
                                projectSentRanges(
                                  validAgentReferences,
                                  quoteTextSegmentStarts[index] === null ||
                                    ghostBodySourceStart === null
                                    ? null
                                    : ghostBodySourceStart + quoteTextSegmentStarts[index]!,
                                  segment.text.length,
                                ),
                                !longMessageCollapsed,
                              )}
                            </span>
                          ),
                        )}
                      </div>
                    ) : displayBubbleBody.trim() ? (
                      renderPluginUiBody(pluginBodyOptions,
                      <div
                        data-selection-quote-body=""
                        className={cn(
                          'chat-content-text whitespace-pre-wrap [overflow-wrap:anywhere]',
                          longMessageCollapsed &&
                            (isScheduledAutomation ? 'line-clamp-3' : 'line-clamp-10'),
                        )}
                      >
                        {longMessageCollapsed
                          ? renderContent(
                              displayBubbleBody,
                              workingDir,
                              undefined,
                              undefined,
                              t,
                              sessionId,
                              isRemoteFileOrigin(sessionFileCtx.origin),
                              bubblePastedRanges,
                              slashCommandRanges === undefined
                                ? undefined
                                : projectSentRanges(
                                    slashCommandRanges,
                                    displayBubbleSourceStart,
                                    displayBubbleBody.length,
                                  ),
                              undefined,
                              bubbleAgentReferences,
                              false,
                            )
                          : renderContent(
                              displayBubbleBody,
                              workingDir,
                              allowPrivilegedLinks
                                ? async (abs, name, chip) => {
                                    if (!(await shouldOpenTextLightboxForOrigin(sessionFileCtx, abs)))
                                      return;
                                    activeFileChipRef.current = chip;
                                    setTextLightboxFile({ path: abs, name });
                                  }
                                : undefined,
                              allowPrivilegedLinks
                                ? (xdtFileUrl) => setLightboxSrc(xdtFileUrl)
                                : undefined,
                              t,
                              sessionId,
                              isRemoteFileOrigin(sessionFileCtx.origin),
                              bubblePastedRanges,
                              slashCommandRanges === undefined
                                ? undefined
                                : projectSentRanges(
                                    slashCommandRanges,
                                    displayBubbleSourceStart,
                                    displayBubbleBody.length,
                                  ),
                              handlePastedTextChipClick,
                              bubbleAgentReferences,
                            )}
                      </div>
                      )
                    ) : null}
                    {shouldCollapseLongMessage && (
                      <button
                        type="button"
                        aria-expanded={longMessageExpanded}
                        onClick={() => setLongMessageExpanded((expanded) => !expanded)}
                        className={cn(
                          'mt-2 inline-flex items-center gap-1 rounded-full px-1 py-0.5',
                          'text-12 font-medium leading-5',
                          'text-[var(--text-secondary)] transition-colors',
                          'hover:text-[var(--msg-user-text)]',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                        )}
                      >
                        {longMessageExpanded
                          ? t('chat.userMessage.collapseLongMessage')
                          : t('chat.userMessage.expandLongMessage')}
                        {longMessageExpanded ? (
                          <ChevronUp size={13} className="shrink-0" />
                        ) : (
                          <ChevronDown size={13} className="shrink-0" />
                        )}
                      </button>
                    )}
                    {attachmentsInBubble && (
                      <div className={cn('flex flex-col items-start gap-2', (inlineQuoteCount > 0 || displayBubbleBody.trim() || ghostChipDisplay) && 'mt-2')}>
                        {imageAttachmentNodes}
                        {fileAttachmentNodes}
                      </div>
                    )}
                  </ChatBubble>
                )}
                {ghostPillDisplay && (
                  <GhostSummonCard
                    directive={ghostPillDisplay}
                    {...(messageClientId ? { messageClientId } : {})}
                  />
                )}
                {blockedByGhost && (
                  <div className="mt-1.5">
                    <ErrorMessageCard
                      kind="blocked-input"
                      message={blockedByGhost.reason || t('chat.ghostHook.blockedFallback')}
                    />
                  </div>
                )}
                {historyNotice}
                {messageActions}
                {dmThread?.thread ? (
                  <BotDmThreadPreview align="right" thread={dmThread.thread} bot={dmThread.bot}
                    unread={dmThread.unread} onOpen={dmThread.open} />
                ) : null}
              </>
            )}
          </>
        )}
      </div>
      {lightboxSrc && (
        <ImageLightbox
          src={rewriteToRemoteMediaOrigin(lightboxSrc, remoteMediaOrigin)}
          onClose={() => setLightboxSrc(null)}
        />
      )}
      {textLightboxFile && (
        <TextLightbox
          filePath={textLightboxFile.path}
          fileName={textLightboxFile.name}
          triggerRef={activeFileChipRef}
          onClose={() => setTextLightboxFile(null)}
        />
      )}
      {pastedTextPreview !== null && (
        <ToolPayloadLightbox
          payload={{
            kind: 'text',
            title: t('newChat.pastedText.previewTitle'),
            text: pastedTextPreview,
          }}
          triggerRef={activeFileChipRef}
          onClose={() => setPastedTextPreview(null)}
        />
      )}
      {rewindOpen && sessionId && messageClientId && (
        <RewindPreviewDialog
          key={messageClientId}
          open={rewindOpen}
          onOpenChange={setRewindOpen}
          sessionId={sessionId}
          clientId={messageClientId}
          sessionRunning={sessionRunning === true}
          queuedBatch={!!queuedBatchHeadClientId}
          onCommitted={handleRewindCommitted}
        />
      )}
    </div>
  );
}
