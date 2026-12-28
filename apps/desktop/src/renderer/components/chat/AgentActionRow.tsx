import { previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { generatedImageStepImages, readFailedImageDelivery, readToolProcessText, toolStepPreviewMedia } from '@cindy/maker-shared/tool-process-media';
import type { WorkStepState } from '@cindy/maker-shared/work-activity-projection';
import { isSharedTaskPeer } from '@cindy/device-link';
import { PluginCallDetails } from './PluginCallDetails';
import { localCallInput, PRIVATE_PLUGIN_RESULT, isPrivateCall } from '../../../shared/pluginCallMessage';
import { Button } from '@/components/ui/button';
import { ChatVideoView } from './ChatVideoView';
import { ChatImageView } from './ChatImageView';
import { FileTypeIcon } from '@/components/ui/file-type-icon';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { formatPatch, parsePatch } from 'diff';
import { useTranslation } from 'react-i18next';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  describeToolUse,
  formatCollabToolResultText,
  formatWaitDuration,
  isToolResultFailureLike,
  normalizeDisplayCommand,
  piEditReplacements,
  type CommandIntent,
  type ToolUseDescriptor,
} from '@cindy/maker-shared';

import { cn, basename } from '@/lib/utils';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ChatMessage } from '@/lib/makerChatStore';
import {
  verbForTool,
  verbLabelKeyForCollab,
  verbLabelKeyForIntent,
  verbLabelKeyForRow,
} from '@/lib/agent-actions/verbAggregator';
import {
  DIFF_MAIN_THREAD_MAX_CHARS,
  DIFF_MAX_PREVIEW_ROWS,
  DIFF_MAX_SEGMENTS,
  diffSourcesForToolCall,
  getDiffDetailsSync,
  requestToolDiffDetails,
  statsForToolCall,
  type DiffDetails,
  type ToolDiffDetails,
} from '@/lib/agent-actions/diffStats';
import { extractDisplayParam } from '@/lib/agent-actions/actionPresentation';
import { SUPPORTED_IMAGE_EXTS, extractExt } from '@/lib/fileTypes';
import { toLocalFileUrl, resolveToolFilePath } from '@/lib/localPathResolver';
import { isBrowserOpenablePath } from '../../../shared/browserOpenableExts';
import { isGhostCallToolName, isValidGhostId } from '../../../shared/ghost';
import {
  createPluginLogicalIdentity,
  findInstalledGhostByIdentity,
  findInstalledGhostByInstanceId,
  resolveInstalledGhost,
} from '../../../shared/pluginIdentity';
import { isValidPluginNamespace } from '@cindy/plugin-protocol';
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
import { toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { rewriteToRemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { useChatSessionFile } from './ChatSessionFileContext';
import { renderPluginUiBody, type PluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { isRemoteFileOrigin } from '@/lib/sessionFileOrigin';
import { ToolActivityButton, ToolActivityDetails, WorkStepSheen } from './ToolActivityRow';
import { ImageGalleryContext, ImageGalleryScopeContext } from './ImageGalleryContext';
import { AttachmentCollectionContext } from './AttachmentCollectionContext';
import { ImageLightbox } from './ImageLightbox';
import { TextLightbox } from './lazyPreviewLightboxes';
import { ToolPayloadLightbox, type ToolPayloadMode } from './ToolPayloadLightbox';
import { useFilePreviewLightbox } from './FilePreviewLightboxHost';
import { useFileChipContextMenu } from './useFileChipContextMenu';
import { activateInlineLinkFromKeyboard } from './linkInteraction';
import {
  formatToolResultCompactionBytes,
  parseToolResultCompactionMarker,
} from '@cindy/maker-shared/tool-result-compaction';

const FILE_PATH_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'Read', 'edit', 'write', 'read']);

function readPreviewPath(descriptor: ToolUseDescriptor, message: ChatMessage): string | undefined {
  if (descriptor.kind !== 'file' || descriptor.action !== 'read' || !descriptor.filePath) return;
  if (message.mcpToolName || descriptor.toolName === 'ls') return;
  if (message.acp?.kind === 'read' || descriptor.toolName === 'Read' || descriptor.toolName === 'read') {
    return descriptor.filePath;
  }
}

export type ToolMediaKind = 'image' | 'video' | 'audio';

export interface ToolMediaModelFileCindy {
  provider: 'cindy';
  url: string;
  format: string;
}

export type ToolMediaModelFile = ToolMediaModelFileCindy;

export interface ToolAudioTrack {
  kind: 'music' | 'sound_effect';
  audioUrl: string;
  coverUrl?: string;
  title: string;
  tags: string;
  lyrics: string;
  durationSeconds: number;
  sunoId?: string;
}

export interface ToolMediaItem {
  kind: ToolMediaKind;
  url: string;
  modelFile?: ToolMediaModelFile;
  audioTrack?: ToolAudioTrack;
  audioInCard?: boolean;
  imageInCard?: boolean;
}

function parseModelFiles(raw: unknown): ToolMediaModelFile[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolMediaModelFile[] = [];
  for (const m of raw) {
    if (typeof m !== 'object' || m === null) continue;
    const mo = m as Record<string, unknown>;
    if (mo.provider === 'cindy') {
      const url = typeof mo.url === 'string' ? mo.url : null;
      if (!url?.startsWith('cindy-media://')) continue;
      if (!url.toLowerCase().endsWith('.glb')) continue;
      const format = typeof mo.format === 'string' && mo.format ? mo.format : 'GLB';
      out.push({ provider: 'cindy', url, format });
    }
  }
  return out;
}

function parseAudioTracks(raw: unknown): ToolAudioTrack[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolAudioTrack[] = [];
  for (const t of raw) {
    if (typeof t !== 'object' || t === null) continue;
    const obj = t as Record<string, unknown>;
    const audioUrl = typeof obj.xdt_audio_url === 'string' ? obj.xdt_audio_url : null;
    if (!audioUrl || !isToolAudioUrl(audioUrl)) continue;
    const coverUrl =
      typeof obj.cover_url === 'string' &&
      (obj.cover_url.startsWith('xdt-image://') || obj.cover_url.startsWith('cindy-media://'))
        ? obj.cover_url
        : undefined;
    const kind: 'music' | 'sound_effect' = obj.kind === 'sound_effect' ? 'sound_effect' : 'music';
    out.push({
      kind,
      audioUrl,
      ...(coverUrl ? { coverUrl } : {}),
      title: typeof obj.title === 'string' ? obj.title : '',
      tags: typeof obj.tags === 'string' ? obj.tags : '',
      lyrics: typeof obj.lyrics === 'string' ? obj.lyrics : '',
      durationSeconds: typeof obj.duration_seconds === 'number' ? obj.duration_seconds : 0,
      ...(typeof obj.suno_id === 'string' && obj.suno_id ? { sunoId: obj.suno_id } : {}),
    });
  }
  return out;
}

function isToolImageUrl(url: string): boolean {
  return url.startsWith('xdt-image://') || url.startsWith('cindy-media://');
}

function isToolVideoUrl(url: string): boolean {
  return url.startsWith('xdt-video://') || url.startsWith('cindy-media://');
}

function isToolAudioUrl(url: string): boolean {
  return url.startsWith('xdt-audio://') || url.startsWith('cindy-media://');
}

export function extractGhostCardId(toolResult: string): string | null {
  return getToolResultMetadata(toolResult).cardId;
}

export function extractAnchorCardId(toolResult: string): string | null {
  return getToolResultMetadata(toolResult).anchorId;
}

export const GeneratedImagesShownOutsideContext = createContext(false);

export function extractToolResultMedia(toolResult: string): ToolMediaItem[] {
  return getToolResultMetadata(toolResult).media.slice();
}

interface ToolResultMetadata {
  cardId: string | null;
  anchorId: string | null;
  media: ToolMediaItem[];
}

const EMPTY_TOOL_METADATA: ToolResultMetadata = { cardId: null, anchorId: null, media: [] };
const TOOL_METADATA_MAX_ENTRIES = 128;
const TOOL_METADATA_MAX_CHARACTERS = 4 * 1024 * 1024;
const toolMetadataCache = new Map<string, ToolResultMetadata>();
let toolMetadataCharacters = 0;
let toolMetadataOwner = getDataOwnerGeneration();

function getToolResultMetadata(toolResult: string): ToolResultMetadata {
  const owner = getDataOwnerGeneration();
  if (owner !== toolMetadataOwner) {
    toolMetadataCache.clear();
    toolMetadataCharacters = 0;
    toolMetadataOwner = owner;
  }
  if (!toolResult || typeof toolResult !== 'string') return EMPTY_TOOL_METADATA;
  if (!toolResult.includes('xdt_')) return EMPTY_TOOL_METADATA;
  const cached = toolMetadataCache.get(toolResult);
  if (cached) {
    toolMetadataCache.delete(toolResult);
    toolMetadataCache.set(toolResult, cached);
    return cached;
  }
  let metadata = EMPTY_TOOL_METADATA;
  if (/xdt_(?:card_id|anchor_card_id|image_url|video_url|audio_url)/.test(toolResult)) {
    try {
      const parsed = JSON.parse(toolResult) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object') {
        metadata = {
          cardId: toolResult.includes('xdt_card_id') && typeof parsed.xdt_card_id === 'string' && parsed.xdt_card_id.length > 0
            ? parsed.xdt_card_id : null,
          anchorId: toolResult.includes('xdt_anchor_card_id') && typeof parsed.xdt_anchor_card_id === 'string' && parsed.xdt_anchor_card_id.length > 0
            ? parsed.xdt_anchor_card_id : null,
          media: extractParsedToolResultMedia(toolResult, parsed),
        };
      }
    } catch {
    }
  }
  if (toolResult.length <= TOOL_METADATA_MAX_CHARACTERS) {
    toolMetadataCache.set(toolResult, metadata);
    toolMetadataCharacters += toolResult.length;
    while (toolMetadataCache.size > TOOL_METADATA_MAX_ENTRIES || toolMetadataCharacters > TOOL_METADATA_MAX_CHARACTERS) {
      const oldest = toolMetadataCache.keys().next().value!;
      toolMetadataCache.delete(oldest);
      toolMetadataCharacters -= oldest.length;
    }
  }
  return metadata;
}

