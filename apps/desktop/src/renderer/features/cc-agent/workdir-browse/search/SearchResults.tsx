import { FileTypeIcon } from '@/components/ui/file-type-icon';

import { useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, ChevronRight } from 'lucide-react';

import { cn } from '@/lib/utils';

import type { FileResult, MatchLine } from './hooks/useProjectSearch';

export interface SearchResultsProps {
  results: FileResult[];
  onOpenMatch: (relPath: string, lineNumber: number) => void;
}

type FlatRow =
  | { kind: 'header'; fileIndex: number; relPath: string; matchCount: number }
  | { kind: 'match'; fileIndex: number; matchIndex: number; relPath: string; match: MatchLine };

const HEADER_HEIGHT = 26;
const MATCH_HEIGHT = 22;
const OVERSCAN = 8;

export function SearchResults({ results, onOpenMatch }: SearchResultsProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const toggle = (relPath: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const rows = useMemo<FlatRow[]>(() => {
    const out: FlatRow[] = [];
    results.forEach((file, fi) => {
      out.push({
        kind: 'header',
        fileIndex: fi,
        relPath: file.relPath,
        matchCount: file.matches.length,
      });
      if (!collapsed.has(file.relPath)) {
        file.matches.forEach((m, mi) => {
          out.push({ kind: 'match', fileIndex: fi, matchIndex: mi, relPath: file.relPath, match: m });
        });
      }
    });
    return out;
  }, [results, collapsed]);

  const parentRef = useRef<HTMLDivElement>(null);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) => (rows[index].kind === 'header' ? HEADER_HEIGHT : MATCH_HEIGHT),
    overscan: OVERSCAN,
    getItemKey: (index) => {
      const r = rows[index];
      return r.kind === 'header' ? `h:${r.relPath}` : `m:${r.relPath}:${r.matchIndex}`;
    },
  });

  return (
    <div ref={parentRef} className="h-full w-full overflow-y-auto overflow-x-hidden">
      <div
        className="relative w-full"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualizer.getVirtualItems().map((vi) => {
          const row = rows[vi.index];
          return (
            <div
              key={vi.key}
              data-index={vi.index}
              ref={virtualizer.measureElement}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${vi.start}px)`,
              }}
            >
              {row.kind === 'header' ? (
                <FileHeader
                  relPath={row.relPath}
                  matchCount={row.matchCount}
                  collapsed={collapsed.has(row.relPath)}
                  onToggle={() => toggle(row.relPath)}
                />
              ) : (
                <MatchRow
                  match={row.match}
                  onClick={() => onOpenMatch(row.relPath, row.match.lineNumber)}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface FileHeaderProps {
  relPath: string;
  matchCount: number;
  collapsed: boolean;
  onToggle: () => void;
}

function FileHeader({ relPath, matchCount, collapsed, onToggle }: FileHeaderProps) {
  const { fileName, parentDir } = useMemo(() => splitPath(relPath), [relPath]);
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <button
      type="button"
      onClick={onToggle}
      className={cn(
        'flex h-[26px] w-full items-center gap-1.5 overflow-hidden rounded-lg',
        'pr-1 pl-2 text-left transition-colors hover:bg-sidebar-item-hover',
      )}
    >
      <Chevron size={12} strokeWidth={2} className="shrink-0 text-sidebar-action-icon" />
      <FileTypeIcon name={fileName} size={14} className="shrink-0 text-sidebar-action-icon" />
      <span className="min-w-0 truncate text-13 font-medium text-foreground">{fileName}</span>
      {parentDir && (
        <span className="min-w-0 flex-1 truncate text-11 text-[var(--cmd-palette-item-meta)]">
          {parentDir}
        </span>
      )}
      <span
        className={cn(
          'ml-auto shrink-0 rounded-full bg-sidebar-item-active',
          'px-1.5 py-px text-11 font-semibold text-sidebar-item-active-foreground',
        )}
      >
        {matchCount}
      </span>
    </button>
  );
}

interface MatchRowProps {
  match: MatchLine;
  onClick: () => void;
}

function MatchRow({ match, onClick }: MatchRowProps) {
  const fragments = useMemo(
    () => splitLineByMatches(match.lineText, match.submatches),
    [match.lineText, match.submatches],
  );
  return (
    <button
      type="button"
      onClick={onClick}
      title={`Line ${match.lineNumber}`}
      className={cn(
        'flex h-[22px] w-full items-center rounded-lg',
        'pr-1 pl-[30px] text-left transition-colors hover:bg-sidebar-item-hover',
      )}
    >
      <div className="flex min-w-0 flex-1 items-center overflow-hidden whitespace-nowrap text-12 leading-none">
        {fragments.map((f) =>
          f.type === 'text' ? (
            <span key={f.key} className="font-normal text-sidebar-muted">
              {f.text}
            </span>
          ) : (
            <span
              key={f.key}
              className="rounded-[2px] bg-search-match-bg px-0.5 font-normal text-search-match-fg"
            >
              {f.text}
            </span>
          ),
        )}
      </div>
    </button>
  );
}

function splitPath(relPath: string): { fileName: string; parentDir: string } {
  const idx = relPath.lastIndexOf('/');
  if (idx < 0) return { fileName: relPath, parentDir: '' };
  return { fileName: relPath.slice(idx + 1), parentDir: relPath.slice(0, idx) };
}

interface Fragment {
  type: 'text' | 'match';
  text: string;
  key: string;
}

function splitLineByMatches(
  line: string,
  submatches: Array<{ start: number; end: number }>,
): Fragment[] {
  if (submatches.length === 0) {
    return [{ type: 'text', text: line.trimStart(), key: `text:0:${line.length}` }];
  }
  const sorted = [...submatches].sort((a, b) => a.start - b.start);
  const offsets = computeByteToCharIndex(line, sorted.flatMap((s) => [s.start, s.end]));
  const out: Fragment[] = [];
  let cursor = 0;
  const leadingTrim = line.length - line.trimStart().length;

  sorted.forEach((_, i) => {
    const startCharIdx = Math.max(offsets[i * 2], cursor);
    const endCharIdx = Math.max(offsets[i * 2 + 1], startCharIdx);
    if (startCharIdx > cursor) {
      const segStart = Math.max(cursor, leadingTrim);
      const text = line.slice(segStart, startCharIdx);
      if (text) out.push({ type: 'text', text, key: `text:${segStart}:${startCharIdx}` });
    }
    const matchSegStart = Math.max(startCharIdx, leadingTrim);
    const matchText = line.slice(matchSegStart, endCharIdx);
    if (matchText) out.push({ type: 'match', text: matchText, key: `match:${matchSegStart}:${endCharIdx}` });
    cursor = endCharIdx;
  });
  if (cursor < line.length) {
    out.push({ type: 'text', text: line.slice(cursor), key: `text:${cursor}:${line.length}` });
  }
  return out;
}

function computeByteToCharIndex(text: string, byteOffsets: number[]): number[] {
  if (byteOffsets.length === 0) return [];
  const out: number[] = new Array(byteOffsets.length);
  const encoder = new TextEncoder();
  let charIdx = 0;
  let byteIdx = 0;
  let pendingIdx = 0;
  while (pendingIdx < byteOffsets.length) {
    const target = byteOffsets[pendingIdx];
    while (byteIdx < target && charIdx < text.length) {
      const code = text.codePointAt(charIdx);
      const charLen = code !== undefined && code > 0xffff ? 2 : 1;
      const slice = text.slice(charIdx, charIdx + charLen);
      byteIdx += encoder.encode(slice).length;
      charIdx += charLen;
    }
    out[pendingIdx] = charIdx;
    pendingIdx += 1;
  }
  return out;
}
