export interface CustodyQuotaWindow {
  kind: 'session' | 'week' | 'scoped';
  label: string | null;
  remainingPercent: number;
  resetsAt: number | null;
  windowMinutes: number | null;
}

export interface CustodyQuotaBalance {
  remaining: number;
  total: number | null;
  currency: 'USD' | 'CNY';
  resetsAt: number | null;
}

export interface CustodyQuotaAccount {
  state: 'ready' | 'unsupported' | 'unavailable' | 'offline' | 'needs-update' | 'unlimited';
  updatedAt: number | null;
  windows: CustodyQuotaWindow[];
  balance: CustodyQuotaBalance | null;
}

export interface CustodyQuotaSnapshot {
  version: 1;
  group: boolean;
  partial: boolean;
  totalAccounts: number;
  accounts: CustodyQuotaAccount[];
}

export interface ProviderShareCustodyCollaboratorPreview {
  membershipId: string;
  displayName: string;
  departmentName: string | null;
}

export interface ProviderShareCustodyItem {
  custodyId: string;
  providerId: string;
  providerLabel: string;
  deviceLinkShareId: string;
  status: 'active' | 'stopped';
  everHosted: true;
  collaboratorsCount: number;
  collaboratorPreview: ProviderShareCustodyCollaboratorPreview[];
  updatedAt: string;
}

export interface ProviderShareCustodyView {
  enabled: boolean;
  legacyAllowed: boolean;
  consoleUrl: string | null;
  consoleUrlPath: string;
  item: ProviderShareCustodyItem | null;
}