function extractParsedToolResultMedia(toolResult: string, parsed: Record<string, unknown>): ToolMediaItem[] {
  if (!toolResult || typeof toolResult !== 'string') return [];
  if (
    !toolResult.includes('xdt_image_url') &&
    !toolResult.includes('xdt_video_url') &&
    !toolResult.includes('xdt_audio_url')
  ) {
    return [];
  }
  try {
    if (parsed._xdt_render_image === false) return [];
    const modelFiles = parseModelFiles(parsed._xdt_model_files);
    let imageIdx = 0;
    const nextModelFile = (): ToolMediaModelFile | undefined => {
      const m = modelFiles[imageIdx];
      imageIdx += 1;
      return m;
    };
    const items: ToolMediaItem[] = [];
    const imagesInCard = parsed.xdt_images_in_card === true;
    if (typeof parsed.xdt_image_url === 'string' && isToolImageUrl(parsed.xdt_image_url)) {
      const modelFile = nextModelFile();
      items.push({
        kind: 'image',
        url: parsed.xdt_image_url,
        ...(modelFile ? { modelFile } : {}),
        ...(imagesInCard ? { imageInCard: true } : {}),
      });
    }
    if (Array.isArray(parsed.xdt_image_urls)) {
      for (const u of parsed.xdt_image_urls) {
        if (typeof u === 'string' && isToolImageUrl(u)) {
          const modelFile = nextModelFile();
          items.push({
            kind: 'image',
            url: u,
            ...(modelFile ? { modelFile } : {}),
            ...(imagesInCard ? { imageInCard: true } : {}),
          });
        }
      }
    }
    if (typeof parsed.xdt_video_url === 'string' && isToolVideoUrl(parsed.xdt_video_url)) {
      items.push({
        kind: 'video',
        url: parsed.xdt_video_url,
      });
    }
    if (Array.isArray(parsed.xdt_video_urls)) {
      for (const u of parsed.xdt_video_urls) {
        if (typeof u === 'string' && isToolVideoUrl(u)) {
          items.push({
            kind: 'video',
            url: u,
          });
        }
      }
    }
    const audioInCard = parsed.xdt_audio_in_card === true;
    const audioTracks = parseAudioTracks(parsed.xdt_audio_tracks ?? parsed._xdt_audio_tracks);
    if (audioTracks.length > 0) {
      for (const t of audioTracks) {
        items.push({
          kind: 'audio',
          url: t.audioUrl,
          audioTrack: t,
          ...(audioInCard ? { audioInCard: true } : {}),
        });
      }
    } else if (Array.isArray(parsed.xdt_audio_urls)) {
      for (const u of parsed.xdt_audio_urls) {
        if (typeof u === 'string' && isToolAudioUrl(u)) {
          items.push({
            kind: 'audio',
            url: u,
            ...(audioInCard ? { audioInCard: true } : {}),
            audioTrack: {
              kind: 'music',
              audioUrl: u,
              title: '',
              tags: '',
              lyrics: '',
              durationSeconds: 0,
            },
          });
        }
      }
    }
    const seen = new Set<string>();
    return items.filter((it) => {
      if (seen.has(it.url)) return false;
      seen.add(it.url);
      return true;
    });
  } catch {
  }
  return [];
}

