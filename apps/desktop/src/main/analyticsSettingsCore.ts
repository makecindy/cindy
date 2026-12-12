import type { AnalyticsSettingsPayload } from '../shared/analyticsSettings.js';

export type AnalyticsAction = 'accept' | 'reset' | boolean;

export function createAnalyticsSettingsWriter(ports: {
  persist(write: () => void, context: string): void;
  revoke(): void;
  set(enabled: boolean): void;
  reset(): void;
  acceptPrivacy(): void;
  acceptTerms(): void;
  apply(enabled?: boolean): void;
  read(): AnalyticsSettingsPayload;
}) {
  return (action: AnalyticsAction): AnalyticsSettingsPayload => {
    if (typeof action === 'boolean') {
      if (!action) ports.persist(ports.revoke, 'clear token reporting grants failed');
      ports.persist(() => ports.set(action), 'write analytics setting failed');
    } else if (action === 'reset') {
      ports.persist(ports.reset, 'clear analytics enabled override failed');
    } else {
      ports.persist(ports.acceptPrivacy, 'record privacy consent failed');
      ports.persist(ports.acceptTerms, 'record legal terms consent failed');
    }
    ports.apply(typeof action === 'boolean' ? action : undefined);
    return ports.read();
  };
}
