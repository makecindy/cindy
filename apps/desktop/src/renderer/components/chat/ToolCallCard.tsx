import { FileTypeIcon } from '@/components/ui/file-type-icon';

import {
  CHAT_COMPACT_CODE_CLASS,
  CHAT_CODE_SURFACE_CLASS,
  CHAT_CHEVRON_TRANSITION_CLASS,
  CHAT_FOCUS_CLASS,
  CHAT_COLOR_TRANSITION_CLASS,
} from './chatChrome';
import { useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn, basename } from '@/lib/utils';
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
import { resolveToolFilePath } from '@/lib/localPathResolver';
import { useChatSessionFile } from './ChatSessionFileContext';
import { Collapse } from '@/components/ui/collapse';
import { Tip } from '@/components/ui/tooltip';
import { DiffView } from './DiffView';
import { TextLightbox } from './lazyPreviewLightboxes';
import {
  formatToolResultCompactionBytes,
  parseToolResultCompactionMarker,
} from '@cindy/maker-shared/tool-result-compaction';

const TEXT_LIGHTBOX_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit']);

function extractTextFilePaths(input: unknown): string[] {
  const inp = input as Record<string, unknown> | null;
  if (!inp) return [];
  const fp = inp.file_path;
  if (typeof fp === 'string' && fp) return [fp];
  return [];
}

interface ToolCallCardProps {
  toolName: string;
  toolInput: unknown;
  summary: string;
  toolResult?: string;
}

const KEY_PARAM_MAP: Record<string, string[]> = {
  Read: ['file_path', 'path'],
  Edit: ['file_path'],
  Write: ['file_path'],
  Bash: ['command'],
  Glob: ['pattern'],
  Grep: ['pattern'],
};

export function getToolSummary(toolName: string, input: unknown): string {
  const inp = input as Record<string, unknown> | null;
  if (!inp) return `${toolName}()`;

  const paramKeys = KEY_PARAM_MAP[toolName];
  if (paramKeys) {
    for (const key of paramKeys) {
      if (inp[key]) {
        const val = String(inp[key]);
        const display = val.length > 60 ? val.slice(0, 57) + '...' : val;
        return `${toolName}(${display})`;
      }
    }
  }

  return `${toolName}()`;
}

