export interface RepositoryTrustRequest {
  cwd: string;
  confirmedRepository?: string;
}

export type RepositoryTrustReply =
  | { status: 'settled' }
  | { status: 'trusted' }
  | { status: 'confirm'; repository: string };
