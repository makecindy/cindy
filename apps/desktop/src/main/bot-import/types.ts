import type {
  CompanionImportBotPlatform,
  CompanionImportEntry,
  CompanionImportSourceKind,
} from '@cindy/maker-shared/companion-import';
import type { RoutineInput } from '@cindy/maker-scheduler';

export interface GrokBotReviewMemory {
  entryId: string;
  content: string;
  role: 'reference' | 'user';
  topic?: string;
  dependsOnGrokBot?: boolean;
}

export interface GrokBotReviewRoutine {
  entryId: string;
  name: string;
  instruction: string;
  trigger: string;
  scheduleSummary?: string;
  timezone?: string;
  active?: boolean;
  contextNotes?: string;
  dependencies?: string[];
  delivery?: string;
}

export interface GrokBotReviewApp {
  name: string;
  entryId?: string;
  url?: string;
  reviewAddress?: string;
  notes?: string;
}

export interface GrokBotReviewDraft {
  botName: string;
  exportedAt?: string;
  memories: GrokBotReviewMemory[];
  routines: GrokBotReviewRoutine[];
  apps: GrokBotReviewApp[];
  workspaceFiles: string[];
}

export interface GrokBotSourceRef {
  origin: 'file' | 'text';
  filePath?: string;
  inlineText?: string;
  botIndex: number;
  botKey: string;
}

export interface ImportSource {
  kind: CompanionImportSourceKind | 'cindy';
  agentId: string;
  name: string;
  root: string;
  workspace: string;
  configFile: string;
  grokBot?: GrokBotSourceRef;
}

export interface ImportFile {
  name: string;
  bytes: Buffer;
  executable: boolean;
  interpreterLink?: string;
}

export interface ImportResourceRef { key: string; id: string; digest: string }

export interface ImportedMcpServer {
  name: string;
  enabled?: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  transport?: 'stdio' | 'sse' | 'http';
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface ImportedDelivery { connectionId: string; chatId: string; threadId?: number }

export interface ImportItem {
  view: CompanionImportEntry;
  sourceIndex?: number;
  files?: ImportFile[];
  skillArchive?: ImportResourceRef;
  archiveRedactions?: Record<string, string>;
  resourceReferences?: string;
  sourceDirectory?: string;
  sourceAlias?: string;
  sourceFile?: { root: string; file: string; kind?: 'file' | 'directory' | 'unknown'; logicalPrefix?: string; sharedDocumentRoots?: string[] };
  documents?: Array<{ id: string; name: string; text: string; role?: 'user' }>;
  filesComplete?: boolean;
  captureIssue?: string;
  text?: string;
  role?: 'identity' | 'user' | 'instructions';
  env?: Record<string, string>;
  envDependencies?: { names: string[]; entries: string[] };
  mcp?: ImportedMcpServer;
  credential?: { format: string; value: unknown };
  bot?: { platform: CompanionImportBotPlatform; account: string; enabledPath: string[] };
  asset?: { name: string; bytes: Buffer; executable?: boolean };
  automation?: {
    sourceId: string;
    input?: RoutineInput;
    original: Record<string, unknown>;
    fingerprint: string;
    deliveries?: ImportedDelivery[];
  };
}

export interface ImportSnapshot {
  nativePackage?: import('../../shared/botMarket.js').BotPackageIdentity & { description: string; locale?: string;
    opening?: import('../../shared/botMarket.js').BotPackageOpening };
  grokBotReview?: GrokBotReviewDraft;
  source: ImportSource;
  items: ImportItem[];
  avatarImageBase64?: string;
  fingerprint: string;
  publicationRedactions?: Record<string, string>;
}

export class CompanionImportError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'CompanionImportError';
  }
}

export const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
export const string = (value: unknown): string => typeof value === 'string' ? value : '';

export function importFailureCode(error: unknown): string {
  if (error instanceof CompanionImportError) return error.code;
  const code = (error as { code?: string } | null)?.code;
  const known: Record<string, string> = {
    'description-has-newline': 'MEMORY_METADATA_INVALID', 'description-too-long': 'MEMORY_DESCRIPTION_TOO_LONG', 'title-too-long': 'MEMORY_TITLE_TOO_LONG',
    'shard-too-large': 'MEMORY_CONTENT_TOO_LARGE', 'invalid-frontmatter': 'MEMORY_METADATA_INVALID',
    'version-conflict': 'MEMORY_CHANGED', 'already-exists': 'MEMORY_CHANGED',
    'not-ready': 'MEMORY_STORAGE_UNAVAILABLE', 'io-error': 'MEMORY_WRITE_FAILED',
    ENOSPC: 'IMPORT_DISK_FULL', EACCES: 'IMPORT_PERMISSION_DENIED', EPERM: 'IMPORT_PERMISSION_DENIED',
  };
  return code && known[code] || 'IMPORT_ITEM_FAILED';
}
