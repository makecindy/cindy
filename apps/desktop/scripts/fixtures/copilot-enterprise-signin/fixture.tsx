import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { AddProviderWizard } from '../../../src/renderer/components/settings/AddProviderWizard';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';

// The isolated HTTP fixture has no secure-context randomUUID.
let uuid = 0;
if (!crypto.randomUUID) Object.defineProperty(crypto, 'randomUUID', {
  value: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}`,
});
const evidence: { created: unknown[]; logins: unknown[]; deleted: string[] } = { created: [], logins: [], deleted: [] };
Object.assign(window, { copilotEvidence: evidence });
const presets = (BUNDLED_CATALOG.presets ?? []).filter(preset => preset.id === 'github-copilot');

mountPage({
  host: () => ({
    maker: {
      listProviderPresets: async () => ({ presets, modelRegistry: BUNDLED_CATALOG.modelRegistry }),
      localModelList: async () => ({ status: { kind: 'absent', appInstalled: false }, models: [], memoryGb: 0 }),
      scanLocalCli: async () => ({ detections: [] }),
      onProviderOAuthProgress: subscription('providerOAuthProgress'),
      createCustomProvider: async (config: unknown) => { evidence.created.push(config); return { ok: true }; },
      deleteCustomProvider: async (id: string) => { evidence.deleted.push(id); return { ok: true }; },
      providerOAuthLogin: async (id: string, options: unknown) => {
        evidence.logins.push({ id, options });
        return { ok: false, reason: 'copilot_not_entitled' };
      },
      providerOAuthCancel: async () => ({ ok: true }),
    },
  }),
  render: () => <>
    <AddProviderWizard providers={[]} entry={{ kind: 'preset', presetId: 'github-copilot' }}
      onClose={() => undefined} onDone={() => undefined} onOpenCustomForm={() => undefined} />
    <ToastContainer />
  </>,
});
