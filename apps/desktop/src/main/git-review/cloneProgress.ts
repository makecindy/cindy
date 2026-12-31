import { StringDecoder } from 'node:string_decoder';

import type {
  ProjectCloneProgress,
  ProjectCloneProgressPhase,
} from '@cindy/maker-shared/project-alias-sync';

const progressLine =
  /^(?:remote: *)?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files|Checking out files|Filtering content):\s*(?:(\d{1,3})%\s*\()?([0-9]+)(?:\/([0-9]+)\))?(?:,\s*([\d.]+\s*(?:bytes|[KMGT]i?B|B))(?:\s*\|\s*([\d.]+\s*(?:bytes|[KMGT]i?B|B)\/s))?)?/;

const byteValuePattern = /^([\d.]+)\s*(bytes|[KMGT]i?B|B)$/;

const byteSizes: Record<string, number> = {
  B: 1,
  bytes: 1,
  KB: 1000,
  KiB: 1024,
  MB: 1000 ** 2,
  MiB: 1024 ** 2,
  GB: 1000 ** 3,
  GiB: 1024 ** 3,
  TB: 1000 ** 4,
  TiB: 1024 ** 4,
};

const phaseMap: Record<string, ProjectCloneProgressPhase> = {
  'Enumerating objects': 'enumerating',
  'Counting objects': 'counting',
  'Compressing objects': 'compressing',
  'Receiving objects': 'receiving',
  'Resolving deltas': 'resolving',
  'Updating files': 'checkout',
  'Checking out files': 'checkout',
  'Filtering content': 'filtering',
};

export function parseCloneProgressLine(line: string): {
  rawPhase: string;
  progress: ProjectCloneProgress;
  count: number;
  bytes: number;
} | null {
  const match = progressLine.exec(line.trim());
  if (!match) return null;
  const rawPhase = match[1]!;
  const phase = phaseMap[rawPhase];
  if (!phase) return null;
  const percentRaw = match[2] !== undefined ? Number(match[2]) : undefined;
  const percent =
    percentRaw !== undefined && Number.isFinite(percentRaw) && percentRaw >= 0 && percentRaw <= 100
      ? percentRaw
      : undefined;
  const count = Number(match[3]);
  const totalRaw = match[4] !== undefined ? Number(match[4]) : undefined;
  const total = totalRaw !== undefined && Number.isFinite(totalRaw) ? totalRaw : undefined;
  const bytesText = match[5]?.replace(/\s+/g, ' ').trim();
  const rateText = match[6]?.replace(/\s+/g, ' ').trim();
  let bytes = 0;
  if (bytesText) {
    const parsedBytes = byteValuePattern.exec(bytesText);
    if (parsedBytes) {
      bytes = Number(parsedBytes[1]) * (byteSizes[parsedBytes[2]!] ?? 0);
    }
  }
  const progress: ProjectCloneProgress = {
    phase,
    ...(percent !== undefined ? { percent } : {}),
    ...(Number.isFinite(count) ? { done: count } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(bytes > 0 ? { bytes } : {}),
    ...(bytesText ? { bytesText } : {}),
    ...(rateText ? { rateText } : {}),
  };
  return { rawPhase, progress, count, bytes };
}

export function observeCloneProgress(
  onProgress: (progress: ProjectCloneProgress) => void,
  onDiagnosticLine?: (line: string) => void,
) {
  const phases = new Map<string, { count: number; bytes: number }>();
  const decoder = new StringDecoder('utf8');
  let partial = '';
  const processLine = (line: string) => {
    const parsed = parseCloneProgressLine(line);
    if (!parsed) {
      const trimmed = line.trim();
      if (trimmed && onDiagnosticLine) onDiagnosticLine(trimmed);
      return;
    }
    const previous = phases.get(parsed.rawPhase);
    if (previous && parsed.count <= previous.count && parsed.bytes <= previous.bytes) return;
    phases.set(parsed.rawPhase, {
      count: Math.max(parsed.count, previous?.count ?? 0),
      bytes: Math.max(parsed.bytes, previous?.bytes ?? 0),
    });
    onProgress(parsed.progress);
  };
  const consumeText = (text: string) => {
    const lines = (partial + text).split(/[\r\n]/);
    const tail = lines.pop()!;
    const start = Math.max(0, tail.length - 1024);
    const safeStart =
      start > 0 && tail.charCodeAt(start) >= 0xdc00 && tail.charCodeAt(start) <= 0xdfff ? start + 1 : start;
    partial = tail.slice(safeStart);
    for (const line of lines) processLine(line);
  };
  return (chunk: Buffer | null) => {
    if (chunk === null) {
      consumeText(decoder.end());
      if (partial) {
        processLine(partial);
        partial = '';
      }
      return;
    }
    consumeText(decoder.write(chunk));
  };
}
