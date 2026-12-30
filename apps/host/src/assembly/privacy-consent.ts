import type { HostFamilyAssembly } from './context.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { wirePrivacyConsent } from './wiring/privacy-consent.js';

type Source = ReturnType<typeof wirePrivacyConsent>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const fields = { result: {
  ticket: 'required', committed: 'required',
} satisfies ResultFields<Awaited<ReturnType<Source['privacyConsent']>>> };

export const privacyConsentFamily = {
  family: 'privacy-consent',
  ports: { privacyConsent: 'lazy' },
  resultFields: {
    'analytics:consent-accept': fields,
    'analytics:legal-terms-accept': fields,
  },
  bind(ctx: Source) {
    return {
      'analytics:consent-accept': ([input], caller) => ctx.privacyConsent(caller, 'analytics:consent-accept', input),
      'analytics:legal-terms-accept': ([input], caller) => ctx.privacyConsent(caller, 'analytics:legal-terms-accept', input),
    };
  },
} satisfies HostFamilyAssembly;