export function extractToolResultImageUrls(toolResult: string): string[] {
  return extractToolResultMedia(toolResult)
    .filter((m) => m.kind === 'image')
    .map((m) => m.url);
}

export function humanizeDocumentToolResult(toolName: string, toolResult: string): string | null {
  const normalized = toolName.replace(/^mcp__/, 'mcp:').replace(/__/g, ':');
  const documentTool = normalized.split(':').at(-1) ?? normalized;
  if (!/^(make_docx|make_pptx|make_xlsx|render_pdf|read_sheet|inspect_pdf)$/.test(documentTool)) {
    return null;
  }
  try {
    const parsed = JSON.parse(toolResult) as {
      ok?: unknown;
      data?: { hint?: unknown; message?: unknown };
    };
    if (parsed.ok !== false) return null;
    if (typeof parsed.data?.hint === 'string' && parsed.data.hint.trim()) {
      return parsed.data.hint.trim();
    }
    if (typeof parsed.data?.message === 'string' && parsed.data.message.trim()) {
      return parsed.data.message.trim();
    }
  } catch {
    return null;
  }
  return null;
}

function commandDisplayText(inp: Record<string, unknown>): string {
  if (typeof inp.displayCommand === 'string') return inp.displayCommand;
  if (typeof inp.command !== 'string') return '';
  return normalizeDisplayCommand(inp.command) ?? inp.command;
}

function formatCollabInlineInput(
  descriptor: Extract<ToolUseDescriptor, { kind: 'collab' }>,
  inp: Record<string, unknown> | null,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const lines: string[] = [];
  if (descriptor.targets?.length) {
    lines.push(t('chat.agentActionRow.collab.targets', { targets: descriptor.targets.join(', ') }));
  } else if (descriptor.targetCount && descriptor.targetCount > 0) {
    lines.push(t('chat.agentActionRow.collab.targetCount', { count: descriptor.targetCount }));
  }
  const rawPrompt = typeof inp?.prompt === 'string' && inp.prompt.trim()
    ? inp.prompt.trim()
    : typeof inp?.message === 'string' && inp.message.trim()
      ? inp.message.trim()
      : descriptor.prompt;
  if (rawPrompt) {
    lines.push(t('chat.agentActionRow.collab.prompt', { prompt: rawPrompt }));
  }
  if (typeof inp?.model === 'string' && inp.model.trim()) {
    lines.push(t('chat.agentActionRow.collab.model', { model: inp.model.trim() }));
  }
  return lines.join('\n');
}

