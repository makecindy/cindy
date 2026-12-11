import type { LearnProvenance } from '../../../shared/learnTypes';
import type { SkillhubCatalogScope } from '../../../shared/skillhubCatalog';

export interface StoredInstall {
  version: string;
  authorId: string;
  folderHash: string;
  installedAt: number;
  updatedAt: number;
  origin?: 'installed' | 'published' | 'learned' | 'imported';
  autoSynced?: boolean;
  catalogScope?: SkillhubCatalogScope;
  catalogScopeMigrated?: true;
  provenance?: LearnProvenance;
}

export interface StoredManifest {
  schemaVersion: 1;
  skillName: string;
  installs: Record<string, StoredInstall>;
}

export class RegistryError extends Error {
  constructor(
    public code:
      | 'REGISTRY_CORRUPTED'
      | 'REGISTRY_INVALID_NAME'
      | 'REGISTRY_IO_FAILED',
    message: string,
    public cause?: unknown,
  ) {
    super(message);
    this.name = 'RegistryError';
  }
}

export type SkillScope = 'global' | 'project';
