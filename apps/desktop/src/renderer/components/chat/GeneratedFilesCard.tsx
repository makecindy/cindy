import { deliveryFileDetail } from '@cindy/maker-shared';
import { hasVideoCover } from '@cindy/maker-shared/attachment-preview';
import { FileTypeTile } from '@/components/ui/file-type-tile';
import { FileTypeIcon } from '@/components/ui/file-type-icon';

import { DeliveryList } from './DeliveryList';
import { GeneratedPluginPackage } from './GeneratedPluginPackage';
import { useSessionQuickSend } from './SessionQuickSendContext';
import { CHAT_FOCUS_CLASS, CHAT_COLOR_TRANSITION_CLASS } from './chatChrome';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp, Globe2, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import {
  generatedFileExtension,
  partitionBotGeneratedFiles,
} from '@/features/bots/botGeneratedArtifacts';
import { cn } from '@/lib/utils';
import type { DocumentArtifactMetadata, GeneratedFileRef } from '@/lib/generatedFiles';
import { classifyMarkdownHref, isUnrequestedShareFile, toLocalFileUrl, unrequestedSharePath } from '@/lib/localPathResolver';
import { isRemoteFileOrigin, toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import {
  fetchChatFileWithToasts,
  remotePathVerdictKey,
  downloadRemoteChatEntry,
  subscribeRemotePathVerdictChange,
  type RemotePathVerdict,
  verifyRemotePathCached,
} from '@/lib/remoteFileOpen';
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
import { rewriteToRemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import { svgPreviewUrl } from '../../../shared/svgPreviewUrl';
import { videoCoverUrl } from '../../../shared/videoCoverUrl';
import { imageThumbnailUrl } from '@/lib/mediaThumbnail';
import { isBrowserOpenablePath } from '../../../shared/browserOpenableExts';
import { useChatSessionFile } from './ChatSessionFileContext';
import { useFileChipContextMenu } from './useFileChipContextMenu';
import { activateInlineLinkFromKeyboard } from './linkInteraction';
import { ImageLightbox } from './ImageLightbox';
import { TextLightbox } from './lazyPreviewLightboxes';
import { ModelLightbox } from './ModelLightbox';
import { isHtmlFilePath, openHtmlFileByPreference } from './messageLinkActions';

function formatArtifactSummaryValue(summary: DocumentArtifactMetadata['summary']): number | string {
  if (!summary || summary.kind !== 'bytes') return summary?.value ?? '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = summary.value;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const precision = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(precision)} ${units[unitIndex]}`;
}

const DOCUMENT_COVER_THEME_TOKENS = {
  light: {
    '--doc-cover-surface': 'var(--surface-elevated)',
    '--doc-cover-tint': 'var(--surface-hover)',
    '--doc-cover-accent': 'var(--accent-cta-bg)',
    '--doc-cover-ink': 'var(--text-primary)',
    '--doc-cover-muted': 'var(--text-tertiary)',
  },
  dark: {
    '--doc-cover-surface': 'var(--surface)',
    '--doc-cover-tint': 'color-mix(in srgb, var(--surface) 88%, var(--text-primary))',
    '--doc-cover-accent': 'var(--text-primary)',
    '--doc-cover-ink': 'var(--text-primary)',
    '--doc-cover-muted': 'var(--text-secondary)',
  },
  navy: {
    '--doc-cover-surface': 'color-mix(in srgb, var(--surface-elevated) 88%, var(--focus-ring))',
    '--doc-cover-tint': 'color-mix(in srgb, var(--surface-elevated) 76%, var(--focus-ring))',
    '--doc-cover-accent': 'var(--focus-ring)',
    '--doc-cover-ink': 'var(--text-primary)',
    '--doc-cover-muted': 'var(--text-secondary)',
  },
} as const;

export function getDocumentCoverThemeStyle(
  theme: DocumentArtifactMetadata['theme'] = 'light',
): Record<string, string> {
  return DOCUMENT_COVER_THEME_TOKENS[theme] ?? DOCUMENT_COVER_THEME_TOKENS.light;
}

export function isConfirmedRemoteGeneratedFile(verdict: RemotePathVerdict): boolean {
  return verdict === 'file';
}

function DocumentCoverPreview({
  artifact,
  title,
}: {
  artifact: DocumentArtifactMetadata;
  title: string;
}) {
  const { t } = useTranslation();
  const formatLabel = t(`chat.generatedFiles.formats.${artifact.format}`);

  return (
    <span
      className="flex h-[142px] border-b border-[var(--border-default)] bg-[var(--surface)] p-3"
      style={getDocumentCoverThemeStyle(artifact.theme)}
      data-document-theme={artifact.theme ?? 'light'}
    >
      <span className="flex h-full w-full flex-col rounded-lg border border-[var(--border-default)] bg-[var(--doc-cover-surface)] px-4 py-3.5">
        <span className="flex items-center justify-between text-11 font-medium uppercase tracking-[0.1em] text-[var(--doc-cover-muted)]">
          <span>{formatLabel}</span>
          {artifact.summary && (
            <span className="normal-case tracking-normal">
              {t(`chat.generatedFiles.summary.${artifact.summary.kind}`, {
                count: formatArtifactSummaryValue(artifact.summary),
              })}
            </span>
          )}
        </span>
        <span className="mt-5 block h-1 w-9 rounded-full bg-[var(--doc-cover-accent)]" />
        <span className="mt-3 line-clamp-2 text-15 font-semibold leading-5 text-[var(--doc-cover-ink)]">
          {title}
        </span>
        {artifact.subtitle && (
          <span className="mt-1 line-clamp-1 text-11 text-[var(--doc-cover-muted)]">
            {artifact.subtitle}
          </span>
        )}
      </span>
    </span>
  );
}

function SlidePreview({ artifact, title }: { artifact: DocumentArtifactMetadata; title: string }) {
  const { t } = useTranslation();
  const preview = artifact.preview?.kind === 'slide' ? artifact.preview : undefined;
  const previewTitle = preview?.title || title;
  const previewSubtitle = preview?.subtitle || artifact.subtitle;

  return (
    <span
      className="relative flex aspect-[16/9] items-center justify-center border-b border-[var(--border-default)] bg-[var(--doc-cover-surface)] px-8 text-center"
      style={getDocumentCoverThemeStyle(artifact.theme)}
      data-document-theme={artifact.theme ?? 'light'}
    >
      <span className="min-w-0">
        <span className="mx-auto mb-3 block h-1 w-9 rounded-full bg-[var(--doc-cover-accent)]" />
        <span className="block line-clamp-2 text-15 font-semibold leading-5 text-[var(--doc-cover-ink)]">
          {previewTitle}
        </span>
        {previewSubtitle && (
          <span className="mt-1 block line-clamp-1 text-11 text-[var(--doc-cover-muted)]">
            {previewSubtitle}
          </span>
        )}
      </span>
      {artifact.summary && (
        <span className="absolute bottom-2 right-2 rounded-full border border-[var(--border-default)] px-2 py-0.5 text-11 text-[var(--doc-cover-muted)]">
          {t(`chat.generatedFiles.summary.${artifact.summary.kind}`, {
            count: formatArtifactSummaryValue(artifact.summary),
          })}
        </span>
      )}
    </span>
  );
}

function SheetPreview({ artifact, title }: { artifact: DocumentArtifactMetadata; title: string }) {
  const preview = artifact.preview?.kind === 'sheet' ? artifact.preview : undefined;
  if (!preview?.rows.length) return <DocumentCoverPreview artifact={artifact} title={title} />;

  const columnCount = Math.max(1, ...preview.rows.map((row) => row.length));
  const gridTemplateColumns =
    columnCount === 3 ? '1fr 1.6fr 1fr' : `repeat(${columnCount}, minmax(0, 1fr))`;

  return (
    <span
      className="block border-b border-[var(--border-default)] bg-[var(--doc-cover-surface)]"
      style={getDocumentCoverThemeStyle(artifact.theme)}
      data-document-theme={artifact.theme ?? 'light'}
    >
      {preview.rows.map((row, rowIndex) => (
        <span
          key={rowIndex}
          className={cn(
            'grid min-h-8 border-b border-[var(--border-default)] last:border-b-0',
            rowIndex === 0 && preview.hasHeader && 'bg-[var(--doc-cover-tint)]',
          )}
          style={{ gridTemplateColumns }}
        >
          {Array.from({ length: columnCount }, (_, columnIndex) => (
            <span
              key={columnIndex}
              className={cn(
                'min-w-0 truncate border-r border-[var(--border-default)] px-2.5 py-1.5 text-12 leading-5 text-[var(--doc-cover-ink)] last:border-r-0',
                rowIndex === 0 && preview.hasHeader && 'text-11 text-[var(--doc-cover-muted)]',
              )}
            >
              {row[columnIndex] || '\u00a0'}
            </span>
          ))}
        </span>
      ))}
    </span>
  );
}

export function ArtifactPreview({
  artifact,
  title,
}: {
  artifact: DocumentArtifactMetadata;
  title: string;
}) {
  if (artifact.format === 'xlsx') return <SheetPreview artifact={artifact} title={title} />;
  if (artifact.format === 'pptx') return <SlidePreview artifact={artifact} title={title} />;
  return <DocumentCoverPreview artifact={artifact} title={title} />;
}

type GeneratedFilePresentation = 'delivery' | 'default' | 'bot-primary' | 'bot-related';

function GeneratedFileChip({
  file,
  presentation = 'default',
  pending = false,
}: {
  file: GeneratedFileRef;
  presentation?: GeneratedFilePresentation;
  pending?: boolean;
}) {
  const { t } = useTranslation();
  const fileCtx = useChatSessionFile();
  const remoteOrigin = isRemoteFileOrigin(fileCtx.origin) ? fileCtx.origin : null;
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [textLightboxOpen, setTextLightboxOpen] = useState(false);
  const [modelLightboxPath, setModelLightboxPath] = useState<string | null>(null);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const [thumbnailLoaded, setThumbnailLoaded] = useState(false);
  const htmlWithSession = isHtmlFilePath(file.path) ? fileCtx.sessionId : undefined;
  const sidebarTargetSessionId = useSidebarTargetSessionId(htmlWithSession);
  const ctxMenu = useFileChipContextMenu({
    fileName: file.path,
    getAbsPath: () => file.path,
    location: { absPath: file.path },
    canOpenInBrowser: isBrowserOpenablePath(file.path),
    sidebarOpenSessionId: htmlWithSession,
    onViewSource: htmlWithSession
      ? async () => {
          if (!(await shouldOpenTextLightboxForOrigin(fileCtx, file.path))) return;
          setTextLightboxOpen(true);
        }
      : undefined,
  });

  const open = async (): Promise<void> => {
    const kind = classifyMarkdownHref(file.path);
    if (kind === 'image-local') {
      const localUrl = toLocalFileUrl(file.path);
      if (!remoteOrigin) {
        setLightboxSrc(localUrl);
        return;
      }
      const rewritten = rewriteToRemoteMediaOrigin(
        localUrl,
        toRemoteMediaOrigin(fileCtx.origin, fileCtx.workingDir),
      );
      if (rewritten !== localUrl) {
        setLightboxSrc(rewritten);
        return;
      }
      const cachePath = await fetchChatFileWithToasts(remoteOrigin, fileCtx.workingDir, file.path);
      if (cachePath) setLightboxSrc(toLocalFileUrl(cachePath));
      return;
    }
    if (kind === 'model-local') {
      if (remoteOrigin) {
        await downloadRemoteChatEntry(remoteOrigin, fileCtx.workingDir, file.path);
        return;
      }
      if (/\.fbx$/i.test(file.path)) {
        void window.electronAPI.showItemInFolder({ filePath: file.path });
        return;
      }
      setModelLightboxPath(file.path);
      return;
    }
    if (htmlWithSession) {
      if (sidebarTargetSessionId) {
        await openHtmlFileByPreference(sidebarTargetSessionId, file.path, t, fileCtx);
      }
      return;
    }
    if (!(await shouldOpenTextLightboxForOrigin(fileCtx, file.path))) return;
    setTextLightboxOpen(true);
  };

  const artifact = file.artifact;
  const format = artifact?.format;
  const formatLabel = format ? t(`chat.generatedFiles.formats.${format}`) : null;
  const artifactTitle = file.displayTitle || artifact?.title || file.name;
  const fileExtension = generatedFileExtension(file).toUpperCase();
  const localKind = classifyMarkdownHref(file.path);
  const delivery = presentation === 'delivery';
  const detail = delivery ? deliveryFileDetail(file.name, file.size) : '';
  const canShowThumbnail = presentation === 'bot-primary' || (delivery && (remoteOrigin || fileCtx.localConfirmed));
  const botImage = canShowThumbnail && localKind === 'image-local';
  const botHtml = presentation === 'bot-primary' && isHtmlFilePath(file.path);
  const botFile = presentation === 'bot-primary' && !artifact && !botImage && !botHtml;
  const videoCover = delivery && canShowThumbnail && remoteOrigin?.kind !== 'ssh' && hasVideoCover(toLocalFileUrl(file.path));
  const mediaOrigin = toRemoteMediaOrigin(fileCtx.origin, fileCtx.workingDir);
  const localBotThumbnail =
    (botImage || videoCover) && !unrequestedSharePath(file.path, fileCtx.workingDir, mediaOrigin)
      ? toLocalFileUrl(file.path)
      : null;
  const rewrittenBotThumbnail = localBotThumbnail
    ? rewriteToRemoteMediaOrigin(localBotThumbnail, mediaOrigin)
    : null;
  const reachableBotThumbnail =
    remoteOrigin && rewrittenBotThumbnail === localBotThumbnail ? null : rewrittenBotThumbnail;
  const botThumbnail = reachableBotThumbnail && /\.svg$/i.test(file.path)
    ? svgPreviewUrl(reachableBotThumbnail)
    : reachableBotThumbnail && videoCover
      ? videoCoverUrl(reachableBotThumbnail)
      : reachableBotThumbnail && (imageThumbnailUrl(reachableBotThumbnail) ?? reachableBotThumbnail);
  const summaryLabel = artifact?.summary
    ? t(`chat.generatedFiles.summary.${artifact.summary.kind}`, {
        count: formatArtifactSummaryValue(artifact.summary),
      })
    : null;

  return (
    <>
      <button
        data-chat-copy-content
        type="button"
        title={file.path}
        disabled={pending}
        onClick={pending ? undefined : (event) => ctxMenu.onActivate(event, open)}
        onKeyDown={pending ? undefined : activateInlineLinkFromKeyboard}
        onAuxClick={pending ? undefined : (event) => {
          if (event.button === 1) ctxMenu.onActivate(event, open);
        }}
        onContextMenu={pending ? undefined : ctxMenu.onContextMenu}
        className={cn(
          CHAT_FOCUS_CLASS,
          CHAT_COLOR_TRANSITION_CLASS,
          delivery
            ? 'm-1 flex min-h-[52px] min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--cmd-palette-item-hover)]'
            : artifact || presentation === 'bot-primary'
            ? [
                pending
                  ? 'block overflow-hidden'
                  : 'group block cursor-pointer overflow-hidden',
                'rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] text-left',
                pending ? undefined : 'hover:border-[var(--text-tertiary)]',
                artifact ? 'w-full max-w-[420px]' : 'min-w-0 flex-1 basis-[220px]',
              ]
            : cn(
                'inline-flex h-7 max-w-[280px] items-center gap-1.5 rounded-full bg-[var(--msg-md-inline-code-bg)] px-2.5 py-1.5 text-13 font-medium text-[var(--msg-assistant-text)]',
                pending ? undefined : 'hover:bg-[var(--cmd-palette-item-hover)]',
              ),
        )}
      >
        {delivery ? (
          <>
            <span className="relative grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-[var(--surface-chip)] text-[var(--text-secondary)]">
              {botThumbnail && !thumbnailFailed ? (
                <img src={botThumbnail} alt="" loading="lazy" draggable={false} className="absolute inset-0 size-full object-cover"
                  onLoad={() => setThumbnailLoaded(true)} onError={() => setThumbnailFailed(true)} />
              ) : null}
              {!botThumbnail || thumbnailFailed || (videoCover && !thumbnailLoaded) ? (
                <FileTypeIcon name={file.name} size={19} strokeWidth={1.75} className={botThumbnail && !thumbnailFailed ? 'absolute' : undefined} aria-hidden />
              ) : videoCover ? (
                <span className="absolute grid size-[18px] place-items-center rounded-full bg-black/50 text-white" aria-hidden>
                  <Play size={9} fill="currentColor" strokeWidth={0} className="translate-x-[0.5px]" />
                </span>
              ) : null}
            </span>
            <span className="min-w-0 flex-1">
              <span className="line-clamp-2 break-words text-14 font-medium leading-[1.429] text-[var(--text-primary)] [overflow-wrap:anywhere]">{artifactTitle}</span>
              {detail && <span className="mt-0.5 block truncate text-12 tabular-nums leading-[1.333] text-[var(--text-secondary)]">{detail}</span>}
            </span>
          </>
        ) : artifact ? (
          <>
            <ArtifactPreview artifact={artifact} title={artifactTitle} />
            <span className="flex min-w-0 items-center gap-3 px-3 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-13 font-medium leading-5 text-[var(--text-primary)]">
                  {artifactTitle}
                </span>
                <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-11 text-[var(--text-tertiary)]">
                  <span className="shrink-0">{formatLabel}</span>
                  {summaryLabel && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="shrink-0">{summaryLabel}</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{file.displayTitle || file.name}</span>
                </span>
              </span>
              <span className="shrink-0 text-[var(--text-tertiary)] transition-colors group-hover:text-[var(--text-secondary)]">
                <FileTypeIcon name={file.name} size={15} aria-hidden="true" />
              </span>
            </span>
          </>
        ) : botImage ? (
          <>
            {!pending && botThumbnail && !thumbnailFailed ? (
              <img
                src={botThumbnail}
                alt={file.name}
                onError={() => setThumbnailFailed(true)}
                className="h-[148px] w-full border-b border-[var(--border-default)] bg-[var(--surface-hover)] object-contain"
              />
            ) : (
              <span
                className={cn(
                  'flex w-full items-center justify-center border-b border-[var(--border-default)] bg-[var(--surface-hover)] text-[var(--text-tertiary)]',
                  pending ? 'h-[148px]' : 'h-[104px]',
                )}
              >
                <FileTypeIcon name={file.name} size={24} aria-hidden="true" />
              </span>
            )}
            <span className="flex min-w-0 items-center gap-2 px-3 py-2.5">
              <span className="min-w-0 flex-1 truncate text-13 font-medium text-[var(--text-primary)]">
                {file.displayTitle || file.name}
              </span>
              <span className="shrink-0 text-11 text-[var(--text-tertiary)]">{fileExtension}</span>
            </span>
          </>
        ) : botHtml ? (
          <>
            <span className="flex h-[104px] w-full flex-col items-center justify-center gap-2 border-b border-[var(--border-default)] bg-[var(--surface-hover)] text-[var(--text-secondary)]">
              <Globe2 size={24} aria-hidden="true" />
              <span className="text-11">{t('chat.generatedFiles.openWebPreview')}</span>
            </span>
            <span className="flex min-w-0 items-center gap-2 px-3 py-2.5">
              <span className="min-w-0 flex-1 truncate text-13 font-medium text-[var(--text-primary)]">
                {file.displayTitle || file.name}
              </span>
              <span className="shrink-0 text-11 text-[var(--text-tertiary)]">HTML</span>
            </span>
          </>
        ) : botFile ? (
          <span className="flex min-h-[64px] min-w-0 items-center gap-3 px-3 py-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-hover)] text-[var(--text-secondary)]">
              <FileTypeTile name={file.name} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-13 font-medium text-[var(--text-primary)]">
                {file.displayTitle || file.name}
              </span>
              {fileExtension ? (
                <span className="mt-0.5 block text-11 text-[var(--text-tertiary)]">
                  {fileExtension}
                </span>
              ) : null}
            </span>
          </span>
        ) : (
          <>
            <FileTypeIcon name={file.name} size={14} className="shrink-0 opacity-70" />
            <span className="truncate">{file.displayTitle || file.name}</span>
          </>
        )}
      </button>
      {ctxMenu.menu}
      {lightboxSrc && <ImageLightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}
      {textLightboxOpen && (
        <TextLightbox
          filePath={file.path}
          fileName={file.name}
          onClose={() => setTextLightboxOpen(false)}
        />
      )}
      {modelLightboxPath && (
        <ModelLightbox
          source={{ kind: 'local', absPath: modelLightboxPath }}
          onClose={() => setModelLightboxPath(null)}
        />
      )}
    </>
  );
}

const TURN_START_SLACK_MS = 120_000;

interface GeneratedFileStat {
  kind: 'dir' | 'file' | 'missing';
  birthtimeMs?: number;
  mtimeMs?: number;
}

const LOCAL_STAT_CACHE_LIMIT = 500;
const localGeneratedFileStatCache = new Map<string, GeneratedFileStat>();

function rememberLocalGeneratedFileStat(path: string, stat: GeneratedFileStat | null): void {
  localGeneratedFileStatCache.delete(path);
  if (!stat) return;
  localGeneratedFileStatCache.set(path, stat);
  if (localGeneratedFileStatCache.size > LOCAL_STAT_CACHE_LIMIT) {
    const oldest = localGeneratedFileStatCache.keys().next().value;
    if (oldest !== undefined) localGeneratedFileStatCache.delete(oldest);
  }
}

export function seedLocalGeneratedFilesFromStatCache(
  files: readonly GeneratedFileRef[],
  turnStartMs: number | null,
  turnEndMs: number | null,
  turnSealed = false,
): GeneratedFileRef[] | null {
  const seeded = files.filter((file) => {
    if (!isGeneratedFileStatable(file, turnEndMs, turnSealed)) return false;
    const stat = localGeneratedFileStatCache.get(file.path);
    return stat !== undefined && isLocalGeneratedFileInTurn(file, stat, turnStartMs, turnEndMs);
  });
  return seeded.length > 0 ? seeded : null;
}

export function _clearLocalGeneratedFileStatCache(): void {
  localGeneratedFileStatCache.clear();
}

export function isLocalGeneratedFileInTurn(
  file: GeneratedFileRef,
  stat: GeneratedFileStat,
  turnStartMs: number | null,
  turnEndMs: number | null,
): boolean {
  if (file.delivered) return stat.kind === 'file';
  if (stat.kind !== 'file' || turnStartMs === null) return false;
  const birthtimeMs =
    typeof stat.birthtimeMs === 'number' && stat.birthtimeMs > 0 ? stat.birthtimeMs : null;
  const confirmedArtifactOverwrite = file.artifactConfirmed === true;
  const ts = confirmedArtifactOverwrite
    ? stat.mtimeMs
    : file.source === 'tool'
      ? birthtimeMs
      : (birthtimeMs ?? stat.mtimeMs);
  const lowerBound = file.source === 'tool' ? turnStartMs : turnStartMs - TURN_START_SLACK_MS;
  return typeof ts === 'number' && ts >= lowerBound && (turnEndMs === null || ts < turnEndMs);
}

function artifactVisibleSignature(artifact: DocumentArtifactMetadata | undefined): string {
  if (!artifact) return '';
  const preview = artifact.preview ? JSON.stringify(artifact.preview) : '';
  return [
    artifact.format,
    artifact.title ?? '',
    artifact.subtitle ?? '',
    artifact.theme ?? '',
    artifact.cover === undefined ? '' : artifact.cover ? '1' : '0',
    artifact.summary?.kind ?? '',
    String(artifact.summary?.value ?? ''),
    preview,
  ].join('\t');
}

export function generatedFileVisibleSignature(file: GeneratedFileRef): string {
  return [
    file.path,
    file.source,
    file.delivered ? 'delivered' : '',
    file.displayTitle ?? '',
    String(file.size ?? ''),
    file.artifactConfirmed ? '1' : '0',
    artifactVisibleSignature(file.artifact),
    file.packageToolUseId ?? '',
  ].join('\t');
}

export function isGeneratedFileStatable(
  file: GeneratedFileRef,
  turnEndMs: number | null,
  turnSealed = false,
): boolean {
  return file.ready !== false || turnEndMs !== null || turnSealed;
}

export function generatedFilesCheckKey(
  files: readonly GeneratedFileRef[],
  turnStartMs: number | null,
  turnEndMs: number | null,
  turnSealed = false,
): string {
  return [
    String(turnStartMs ?? ''),
    String(turnEndMs ?? ''),
    turnSealed ? '1' : '0',
    ...files
      .filter((file) => isGeneratedFileStatable(file, turnEndMs, turnSealed))
      .map((file) => generatedFileVisibleSignature(file)),
  ].join('\0');
}

export function retainVisibleGeneratedFiles(
  previous: GeneratedFileRef[] | null,
  nextCandidates: readonly GeneratedFileRef[],
  options?: { dropMissing?: boolean },
): GeneratedFileRef[] | null {
  if (!previous || previous.length === 0) return previous;
  const dropMissing = options?.dropMissing === true;
  const nextByPath = new Map(nextCandidates.map((file) => [file.path, file]));
  const kept: GeneratedFileRef[] = [];
  let changed = false;
  for (const file of previous) {
    const next = nextByPath.get(file.path);
    if (!next) {
      if (dropMissing) {
        changed = true;
        continue;
      }
      kept.push(file);
      continue;
    }
    if (generatedFileVisibleSignature(next) !== generatedFileVisibleSignature(file)) {
      changed = true;
      kept.push(next);
    } else {
      kept.push(file);
    }
  }
  if (kept.length !== previous.length) changed = true;
  return changed ? kept : previous;
}

export function reuseGeneratedFilesIfUnchanged(
  previous: GeneratedFileRef[] | null,
  next: GeneratedFileRef[],
): GeneratedFileRef[] {
  if (
    previous &&
    previous.length === next.length &&
    previous.every(
      (file, index) =>
        generatedFileVisibleSignature(file) === generatedFileVisibleSignature(next[index]),
    )
  ) {
    return previous;
  }
  return next;
}

export function planGeneratedFilesVisibility(input: {
  previousVisible: GeneratedFileRef[] | null;
  candidates: readonly GeneratedFileRef[];
  turnEndMs: number | null;
  envChanged: boolean;
  turnWindowChanged: boolean;
  forceRestat?: boolean;
  turnSealed?: boolean;
}): { visible: GeneratedFileRef[] | null; toStat: GeneratedFileRef[] } {
  const turnSealed = input.turnSealed === true;
  const statable = input.candidates.filter((file) =>
    isGeneratedFileStatable(file, input.turnEndMs, turnSealed),
  );
  if (input.envChanged) {
    return { visible: null, toStat: statable };
  }
  const previousPaths = new Set((input.previousVisible ?? []).map((file) => file.path));
  const hasIncomingReplacement = statable.some((file) => !previousPaths.has(file.path));
  const visible = retainVisibleGeneratedFiles(input.previousVisible, input.candidates, {
    dropMissing: input.turnEndMs !== null || turnSealed || !hasIncomingReplacement,
  });
  if (input.turnWindowChanged || input.forceRestat) {
    return { visible, toStat: statable };
  }
  const confirmedPaths = new Set((input.previousVisible ?? []).map((file) => file.path));
  return {
    visible,
    toStat: statable.filter((file) => !confirmedPaths.has(file.path)),
  };
}

export function mergeGeneratedFileStatResults(input: {
  previousVisible: GeneratedFileRef[] | null;
  candidates: readonly GeneratedFileRef[];
  checked: readonly GeneratedFileRef[];
  confirmedPaths: ReadonlySet<string>;
  turnWindowChanged: boolean;
}): GeneratedFileRef[] {
  const trusted = new Set<string>();
  if (!input.turnWindowChanged && input.previousVisible) {
    const checkedPaths = new Set(input.checked.map((file) => file.path));
    for (const file of input.previousVisible) {
      if (!checkedPaths.has(file.path)) trusted.add(file.path);
    }
  }
  for (const path of input.confirmedPaths) trusted.add(path);
  return input.candidates.filter((file) => trusted.has(file.path));
}

const MAX_VISIBLE_FILES = 6;
const MAX_VISIBLE_BOT_ARTIFACTS = 4;
const EMPTY_PATH_SET: ReadonlySet<string> = new Set();

function generatedFilesCardPropsEqual(
  prev: {
    renderItemKey?: string;
    files: readonly GeneratedFileRef[];
    turnStartMs: number | null;
    turnEndMs: number | null;
    turnSealed?: boolean;
    botArtifacts?: boolean;
    renderBotArtifacts?: (content: ReactNode, renderItemKey?: string) => ReactNode;
    onVisibilityChange?: (checkKey: string, visible: boolean) => void;
  },
  next: {
    renderItemKey?: string;
    files: readonly GeneratedFileRef[];
    turnStartMs: number | null;
    turnEndMs: number | null;
    turnSealed?: boolean;
    botArtifacts?: boolean;
    renderBotArtifacts?: (content: ReactNode, renderItemKey?: string) => ReactNode;
    onVisibilityChange?: (checkKey: string, visible: boolean) => void;
  },
): boolean {
  return (
    prev.renderItemKey === next.renderItemKey &&
    prev.botArtifacts === next.botArtifacts &&
    prev.renderBotArtifacts === next.renderBotArtifacts &&
    prev.onVisibilityChange === next.onVisibilityChange &&
    generatedFilesCheckKey(prev.files, prev.turnStartMs, prev.turnEndMs, prev.turnSealed) ===
      generatedFilesCheckKey(next.files, next.turnStartMs, next.turnEndMs, next.turnSealed)
  );
}

export const GeneratedFilesCard = memo(function GeneratedFilesCard({
  renderItemKey,
  files: allFiles,
  turnStartMs,
  turnEndMs,
  turnSealed = false,
  botArtifacts = false,
  renderBotArtifacts,
  onVisibilityChange,
}: {
  renderItemKey?: string;
  files: readonly GeneratedFileRef[];
  turnStartMs: number | null;
  turnEndMs: number | null;
  turnSealed?: boolean;
  botArtifacts?: boolean;
  renderBotArtifacts?: (content: ReactNode, renderItemKey?: string) => ReactNode;
  onVisibilityChange?: (checkKey: string, visible: boolean) => void;
}) {
  const { t } = useTranslation();
  const fileCtx = useChatSessionFile();
  const writableSession = useSessionQuickSend();
  const remoteOrigin = isRemoteFileOrigin(fileCtx.origin) ? fileCtx.origin : null;
  const installSessionId =
    fileCtx.localConfirmed && fileCtx.origin.kind === 'local' && writableSession ? fileCtx.sessionId : null;
  const [prevInstallSessionId, setPrevInstallSessionId] = useState(installSessionId);
  const [pendingDeliveryPackagePaths, setPendingDeliveryPackagePaths] =
    useState<ReadonlySet<string>>(EMPTY_PATH_SET);
  if (prevInstallSessionId !== installSessionId) {
    setPrevInstallSessionId(installSessionId);
    if (!prevInstallSessionId && installSessionId && !botArtifacts) {
      const next = new Set(
        allFiles
          .filter((file) => file.delivered && /\.cindy$/i.test(file.name))
          .map((file) => file.path),
      );
      setPendingDeliveryPackagePaths(next.size > 0 ? next : EMPTY_PATH_SET);
    } else if (!installSessionId && pendingDeliveryPackagePaths.size > 0) {
      setPendingDeliveryPackagePaths(EMPTY_PATH_SET);
    }
  }
  const { deliveries, files } = useMemo(() => {
    const deliveries: GeneratedFileRef[] = [];
    const files: GeneratedFileRef[] = [];
    for (const file of allFiles) {
      const inspectPackage = installSessionId && !botArtifacts && /\.cindy$/i.test(file.name);
      if (file.delivered && !inspectPackage) deliveries.push(file);
      else files.push(file);
    }
    return { deliveries, files };
  }, [allFiles, installSessionId, botArtifacts]);
  const displayDeliveries = useMemo(() => {
    if (pendingDeliveryPackagePaths.size === 0) return deliveries;
    return allFiles.filter(
      (file) =>
        file.delivered &&
        (!(installSessionId && !botArtifacts && /\.cindy$/i.test(file.name)) ||
          pendingDeliveryPackagePaths.has(file.path)),
    );
  }, [allFiles, deliveries, installSessionId, botArtifacts, pendingDeliveryPackagePaths]);
  const hasDeliveries = deliveries.length > 0;
  const [initialVisible] = useState(() =>
    remoteOrigin
      ? null
      : seedLocalGeneratedFilesFromStatCache(files, turnStartMs, turnEndMs, turnSealed),
  );
  const [existing, setExisting] = useState<GeneratedFileRef[] | null>(initialVisible);
  const [pendingPaths, setPendingPaths] = useState<ReadonlySet<string>>(
    () => new Set((initialVisible ?? []).map((file) => file.path)),
  );
  const [expanded, setExpanded] = useState(false);
  const [relatedExpanded, setRelatedExpanded] = useState(false);
  const [remoteVerdictGen, setRemoteVerdictGen] = useState(0);
  const checkKey = generatedFilesCheckKey(allFiles, turnStartMs, turnEndMs, turnSealed);
  const filesRef = useRef(files);
  filesRef.current = files;
  const pendingPathsRef = useRef(pendingPaths);
  pendingPathsRef.current = pendingPaths;
  const visibleRef = useRef<GeneratedFileRef[] | null>(initialVisible);
  const seededRef = useRef(initialVisible !== null);
  const checkEnvRef = useRef({ remoteOrigin, workingDir: fileCtx.workingDir });
  const turnWindowRef = useRef({ turnStartMs, turnEndMs, turnSealed });
  const remoteVerdictGenRef = useRef(remoteVerdictGen);

  useEffect(() => {
    if (!remoteOrigin) return;
    const watched = new Set(
      files
        .filter(
          (file) =>
            isGeneratedFileStatable(file, turnEndMs, turnSealed) &&
            (file.source === 'tool' || (remoteOrigin.kind === 'device' && turnStartMs !== null)),
        )
        .map((file) =>
          remotePathVerdictKey(
            remoteOrigin,
            fileCtx.workingDir,
            file.path,
            file.source === 'command' && turnStartMs !== null
              ? { startMs: turnStartMs - TURN_START_SLACK_MS, endMs: turnEndMs }
              : undefined,
          ),
        ),
    );
    if (watched.size === 0) return;
    return subscribeRemotePathVerdictChange((key) => {
      if (watched.has(key)) setRemoteVerdictGen((generation) => generation + 1);
    });
  }, [remoteOrigin, fileCtx.workingDir, checkKey, files, turnStartMs, turnEndMs, turnSealed]);

  useEffect(() => {
    let cancelled = false;
    const currentFiles = filesRef.current;
    const envChanged =
      checkEnvRef.current.remoteOrigin !== remoteOrigin ||
      checkEnvRef.current.workingDir !== fileCtx.workingDir;
    const turnWindowChanged =
      turnWindowRef.current.turnStartMs !== turnStartMs ||
      turnWindowRef.current.turnEndMs !== turnEndMs ||
      turnWindowRef.current.turnSealed !== turnSealed;
    const forceRestat = remoteVerdictGenRef.current !== remoteVerdictGen || seededRef.current;
    checkEnvRef.current = { remoteOrigin, workingDir: fileCtx.workingDir };
    turnWindowRef.current = { turnStartMs, turnEndMs, turnSealed };
    remoteVerdictGenRef.current = remoteVerdictGen;

    const plan = planGeneratedFilesVisibility({
      previousVisible: envChanged ? null : visibleRef.current,
      candidates: currentFiles,
      turnEndMs,
      envChanged,
      turnWindowChanged,
      forceRestat,
      turnSealed,
    });
    visibleRef.current = plan.visible;
    if (hasDeliveries) onVisibilityChange?.(checkKey, true);
    else if (plan.visible !== null) {
      const pendingNow = pendingPathsRef.current;
      const hasConfirmedVisible = plan.visible.some((file) => !pendingNow.has(file.path));
      const pendingOnly = plan.visible.length > 0 && !hasConfirmedVisible;
      if (!pendingOnly) onVisibilityChange?.(checkKey, plan.visible.length > 0);
    }
    if (plan.visible === null) {
      setExisting(null);
    } else {
      setExisting((prev) => reuseGeneratedFilesIfUnchanged(prev, plan.visible ?? []));
    }

    const toStat = remoteOrigin
      ? plan.toStat.filter(
          (file) =>
            file.source === 'tool' || (remoteOrigin.kind === 'device' && turnStartMs !== null),
        )
      : plan.toStat;
    if (toStat.length === 0) {
      setPendingDeliveryPackagePaths((previous) =>
        previous.size > 0 ? EMPTY_PATH_SET : previous,
      );
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      const confirmedPaths = new Set<string>();
      if (remoteOrigin) {
        const checks = await Promise.all(
          toStat.map(async (file) => {
            const verdict = await verifyRemotePathCached(
              remoteOrigin,
              fileCtx.workingDir,
              file.path,
              file.source === 'command' && turnStartMs !== null
                ? { startMs: turnStartMs - TURN_START_SLACK_MS, endMs: turnEndMs }
                : undefined,
            );
            return isConfirmedRemoteGeneratedFile(verdict);
          }),
        );
        checks.forEach((ok, index) => {
          if (ok) confirmedPaths.add(toStat[index].path);
        });
      } else {
        const statResults = await Promise.all(
          toStat.map(async (file) => {
            if (isUnrequestedShareFile(file.path, fileCtx.workingDir)) return { path: file.path, stat: null, ok: false };
            try {
              const stat = await window.electronAPI.fsBrowse.statPath(file.path);
              return { path: file.path, stat, ok: isLocalGeneratedFileInTurn(file, stat, turnStartMs, turnEndMs) };
            } catch {
              return { path: file.path, stat: null, ok: false };
            }
          }),
        );
        if (cancelled) return;
        for (const result of statResults) {
          rememberLocalGeneratedFileStat(result.path, result.stat);
          if (result.ok) confirmedPaths.add(result.path);
        }
      }
      if (cancelled) return;
      const merged = mergeGeneratedFileStatResults({
        previousVisible: envChanged ? null : visibleRef.current,
        candidates: filesRef.current,
        checked: toStat,
        confirmedPaths,
        turnWindowChanged,
      });
      visibleRef.current = merged;
      onVisibilityChange?.(checkKey, hasDeliveries || merged.length > 0);
      setExisting((prev) => reuseGeneratedFilesIfUnchanged(prev, merged));
      setPendingDeliveryPackagePaths((previous) =>
        previous.size > 0 ? EMPTY_PATH_SET : previous,
      );
      seededRef.current = false;
      setPendingPaths((previous) => {
        if (previous.size === 0) return previous;
        const checkedNow = new Set(toStat.map((file) => file.path));
        const visibleNow = new Set(merged.map((file) => file.path));
        const next = new Set<string>();
        for (const path of previous) {
          if (visibleNow.has(path) && !checkedNow.has(path)) next.add(path);
        }
        return next.size === previous.size ? previous : next;
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [
    checkKey,
    installSessionId,
    remoteOrigin,
    turnStartMs,
    turnEndMs,
    turnSealed,
    fileCtx.workingDir,
    remoteVerdictGen,
    hasDeliveries,
    onVisibilityChange,
  ]);

  const deliveryList = displayDeliveries.length > 0 ? (
    <DeliveryList files={displayDeliveries} renderFile={file => <GeneratedFileChip file={file} presentation="delivery" />} />
  ) : null;
  const verified = displayDeliveries.length > 0 && existing?.length
    ? existing.filter(file => !displayDeliveries.some(item => item.path === file.path))
    : existing;
  if (!deliveryList && !verified?.length) return null;

  if (botArtifacts) {
    const { primary, related } = partitionBotGeneratedFiles(verified ?? [], fileCtx.workingDir);
    const visiblePrimary = expanded ? primary : primary.slice(0, MAX_VISIBLE_BOT_ARTIFACTS);
    const hiddenPrimaryCount = primary.length - visiblePrimary.length;

    const card = (
      <div
        data-render-item-key={renderBotArtifacts ? undefined : renderItemKey}
        className="my-1 flex max-w-[680px] flex-col gap-2"
        data-testid="bot-generated-artifacts"
      >
        {deliveryList}
        {primary.length > 0 ? (
          <>
            <span className="text-12 font-medium text-[var(--text-secondary)]">
              {t('chat.generatedFiles.botTitle')}
            </span>
            <div className="flex flex-wrap gap-2">
              {visiblePrimary.map((file) => (
                <GeneratedFileChip
                  key={file.path}
                  file={file}
                  presentation="bot-primary"
                  pending={pendingPaths.has(file.path)}
                />
              ))}
            </div>
            {hiddenPrimaryCount > 0 ? (
              <button
                type="button"
                onClick={() => setExpanded(true)}
                className="flex h-7 w-fit items-center gap-1 rounded-full px-2.5 py-1.5 text-13 text-[var(--text-secondary)] transition-colors hover:bg-[var(--cmd-palette-item-hover)]"
              >
                {t('chat.generatedFiles.showMore', { count: hiddenPrimaryCount })}
                <ChevronDown size={14} className="shrink-0" />
              </button>
            ) : null}
            {expanded && primary.length > MAX_VISIBLE_BOT_ARTIFACTS ? (
              <button
                type="button"
                onClick={() => setExpanded(false)}
                className="flex h-7 w-fit items-center gap-1 rounded-full px-2.5 py-1.5 text-13 text-[var(--text-secondary)] transition-colors hover:bg-[var(--cmd-palette-item-hover)]"
              >
                {t('chat.generatedFiles.showLess')}
                <ChevronUp size={14} className="shrink-0" />
              </button>
            ) : null}
          </>
        ) : null}
        {related.length > 0 ? (
          <div className="flex flex-col items-start gap-2">
            <button
              type="button"
              onClick={() => setRelatedExpanded((value) => !value)}
              aria-expanded={relatedExpanded}
              className="flex h-7 items-center gap-1 rounded-full px-2.5 py-1.5 text-12 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--text-secondary)]"
            >
              {t('chat.generatedFiles.relatedFiles', { count: related.length })}
              {relatedExpanded ? (
                <ChevronUp size={13} className="shrink-0" />
              ) : (
                <ChevronDown size={13} className="shrink-0" />
              )}
            </button>
            {relatedExpanded ? (
              <div className="flex flex-wrap gap-2">
                {related.map((file) => (
                  <GeneratedFileChip
                    key={file.path}
                    file={file}
                    presentation="bot-related"
                    pending={pendingPaths.has(file.path)}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
    return renderBotArtifacts ? renderBotArtifacts(card, renderItemKey) : card;
  }

  const remaining = verified ?? [];
  const candidates = installSessionId
    ? remaining.filter((file) => /\.cindy$/i.test(file.name) && !pendingPaths.has(file.path))
    : [];
  const candidateSet = new Set(candidates);
  const filesForList = candidates.length ? remaining.filter(file => !candidateSet.has(file)) : remaining;
  const visible = expanded ? filesForList : filesForList.slice(0, MAX_VISIBLE_FILES);
  const hiddenCount = filesForList.length - visible.length;

  const hasArtifacts = filesForList.some((file) => file.artifact);
  const hasOnlyArtifacts = filesForList.every((file) => file.artifact);

  return (
    <div data-render-item-key={renderItemKey} className="my-1 flex flex-col gap-2">
      {deliveryList}
      {installSessionId && candidates.map((file) => (
        <GeneratedPluginPackage key={JSON.stringify([file.path, file.packageToolUseId])} path={file.path} sessionId={installSessionId}>
          <GeneratedFileChip file={file} />
        </GeneratedPluginPackage>
      ))}
      {!hasOnlyArtifacts && (
        <span className="text-12 font-medium text-[var(--text-secondary)]">
          {t('chat.generatedFiles.title')}
        </span>
      )}
      {filesForList.length > 0 && <div className={cn('flex flex-wrap gap-2', hasArtifacts && 'flex-col')}>
        {visible.map((f) => (
          <GeneratedFileChip
            key={f.path}
            file={f}
            pending={pendingPaths.has(f.path)}
          />
        ))}
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className={cn(
              'inline-flex items-center gap-1 h-7 px-2.5 py-1.5 rounded-full',
              'text-13 text-[var(--text-secondary)]',
              'hover:bg-[var(--cmd-palette-item-hover)] transition-colors cursor-pointer',
            )}
          >
            {t('chat.generatedFiles.showMore', { count: hiddenCount })}
            <ChevronDown size={14} className="shrink-0" />
          </button>
        )}
        {expanded && filesForList.length > MAX_VISIBLE_FILES && (
          <button
            type="button"
            onClick={() => setExpanded(false)}
            className={cn(
              'inline-flex items-center gap-1 h-7 px-2.5 py-1.5 rounded-full',
              'text-13 text-[var(--text-secondary)]',
              'hover:bg-[var(--cmd-palette-item-hover)] transition-colors cursor-pointer',
            )}
          >
            {t('chat.generatedFiles.showLess')}
            <ChevronUp size={14} className="shrink-0" />
          </button>
        )}
      </div>}
    </div>
  );
}, generatedFilesCardPropsEqual);
