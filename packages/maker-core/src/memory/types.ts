export const CURATED_MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference', 'digest'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export function isMemoryType(v: unknown): v is MemoryType {
  return typeof v === 'string' && (MEMORY_TYPES as readonly string[]).includes(v);
}

export interface MemoryFrontmatter {
  title: string;
  description: string;
  type: MemoryType;
  updatedAt: string;
  bodyLength?: number;
}

export interface MemoryRecord {
  filename: string;
  slug: string;
  frontmatter: MemoryFrontmatter;
  body: string;
  sizeBytes: number;
  freeform?: boolean;
  hasFrontmatter?: boolean;
}

export const PROJECT_MEMORY_HARD_BYTES = 56 * 1024;
export const CORE_MEMORY_INDEX_MAX_BYTES = 3072;

export type WriteMode = 'create' | 'update' | 'append';

export interface WriteOptions {
  type: MemoryType;
  name: string;
  title: string;
  description: string;
  body: string;
  mode?: WriteMode;
  preserveBody?: boolean;
}

export type WriteWarning = 'shard-size-exceeded' | 'index-size-exceeded';

export interface WriteWarningDetail {
  kind: WriteWarning;
  sizeBytes: number;
  softLimitBytes: number;
  hardLimitBytes?: number;
}

export interface WriteResult {
  ok: true;
  filename: string;
  warning?: WriteWarning;
  warningDetail?: WriteWarningDetail;
}

export interface MemoryConfig {
  maxShardBytes: number;
  hardShardBytes: number;
  maxIndexBytes: number;
  hardIndexBytes: number;
  maxDescriptionLen: number;
  maxTitleLen: number;
  maxSlugLen: number;
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  maxShardBytes: 2048,
  hardShardBytes: 8192,
  maxIndexBytes: 4096,
  hardIndexBytes: 12288,
  maxDescriptionLen: 200,
  maxTitleLen: 100,
  maxSlugLen: 64,
};

export type MemoryErrorCode =
  | 'invalid-scope'
  | 'invalid-type'
  | 'invalid-slug'
  | 'invalid-frontmatter'
  | 'invalid-filename'
  | 'shard-too-large'
  | 'index-too-large'
  | 'description-too-long'
  | 'title-too-long'
  | 'description-has-newline'
  | 'version-conflict'
  | 'already-exists'
  | 'not-found'
  | 'ambiguous-address'
  | 'path-traversal'
  | 'io-error'
  | 'not-ready';

export class MemoryError extends Error {
  constructor(
    public readonly code: MemoryErrorCode,
    message: string,
  ) {
    super(`memory:${code} ${message}`);
    this.name = 'MemoryError';
  }
}

export interface SearchHit {
  filename: string;
  type: MemoryType;
  title: string;
  snippet: string;
  score: number;
}

export interface SearchOptions {
  type?: MemoryType;
  excludeTypes?: readonly MemoryType[];
  limit?: number;
}