function humanizeCollabToolResult(
  toolResult: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | null {
  return formatCollabToolResultText(toolResult, (state) => {
    if (state === 'completed') return t('chat.agentActionRow.status.done');
    if (state === 'failed') return t('chat.agentActionRow.status.failed');
    if (state === 'running') return t('chat.agentActionRow.status.running');
    return t('chat.agentTask.status.stopped');
  });
}

function formatInlineInput(toolName: string, inp: Record<string, unknown> | null): string {
  if (!inp) return '';
  switch (toolName) {
    case 'Bash':
    case 'bash':
    case 'exec': {
      const cmd = commandDisplayText(inp);
      const cwd = typeof inp.cwd === 'string' && inp.cwd ? `cwd: ${inp.cwd}` : '';
      return cwd ? `${cmd}\n${cwd}` : cmd;
    }
    case 'Grep':
    case 'grep': {
      const pattern = typeof inp.pattern === 'string' ? inp.pattern : '';
      const path = typeof inp.path === 'string' ? inp.path : '';
      const glob = typeof inp.glob === 'string' ? inp.glob : '';
      const type = typeof inp.type === 'string' ? inp.type : '';
      const output_mode = typeof inp.output_mode === 'string' ? inp.output_mode : '';
      return [
        `pattern: ${pattern}`,
        path && `path: ${path}`,
        glob && `glob: ${glob}`,
        type && `type: ${type}`,
        output_mode && `output_mode: ${output_mode}`,
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'Glob':
    case 'find': {
      const pattern = typeof inp.pattern === 'string' ? inp.pattern : '';
      const path = typeof inp.path === 'string' ? inp.path : '';
      return path ? `${pattern}\nin: ${path}` : pattern;
    }
    case 'ls': {
      const path = typeof inp.path === 'string' ? inp.path : '';
      return path;
    }
    case 'WebFetch': {
      const url = typeof inp.url === 'string' ? inp.url : '';
      const prompt = typeof inp.prompt === 'string' ? inp.prompt : '';
      return prompt ? `${url}\n---\n${prompt}` : url;
    }
    case 'WebSearch': {
      const query = typeof inp.query === 'string' ? inp.query : '';
      return query;
    }
    case 'sleep': {
      const durationMs = inp.durationMs ?? inp.duration_ms;
      return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
        ? formatWaitDuration(durationMs)
        : '';
    }
    default:
      try {
        return JSON.stringify(inp, null, 2);
      } catch {
        return String(inp);
      }
  }
}

type FileChangeDescriptor = Extract<ToolUseDescriptor, { kind: 'fileChange' }>;

function acpEditPayload(
  descriptor: ToolUseDescriptor,
  message: ChatMessage,
  sessionId: string,
  rawDiff: string | undefined,
): ToolPayloadMode | null {
  if (message.acp?.kind !== 'edit' || !message.toolUseId || message.payloadCompacted ||
      descriptor.kind !== 'file' || descriptor.action !== 'edit') return null;
  const { filePath } = descriptor;
  if (!filePath || /[\r\n]/.test(filePath) || !rawDiff || rawDiff.length > DIFF_MAIN_THREAD_MAX_CHARS ||
      !rawDiff.startsWith(`Index: ${filePath}\n`) || isToolResultFailureLike(descriptor, rawDiff)) return null;
  const lines = rawDiff.split('\n');
  if (lines.length > DIFF_MAX_PREVIEW_ROWS ||
      lines.some((line) => line.startsWith('\\') && line !== '\\ No newline at end of file')) return null;

  const [call, result, duplicate] = makerChatStore.getSnapshot(sessionId).messages
    .filter((row) => row.toolUseId === message.toolUseId);
  if (duplicate || call?.role !== 'tool_use' || call.clientId !== message.clientId ||
      result?.role !== 'tool_result' || result.payloadCompacted || result.remoteContentTruncated ||
      result.errorReason || result.content !== rawDiff) return null;

  try {
    const [patch, extra] = parsePatch(rawDiff);
    if (!patch || extra || patch.oldFileName !== filePath || patch.newFileName !== filePath ||
        !patch.hunks.some((hunk) => hunk.lines.some((line) => /^[+-]/.test(line))) ||
        formatPatch({ ...patch, oldHeader: undefined, newHeader: undefined }) !== rawDiff) return null;
  } catch {
    return null;
  }
  return { kind: 'diff', files: [{ key: filePath, filePath, diffs: [{ key: 'acp:0', rawDiff }] }] };
}

function buildDiffPayload(
  descriptor: ToolUseDescriptor,
  inp: Record<string, unknown> | null,
  analysis?: ToolDiffDetails | null,
): ToolPayloadMode | null {
  const detailByKey = new Map(analysis?.segments.map((segment) => [segment.key, segment.details]));
  if (descriptor.kind === 'fileChange') {
    return {
      kind: 'diff',
      files: descriptor.changes.map((change, index) => ({
        key: `${change.path}:${change.movePath ?? ''}:${index}`,
        filePath: change.movePath ?? change.path,
        diffs: change.diff.trim() ? [{ key: `file-change:${index}`, rawDiff: change.diff }] : [],
      })),
    };
  }
  if (descriptor.kind !== 'file' || descriptor.action === 'read' || !inp) return null;

  const { filePath, toolName } = descriptor;
  if (toolName === 'Edit') {
    const o = typeof inp.old_string === 'string' ? inp.old_string : '';
    const n = typeof inp.new_string === 'string' ? inp.new_string : '';
    return {
      kind: 'diff',
      files: [
        {
          key: filePath,
          filePath,
          diffs: [
            { key: 'edit:0', oldString: o, newString: n, analysis: detailByKey.get('edit:0') },
          ],
        },
      ],
    };
  }
  if (toolName === 'Write' || toolName === 'write') {
    const c = typeof inp.content === 'string' ? inp.content : '';
    return {
      kind: 'diff',
      files: [
        {
          key: filePath,
          filePath,
          diffs: [
            { key: 'write:0', oldString: '', newString: c, analysis: detailByKey.get('write:0') },
          ],
        },
      ],
    };
  }
  if (toolName === 'edit') {
    const allEdits = piEditReplacements(inp);
    const visibleEdits = allEdits.slice(0, DIFF_MAX_SEGMENTS);
    return {
      kind: 'diff',
      files: [
        {
          key: filePath,
          filePath,
          diffs: visibleEdits.map((edit, index) => ({
            key: `edit:${index}`,
            oldString: edit.oldText,
            newString: edit.newText,
            analysis: detailByKey.get(`edit:${index}`),
          })),
          ...(allEdits.length > visibleEdits.length
            ? {
                copyDiffs: allEdits.map((edit, index) => ({
                  key: `edit:${index}`,
                  oldString: edit.oldText,
                  newString: edit.newText,
                })),
                omittedDiffCount: allEdits.length - visibleEdits.length,
              }
            : {}),
        },
      ],
    };
  }
  if (toolName === 'MultiEdit') {
    const allEdits = Array.isArray(inp.edits) ? inp.edits : [];
    const edits = allEdits.slice(0, DIFF_MAX_SEGMENTS);
    return {
      kind: 'diff',
      files: [
        {
          key: filePath,
          filePath,
          diffs: edits.map((e, index) => {
            const er = e as Record<string, unknown> | null;
            const o = er && typeof er.old_string === 'string' ? er.old_string : '';
            const n = er && typeof er.new_string === 'string' ? er.new_string : '';
            return {
              key: `edit:${index}`,
              oldString: String(o),
              newString: String(n),
              analysis: detailByKey.get(`edit:${index}`),
            };
          }),
          ...(allEdits.length > edits.length
            ? {
                copyDiffs: allEdits.map((e, index) => {
                  const er = e as Record<string, unknown> | null;
                  const o = er && typeof er.old_string === 'string' ? er.old_string : '';
                  const n = er && typeof er.new_string === 'string' ? er.new_string : '';
                  return { key: `edit:${index}`, oldString: String(o), newString: String(n) };
                }),
                omittedDiffCount: allEdits.length - edits.length,
              }
            : {}),
        },
      ],
    };
  }
  return null;
}

export interface AgentActionRowProps {
  pluginUi: PluginUiMessageCandidates;
  message: ChatMessage;
  toolResult?: string;
  showRawCommand?: boolean;
  intentOverride?: CommandIntent;
  status?: 'running' | 'done';
  timelineState?: WorkStepState;
  timelineLive?: boolean;
  repeatCount?: number;
  descriptorOverride?: ToolUseDescriptor;
  onActivateOverride?: () => void;
}

type LightboxState =
  | { kind: 'none' }
  | { kind: 'file'; path: string; name: string }
  | { kind: 'image'; src: string }
  | { kind: 'payload'; payload: ToolPayloadMode };

function fileChangeVerbKey(descriptor: FileChangeDescriptor): string {
  if (descriptor.changes.length !== 1) return 'chat.agentActionRow.verb.updated';
  switch (descriptor.changes[0].action) {
    case 'add':
      return 'chat.agentActionRow.verb.created';
    case 'delete':
      return 'chat.agentActionRow.fileChange.deleted';
    case 'move':
      return 'chat.agentActionRow.fileChange.renamed';
    case 'update':
      return 'chat.agentActionRow.verb.edited';
    default:
      return 'chat.agentActionRow.verb.updated';
  }
}

function isImagePath(filePath: string): boolean {
  const ext = extractExt(filePath).toLowerCase();
  return ext !== '' && SUPPORTED_IMAGE_EXTS.has(ext);
}

export function AgentActionRow({
  pluginUi,
  message,
  toolResult,
  showRawCommand = false,
  intentOverride,
  status = 'done',
  timelineState,
  timelineLive = false,
  repeatCount,
  descriptorOverride,
  onActivateOverride,
}: AgentActionRowProps) {
  const { t } = useTranslation();
  const resultUnconfirmed = message.piToolResultUnconfirmed === true && toolResult === undefined;
  const generatedImagesShownOutside = useContext(GeneratedImagesShownOutsideContext);
  const processMedia = useMemo(() => {
    const media = toolStepPreviewMedia(message.toolName, toolResult);
    if (!generatedImagesShownOutside) return media;
    const shownOutside = new Set(generatedImageStepImages(message.toolName, toolResult).map((image) => image.url));
    return shownOutside.size ? media.filter((item) => !shownOutside.has(item.url)) : media;
  }, [toolResult, generatedImagesShownOutside, message.toolName]);
  const resultText = readToolProcessText(toolResult);
  const compactedToolResult = parseToolResultCompactionMarker(resultText);
  const displayedToolResult = compactedToolResult
    ? t('chat.toolResultCompacted', {
        size: formatToolResultCompactionBytes(compactedToolResult.originalBytes),
      })
    : resultText;
  const fileCtx = useChatSessionFile();
  const toolName = message.toolName ?? '';
  const inp = (message.toolInput as Record<string, unknown> | null) ?? null;

  const localPlugin = localCallInput(toolName,inp,message.mcpToolName);
  const installedGhosts = useInstalledGhosts();
  const ghostInfo = useMemo(() => {
    if (!isGhostCallToolName(toolName) || !inp) return null;
    const gid = typeof inp.ghost_id === 'string' ? inp.ghost_id : '';
    const namespace = inp.namespace;
    const identity = isValidGhostId(gid) &&
      (namespace === null || (typeof namespace === 'string' && isValidPluginNamespace(namespace)))
      ? createPluginLogicalIdentity(namespace, gid)
      : null;
    const bareIdResult = namespace === undefined && isValidGhostId(gid)
      ? resolveInstalledGhost(installedGhosts, gid)
      : null;
    const hit = identity
      ? findInstalledGhostByIdentity(installedGhosts, identity)
      : bareIdResult?.status === 'unique'
        ? bareIdResult.ghost
        : namespace === undefined && !isValidGhostId(gid)
          ? findInstalledGhostByInstanceId(installedGhosts, gid)
          : undefined;
    return {
      name: hit?.manifest.name ?? (gid || 'ghost'),
      tool: typeof inp.tool === 'string' ? inp.tool : '',
    };
  }, [toolName, inp, installedGhosts]);

  const descriptor = useMemo(() => {
    if (descriptorOverride) return descriptorOverride;
    const resolved = describeToolUse(toolName, inp, { acp: message.acp });
    if (!intentOverride || resolved.kind !== 'command' || resolved.description) return resolved;
    return { ...resolved, intent: intentOverride };
  }, [toolName, inp, message.acp, intentOverride, descriptorOverride]);
  const isFileChange = descriptor.kind === 'fileChange';
  const hideVerb = descriptor.kind === 'command' && !!descriptor.description;
  const intentAction =
    descriptor.kind === 'command' && !descriptor.description
      ? descriptor.intent?.action
      : undefined;
  const isRawCommandFallback =
    descriptor.kind === 'command' &&
    !descriptor.description &&
    !descriptor.intent &&
    showRawCommand;
  const collabVerb = descriptor.kind === 'collab' ? verbLabelKeyForCollab(descriptor) : null;
  const verbLabel = collabVerb
    ? collabVerb.count !== undefined
      ? t(collabVerb.key, { count: collabVerb.count })
      : t(collabVerb.key)
    : t(
        intentAction
          ? verbLabelKeyForIntent(intentAction)
          : descriptor.kind === 'wait'
            ? 'chat.agentActionRow.verb.waited'
            : isRawCommandFallback
              ? 'chat.agentActionRow.verb.ranCommand'
              : isFileChange
                ? fileChangeVerbKey(descriptor)
                : verbLabelKeyForRow(verbForTool(toolName, descriptor.kind === 'file' ? descriptor.action : descriptor.kind)),
      );
  const rowVerbLabel = ghostInfo ? t('chat.ghostCall.verb') : verbLabel;
  const displayParam = useMemo(
    () => extractDisplayParam(descriptor, { hideRawCommandFallback: showRawCommand }),
    [descriptor, showRawCommand],
  );
  const fileChangeCountText =
    isFileChange && descriptor.changes.length > 1
      ? t('chat.agentActionRow.fileChange.files', { count: descriptor.changes.length })
      : null;
  const rawCommand =
    showRawCommand &&
    descriptor.kind === 'command' &&
    !descriptor.description &&
    !descriptor.intent &&
    descriptor.command
      ? descriptor.command
      : null;
  const userFacingToolResult = displayedToolResult
    ? descriptor.kind === 'collab'
      ? humanizeCollabToolResult(displayedToolResult, t)
      : (humanizeDocumentToolResult(toolName, displayedToolResult) ?? displayedToolResult)
    : null;
  const diffSources = useMemo(() => diffSourcesForToolCall(toolName, inp), [toolName, inp]);
  const syncDiff = useMemo<ToolDiffDetails | null>(() => {
    if (!diffSources || diffSources.truncated) return null;
    const totalChars = diffSources.segments.reduce(
      (total, segment) => total + segment.oldString.length + segment.newString.length,
      0,
    );
    if (totalChars > DIFF_MAIN_THREAD_MAX_CHARS) return null;
    const segments = diffSources.segments.map((segment) => ({
      key: segment.key,
      details: getDiffDetailsSync(segment.oldString, segment.newString),
    }));
    if (segments.some((segment) => !segment.details)) return null;
    const resolvedSegments = segments as Array<{ key: string; details: DiffDetails }>;
    return {
      stats: segments.reduce(
        (total, segment) => ({
          add: total.add + (segment.details?.stats.add ?? 0),
          del: total.del + (segment.details?.stats.del ?? 0),
        }),
        { add: 0, del: 0 },
      ),
      segments: resolvedSegments,
      truncated: false,
    };
  }, [diffSources]);
  const initialStats = useMemo(
    () => syncDiff?.stats ?? statsForToolCall(toolName, inp),
    [inp, syncDiff, toolName],
  );
  const [asyncDiff, setAsyncDiff] = useState<ToolDiffDetails | null>(null);

  useEffect(() => {
    let active = true;
    if (!diffSources || syncDiff || initialStats !== null) {
      setAsyncDiff(null);
      return () => {
        active = false;
      };
    }
    void requestToolDiffDetails(toolName, inp).then((result) => {
      if (active) setAsyncDiff(result);
    });
    return () => {
      active = false;
    };
  }, [diffSources, initialStats, inp, syncDiff, toolName]);
  const stats = asyncDiff?.truncated ? null : (asyncDiff?.stats ?? initialStats);
  const isFilePathTool = descriptor.kind === 'file' && descriptor.action !== 'read' && FILE_PATH_TOOLS.has(toolName);
  const filePath = descriptor.kind === 'file' ? descriptor.filePath : '';
  const singleFileChange =
    isFileChange && descriptor.changes.length === 1 ? descriptor.changes[0] : null;
  const chipFilePath = filePath || singleFileChange?.movePath || singleFileChange?.path || '';
  const [expanded, setExpanded] = useState(false);
  const previewPath = readPreviewPath(descriptor, message);
  const hasResultToggle = message.acp?.kind === 'read' && !!previewPath && !!userFacingToolResult && !onActivateOverride;
  const showFileFailure = timelineState === 'error' && !message.acp &&
    (toolName === 'Edit' || toolName === 'Write') && !!userFacingToolResult?.trim();
  const isInlineExpand = expanded || showFileFailure || (!previewPath && !isFilePathTool && !isFileChange);

  const [lightbox, setLightbox] = useState<LightboxState>({ kind: 'none' });
  const triggerRef = useRef<HTMLElement | null>(null);
  const fileChipRef = useRef<HTMLSpanElement | null>(null);
  const previewHost = useFilePreviewLightbox();
  const images = useContext(ImageGalleryContext);
  const scope = useContext(ImageGalleryScopeContext);
  const attachments = useContext(AttachmentCollectionContext);

  const onActivate = async (anchor: HTMLElement, showResult = false) => {
    if (onActivateOverride) {
      onActivateOverride();
      return;
    }
    if (expanded && (showResult || !hasResultToggle)) {
      setExpanded(false);
      return;
    }
    let activeMessage = message;
    let activeResult = toolResult;
    let activeInput = inp;
    let activeDescriptor = descriptor;
    if (
      fileCtx.sessionId &&
      makerChatStore.hasCompactedToolPayload(fileCtx.sessionId, message.clientId, message.toolUseId)
    ) {
      const hydrated = await makerChatStore.hydrateCompactedMessage(
        fileCtx.sessionId,
        message.clientId,
        message.toolUseId,
      );
      if (hydrated.toolResult) activeResult = hydrated.toolResult.content;
      if (hydrated.toolUse && hydrated.toolUse.toolInput !== undefined) {
        activeMessage = hydrated.toolUse;
        activeInput = (hydrated.toolUse.toolInput as Record<string, unknown> | null) ?? null;
        if (!descriptorOverride) {
          const resolved = describeToolUse(toolName, activeInput, hydrated.toolUse);
          activeDescriptor =
            intentOverride && resolved.kind === 'command' && !resolved.description
              ? { ...resolved, intent: intentOverride }
              : resolved;
        }
      }
    }
    if (showResult || showFileFailure) {
      setExpanded(true);
      return;
    }
    const diffPayload = buildDiffPayload(activeDescriptor, activeInput, asyncDiff ?? syncDiff) ?? (
      status === 'done' && (!timelineState || timelineState === 'completed') &&
      fileCtx.localConfirmed && fileCtx.origin.kind === 'local' && fileCtx.sessionId
        ? acpEditPayload(activeDescriptor, activeMessage, fileCtx.sessionId, activeResult)
        : null
    );
    if (diffPayload) {
      triggerRef.current = anchor;
      if (previewHost) {
        previewHost.open({
          kind: 'diff',
          sessionId: fileCtx.sessionId,
          payload: diffPayload,
          triggerRef,
        });
      } else {
        setLightbox({ kind: 'payload', payload: diffPayload });
      }
      return;
    }
    const activePath = readPreviewPath(activeDescriptor, activeMessage);
    if (activePath) {
      triggerRef.current = anchor;
      const absPath = resolveToolFilePath(activePath, fileCtx.workingDir);
      if (isImagePath(absPath)) {
        const src = rewriteToRemoteMediaOrigin(
          toLocalFileUrl(absPath),
          toRemoteMediaOrigin(fileCtx.origin, fileCtx.workingDir),
        );
        if (previewHost) {
          previewHost.open({ kind: 'image', sessionId: fileCtx.sessionId, src, images, scope, attachments, file: fileCtx });
        } else {
          setLightbox({ kind: 'image', src });
        }
      } else {
        if (!(await shouldOpenTextLightboxForOrigin(fileCtx, absPath))) return;
        if (previewHost) {
          previewHost.open({
            kind: 'document',
            sessionId: fileCtx.sessionId,
            filePath: absPath,
            fileName: basename(absPath),
            triggerRef,
          });
        } else {
          setLightbox({ kind: 'file', path: absPath, name: basename(absPath) });
        }
      }
      return;
    }
    setExpanded(true);
  };

  const closeLightbox = () => setLightbox({ kind: 'none' });

  const inlineInputText = useMemo(
    () =>
      isInlineExpand && !showFileFailure
        ? descriptor.kind === 'collab'
          ? formatCollabInlineInput(descriptor, inp, t)
          : formatInlineInput(toolName, inp)
        : '',
    [isInlineExpand, showFileFailure, descriptor, toolName, inp, t],
  );

  const chipAbsolutePath = resolveToolFilePath(chipFilePath, fileCtx.workingDir);
  const fileChipMenu = useFileChipContextMenu({
    fileName: chipFilePath,
    getAbsPath: () => chipAbsolutePath,
    location: chipAbsolutePath ? { absPath: chipAbsolutePath } : undefined,
    canOpenInBrowser: isBrowserOpenablePath(chipFilePath),
  });

  const renderDisplayCell = (copy: boolean) => {
    const text = (value: string) => copy ? { 'data-sheen-text': value } : { children: value };
    if (ghostInfo) {
      return (
        <span className="work-step-label truncate text-14 font-medium text-[var(--msg-tool-card-chevron)]"
          {...text(`「${ghostInfo.name}」· ${ghostInfo.tool}`)} />
      );
    }
    if (fileChangeCountText) {
      return (
        <span className="work-step-label min-w-0 truncate text-14 font-medium text-[var(--msg-tool-card-chevron)]"
          {...text(fileChangeCountText)} />
      );
    }
    if (!displayParam) return null;
    if (chipFilePath) {
      return (
        <span
          ref={copy ? undefined : fileChipRef}
          data-agent-action-file-chip={copy ? undefined : 'true'}
          className={cn(
            'inline-flex items-center gap-0.5 px-1 py-[0.5px]',
            'rounded-[4px] border',
            'bg-[var(--chat-input-chip-bg)]',
            'border-[var(--chat-input-chip-border)]',
            'text-[var(--chat-input-chip-text)]',
            'font-mono text-13 leading-[1.385] whitespace-nowrap',
            'cursor-pointer transition-colors',
            'group-hover:bg-[var(--cmd-palette-item-hover)]',
            'min-w-0 max-w-full',
          )}
        >
          <FileTypeIcon name={chipFilePath} size={12} className="shrink-0 text-[var(--chat-input-chip-icon)]" />
          <span className="truncate" {...text(displayParam.text)} />
        </span>
      );
    }
    return (
      <span
        className="work-step-label text-14 font-medium text-[var(--msg-tool-card-chevron)] truncate min-w-0 cursor-pointer"
        title={copy ? undefined : displayParam.fullTitle ?? displayParam.text}
        {...text(displayParam.text)}
      />
    );
  };
  const renderVerbCell = (copy: boolean) => !hideVerb && (
    <span className="work-step-label text-14 text-[var(--msg-tool-card-chevron)] shrink-0"
      {...(copy ? { 'data-sheen-text': rowVerbLabel } : { children: rowVerbLabel })} />
  );
  const rowText = timelineState ? (
    <span className="work-step-text">
      {renderVerbCell(false)}
      {renderDisplayCell(false)}
      {timelineLive && <WorkStepSheen>{renderVerbCell(true)}{renderDisplayCell(true)}</WorkStepSheen>}
    </span>
  ) : (
    <>
      {renderVerbCell(false)}
      {renderDisplayCell(false)}
    </>
  );

  const onRowContextMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (!chipFilePath) return;
    if (!(e.target instanceof Element)) return;
    if (!e.target.closest('[data-agent-action-file-chip="true"]')) return;
    fileChipMenu.onContextMenu(e);
  };

  const onRowKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!chipFilePath) return;
    if (e.key === 'Enter' || e.key === ' ') {
      activateInlineLinkFromKeyboard(e);
      return;
    }
    if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
    e.preventDefault();
    e.stopPropagation();
    const chipRect = fileChipRef.current?.getBoundingClientRect();
    const rowRect = e.currentTarget.getBoundingClientRect();
    const rect = chipRect ?? rowRect;
    fileChipMenu.openAt(rect.left, rect.bottom + 2, e.currentTarget);
  };

  return (
    <div className="flex flex-col" data-message-client-id={message.clientId}>
      <ToolActivityButton
        status={status}
        timelineState={timelineState}
        resultUnconfirmed={resultUnconfirmed}
        chevronExpanded={!hasResultToggle && isInlineExpand && expanded}
        onClick={(e) => {
          const anchor = e.currentTarget;
          if (chipFilePath) fileChipMenu.onActivate(e, () => onActivate(anchor));
          else void onActivate(anchor);
        }}
        onAuxClick={(e) => {
          if (e.button !== 1 || !chipFilePath) return;
          const anchor = e.currentTarget;
          fileChipMenu.onActivate(e, () => onActivate(anchor));
        }}
        onContextMenu={onRowContextMenu}
        onKeyDown={onRowKeyDown}
        aria-expanded={!hasResultToggle && isInlineExpand && !onActivateOverride ? expanded : undefined}
        aria-label={
          ghostInfo
            ? `${rowVerbLabel} ${ghostInfo.name} ${ghostInfo.tool}`
            : displayParam || fileChangeCountText
              ? hideVerb
                ? (displayParam?.text ?? fileChangeCountText ?? '')
                : `${rowVerbLabel} ${displayParam?.text ?? fileChangeCountText ?? ''}`
              : rowVerbLabel
        }
      >
        {rowText}
        {repeatCount && repeatCount > 1 && (
          <span
            data-agent-action-repeat-count={repeatCount}
            className="shrink-0 text-11 leading-[1.454545] tabular-nums text-[var(--text-tertiary)]"
          >
            ×{repeatCount}
          </span>
        )}
        {resultUnconfirmed && (
          <span className="shrink-0 text-13 text-[var(--msg-tool-card-chevron)]" aria-hidden="true">
            {t('chat.agentActionRow.status.resultUnknown')}
          </span>
        )}
        {!timelineState && <span className="flex-1" />}
        {stats && (
          <span className="text-13 font-medium tabular-nums shrink-0 flex gap-1">
            <span className="text-[var(--diff-add-fg)]">+{stats.add}</span>
            <span className="text-[var(--diff-del-fg)]">-{stats.del}</span>
          </span>
        )}
      </ToolActivityButton>
      {hasResultToggle && (
        <button
          type="button"
          aria-expanded={expanded}
          className="self-start ml-[30px] text-12 text-[var(--text-secondary)] hover:underline"
          onClick={event => void onActivate(event.currentTarget, true)}
        >
          {t(expanded ? 'bots.collab.collapseResult' : 'bots.collab.expandResult')}
        </button>
      )}
      {rawCommand && !expanded && (
        <div
          data-agent-action-raw-command="true"
          title={rawCommand}
          className="min-w-0 truncate px-2 pb-0.5 pl-[30px] font-mono text-12 leading-[1.5] text-[var(--msg-tool-card-chevron)]"
        >
          {rawCommand}
        </div>
      )}
      {readFailedImageDelivery(resultText) && <GeneratedImageRetry imageId={readFailedImageDelivery(resultText)!} />}
      {processMedia.length > 0 && (
        <div className="flex min-w-0 flex-col gap-3 py-2 pl-8" data-tool-process-media="true">
          {processMedia.map((media) => media.kind === 'image'
            ? <ChatImageView key={media.url} src={media.url} variant="tool-output" sessionId={fileCtx.sessionId} filename={previewSourceName(media.url, media.kind)} />
            : <ChatVideoView key={media.url} src={media.url} variant="tool-output" sessionId={fileCtx.sessionId} filename={previewSourceName(media.url, media.kind)} />)}
        </div>
      )}
      {chipFilePath ? fileChipMenu.menu : null}

      {expanded && localPlugin && fileCtx.localConfirmed && fileCtx.origin.kind === 'local' && fileCtx.sessionId &&
        <PluginCallDetails key={JSON.stringify([fileCtx.sessionId,message.clientId])} sessionId={fileCtx.sessionId}
          toolUseId={message.toolUseId} input={localPlugin} />}
      {renderPluginUiBody(pluginUi.toolBody ? { position: 'tool.body', sessionId: fileCtx.sessionId, clientId: message.clientId, tool: toolName,
        disabled: isRemoteFileOrigin(fileCtx.origin), plugin: message.sourcePlugin?.pluginId,
        context: () => ({ tool: { clientId: message.clientId, name: toolName, input: message.toolInput, result: toolResult, status } }) } : undefined,
      isInlineExpand && expanded && (
        <ToolActivityDetails input={isPrivateCall(inp) ? null : inlineInputText}
          output={toolResult === PRIVATE_PLUGIN_RESULT || isPrivateCall(inp) ? t('pluginCalls.private') : userFacingToolResult}
          empty={resultUnconfirmed ? t('chat.agentActionRow.status.resultUnknown') : descriptor.kind === 'collab'
            ? t(status === 'running' ? 'chat.agentActionRow.status.running' : 'chat.agentActionRow.status.done')
            : t('chat.agentActionRow.noContent')} />
      ))}

      {lightbox.kind === 'file' && (
        <TextLightbox
          filePath={lightbox.path}
          fileName={lightbox.name}
          triggerRef={triggerRef}
          onClose={closeLightbox}
        />
      )}
      {lightbox.kind === 'image' && <ImageLightbox src={lightbox.src} onClose={closeLightbox} />}
      {lightbox.kind === 'payload' && (
        <ToolPayloadLightbox
          payload={lightbox.payload}
          triggerRef={triggerRef}
          onClose={closeLightbox}
        />
      )}
    </div>
  );
}

function GeneratedImageRetry({ imageId }: { imageId: string }) {
  const { t } = useTranslation();
  const { sessionId, origin } = useChatSessionFile();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return <div className="flex flex-wrap items-center gap-2 py-2 pl-8 text-13 text-muted-foreground">
    <span role="status">{t(failed ? 'chat.imageDelivery.retryFailed' : 'chat.imageDelivery.failed')}</span>
    {sessionId && !(origin.kind === 'device' && isSharedTaskPeer(origin.deviceId)) && <Button variant="secondary" size="sm" disabled={pending} onClick={async () => {
      setPending(true); setFailed(false);
      try {
        if (origin.kind === 'device') await window.electronAPI.deviceLink.invoke(origin.deviceId, 'maker:images:retry', [sessionId, imageId]);
        else await window.electronAPI.maker.input.retryImageDelivery(sessionId, imageId);
      } catch { setFailed(true); } finally { setPending(false); }
    }}>{t(pending ? 'chat.imageDelivery.retrying' : 'chat.imageDelivery.retry')}</Button>}
  </div>;
}
