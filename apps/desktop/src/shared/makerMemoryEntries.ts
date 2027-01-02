export interface MakerMemoryScopeSummary {
  scopeKey: string;
  kind: 'user' | 'project';
  count: number;
  name?: string;
  path?: string;
  host?: string;
}

export interface MakerMemoryEntryUpdateInput {
  scopeKey: string;
  filename: string;
  title: string;
  body: string;
  expectedUpdatedAt: string;
}

export interface MakerMemoryEntryDeleteInput {
  scopeKey: string;
  filename: string;
  expectedUpdatedAt: string;
}

export interface MakerMemoryTaskLocation {
  workingDir: string;
  remoteHostId?: string | null;
}

export interface MakerMemoryScopesResult {
  scopes: MakerMemoryScopeSummary[];
  taskScopeKey: string | null;
}

export interface MakerMemorySharingInput {
  filename: string;
  expectedUpdatedAt: string;
  shared: boolean;
}

export interface MakerMemorySharingResult {
  approved: string[];
}