export function ToolCallCard({ toolName, toolInput, summary, toolResult }: ToolCallCardProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const compactedToolResult = parseToolResultCompactionMarker(toolResult);
  const displayedToolResult = compactedToolResult
    ? t('chat.toolResultCompacted', {
        size: formatToolResultCompactionBytes(compactedToolResult.originalBytes),
      })
    : toolResult;
  const fileCtx = useChatSessionFile();
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const activeChipRef = useRef<HTMLButtonElement | null>(null);

  const isEditTool = toolName === 'Edit';
  const inp = toolInput as Record<string, unknown> | null;

  const previewablePaths = TEXT_LIGHTBOX_TOOLS.has(toolName) ? extractTextFilePaths(toolInput) : [];

  const canRenderDiff =
    isEditTool && inp && typeof inp.old_string === 'string' && typeof inp.new_string === 'string';

  return (
    <div className="flex w-full justify-start">
      <div
        className={cn(
          'rounded-xl border border-[var(--msg-tool-card-border)]',
          'bg-[var(--msg-tool-card-bg)]',
          'overflow-hidden',
          'max-w-full',
        )}
      >
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={cn(
            'flex w-full items-center gap-2',
            'px-3.5 py-2.5',
            'cursor-pointer select-none',
            'hover:bg-[var(--msg-code-inline-bg)] focus-visible:ring-inset',
            CHAT_FOCUS_CLASS,
            CHAT_COLOR_TRANSITION_CLASS,
          )}
        >
          <ChevronRight
            size={14}
            className={cn(
              'shrink-0 text-[var(--msg-tool-card-chevron)]',
              CHAT_CHEVRON_TRANSITION_CLASS,
              expanded && 'rotate-90',
            )}
          />
          <span className="text-13 leading-normal">🔧</span>
          <span
            className={cn(
              'font-mono text-13 leading-normal',
              'text-[var(--msg-tool-card-text)]',
              'truncate',
            )}
          >
            {summary}
          </span>
        </button>

        <Collapse open={expanded}>
          <div className="border-t border-[var(--msg-tool-card-border)] px-3.5 py-2.5">
            {previewablePaths.length > 0 && (
              <div className="mb-3 flex flex-wrap items-center gap-1.5">
                {previewablePaths.map((p, idx) => (
                  <Tip key={`prev-${idx}-${p}`} text={p} mono>
                    <button
                      type="button"
                      onClick={async (e) => {
                        e.stopPropagation();
                        const btn = e.currentTarget;
                        const abs = resolveToolFilePath(p, fileCtx.workingDir);
                        if (!(await shouldOpenTextLightboxForOrigin(fileCtx, abs))) return;
                        activeChipRef.current = btn;
                        setPreviewPath(abs);
                      }}
                      className={cn(
                        'inline-flex items-center gap-1.5',
                        'h-7 px-2.5 py-1.5',
                        'rounded-full',
                        'bg-[var(--msg-tool-card-bg)]',
                        'border border-[var(--msg-tool-card-border)]',
                        'text-13 font-medium',
                        'text-[var(--msg-tool-card-text)]',
                        'hover:bg-[var(--msg-code-inline-bg)]',
                        'max-w-[280px]',
                        CHAT_FOCUS_CLASS,
                        CHAT_COLOR_TRANSITION_CLASS,
                        'cursor-pointer',
                      )}
                    >
                      <FileTypeIcon name={p} size={14} className="shrink-0 text-[var(--msg-tool-card-chevron)]" />
                      <span className="truncate">{basename(p)}</span>
                    </button>
                  </Tip>
                ))}
              </div>
            )}
            {canRenderDiff ? (
              <div className="mb-3">
                <div className="mb-1 text-xs font-medium text-[var(--msg-tool-card-chevron)]">
                  Diff
                </div>
                <DiffView
                  oldString={inp.old_string as string}
                  newString={inp.new_string as string}
                />
                {typeof inp.file_path === 'string' && inp.file_path && (
                  <div className="mt-1 font-mono text-xs text-[var(--msg-tool-card-chevron)] select-text">
                    {inp.file_path}
                  </div>
                )}
              </div>
            ) : (
              <div className="mb-3">
                <div className="mb-1 text-xs font-medium text-[var(--msg-tool-card-chevron)]">
                  Input
                </div>
                <pre
                  className={cn(
                    CHAT_CODE_SURFACE_CLASS,
                    CHAT_COMPACT_CODE_CLASS,
                    'overflow-x-auto p-3',
                    'text-[var(--msg-tool-card-text)]',
                    'select-text',
                  )}
                >
                  {JSON.stringify(toolInput, null, 2)}
                </pre>
              </div>
            )}

            {displayedToolResult && (
              <div>
                <div className="mb-1 text-xs font-medium text-[var(--msg-tool-card-chevron)]">
                  Result
                </div>
                <pre
                  className={cn(
                    CHAT_CODE_SURFACE_CLASS,
                    CHAT_COMPACT_CODE_CLASS,
                    'overflow-x-auto p-3',
                    'text-[var(--msg-tool-card-text)]',
                    'max-h-[300px] overflow-y-auto',
                    'select-text',
                  )}
                >
                  {displayedToolResult}
                </pre>
              </div>
            )}
          </div>
        </Collapse>
      </div>
      {previewPath && (
        <TextLightbox
          filePath={previewPath}
          fileName={basename(previewPath)}
          triggerRef={activeChipRef}
          onClose={() => setPreviewPath(null)}
        />
      )}
    </div>
  );
}
