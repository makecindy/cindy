import { createAnalyticsWindowCore, type AnalyticsWindowPorts } from '../agent/wave4/analyticsWindowCore.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import { analyticsFamily } from './analytics.js';

type Owner = ReturnType<typeof createAnalyticsWindowCore>['owner'];
export const analyticsWindowFields = {
  privacyConsentAccepted: 'required', analyticsEnabled: 'required', analyticsEnabledCustomized: 'required',
  allowed: 'required', legalTermsUpdateRequired: 'required',
} satisfies ResultFields<Awaited<ReturnType<Owner['consentAccept']>>>;

export function assembleAnalyticsWindows(ports: AnalyticsWindowPorts) {
  const { owner, registered, retire } = createAnalyticsWindowCore(ports);
  const bindings = analyticsFamily.bind({
    localDbAdmission: ports.authority, analyticsReporter: ports.analyticsReporter, analyticsOwner: owner,
  });
  return { bindings, registered, retire, owner };
}
