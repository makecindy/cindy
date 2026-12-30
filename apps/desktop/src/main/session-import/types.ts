import type { ProbeStartBudget } from './probeStartBudget.js';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import type { ImportSourceId, ImportTargetHarness, NativeHarness } from '../../shared/sessionImport.js';

export {
  IMPORT_SOURCE_IDS,
  isImportSourceId,
  SESSION_IMPORT_KEY_RE,
  type HiddenCategory,
  type ImportCandidate,
  type ImportItemIssue,
  type ImportItemStatus,
  type ImportItemStep,
  type ImportItemView,
  type ImportJobView,
  type ImportScanResult,
  type ImportSourceId,
  type ImportTargetHarness,
  type NativeHarness,
} from '../../shared/sessionImport.js';

export interface SourceSession {
  source: ImportSourceId;
  sourceSessionId: string;
  title: string;
  cwd: string | null;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  sizeBytes: number;
  locator: string;
  dialogue?: boolean;
  unsupportedVersion?: string;
  ranByCindy?: boolean;
  peerEdition?: boolean;
  conversationOnly?: boolean;
  underlyingNativeKey?: string;
}

export interface ScanContext {
  homeDir: string;
  cindyUserDataDir: string | null;
  peerEditionUserDataDirs?: readonly string[];
  signal?: AbortSignal;
  probeStartBudget?: ProbeStartBudget;
}

export interface SourceListResult {
  sessions: SourceSession[];
  internalCount: number;
  unreadableCount: number;
}

export interface NormalizedImage {
  mimeType: string;
  base64Data?: string;
  filePath?: string;
}

export type NormalizedRole = 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'thinking';

export interface NormalizedMessage {
  key: string;
  role: NormalizedRole;
  content: unknown;
  images?: NormalizedImage[];
  toolUseId?: string | null;
  agentMeta?: Record<string, unknown> | null;
  createdAt: number;
}

export interface ReadContext {
  cindySessionId: string;
  nativeSessionId?: string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  pathFor?: (logicalPath: string) => string;
  onBytes?: (bytes: number) => void;
  ownerId?: string;
  route?: { providerId: string | null; model: string };
}

export interface NativeMaterialization {
  sdkSessionId: string;
  model?: string;
  tokensUsed?: number;
}

export type VerifyOutcome =
  | { ok: true }
  | { ok: false; reason: 'missing-dir' | 'native-unloadable'; detail?: string };

export type PluginEngineMatcher = (engine: Pick<PluginEngineView, 'ghostId' | 'harnessId' | 'providerId' | 'name'>) => boolean;

export interface SourceAdapter {
  id: ImportSourceId;
  label: string;
  native?: NativeHarness;
  preferredPluginEngine?: PluginEngineMatcher;
  list(ctx: ScanContext): Promise<SourceListResult>;
  read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage>;
  materialize?(session: SourceSession, ctx: ReadContext): Promise<NativeMaterialization | null>;
  verify?(materialized: NativeMaterialization, session: SourceSession): Promise<VerifyOutcome>;
}
