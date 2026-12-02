// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

// #9087 / PR #12402: existing tests replace either the profile's picker or the
// picker itself. This isolated unit fixture keeps the profile, companion picker,
// and unified picker together; native surfaces, catalog and RPC are substitutes.
// It proves the selected candidate's effort reaches the saved companion route.
const h = vi.hoisted(() => ({ profile: null as any, picker: null as any, read: vi.fn(), invoke: vi.fn(), openLink: vi.fn(), savePrefs: vi.fn() }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, StyleSheet: { create: (v: unknown) => v }, View: 'div', Alert: { alert: vi.fn() }, Image: 'img',
  Pressable: ({ children, onPress, disabled }: any) => createElement('button', { onClick: onPress, disabled }, children), ScrollView: 'div', Switch: 'input', ActivityIndicator: 'progress' }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }), useIsFocused: () => true }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-id' }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('lucide-react-native', () => Object.fromEntries(['AudioLines', 'Brain', 'Camera', 'ChevronRight', 'FileText', 'Hand', 'History', 'Info', 'Link2', 'MessageCircle', 'Monitor', 'Plus', 'Settings2', 'Sparkles'].map(key => [key, () => null])));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1, user: { id: 'owner' } }) }));
vi.mock('@/device-link/remoteStatus', () => ({ humanizeRemoteError: () => 'Remote reason' }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, openLink: h.openLink, connectionEpoch: 1 }) }));
vi.mock('@/device-link/remoteResources', async original => ({ ...await original<object>(), invokeRemoteResourceAction: (...args: unknown[]) => h.invoke(...args) }));
vi.mock('@/device-link/useDeviceProviders', () => ({ useDeviceProviders: () => ({ ready: true, providers: [{ id: 'account', name: 'Provider', connected: true, models: {} }] }) }));
vi.mock('@/device-link/useMobileMakerTransport', () => ({ useMobileMakerTransport: () => ({ getCapabilities: async () => ({ hasFastMode: true }) }) }));
vi.mock('@/components/AppText', () => ({ Text: 'span', TextInput: 'input' }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/platform/chrome', () => ({ NativePullDownMenu: () => null, NativeSwitch: () => null, usesNativePullDownMenu: () => true }));
vi.mock('@/platform/chrome/NativeSwitch', () => ({ NativeSwitch: () => null }));
vi.mock('@/session/CompanionCardButton', () => ({ CompanionCardActions: ({ children }: any) => createElement('div', {}, children), CompanionCardButton: () => null }));
vi.mock('@/session/CompanionSettingsRow', () => ({ CompanionSettingsRow: () => null }));
vi.mock('@/session/CompanionChoice', () => ({ CompanionChoice: () => null }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: () => null }));
vi.mock('@/session/CompanionProfileArtifacts', () => ({ CompanionProfileArtifacts: () => null }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'), useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/session/companionProfileData', async original => ({ ...await original<object>(), loadCompanionProfile: (...args: unknown[]) => h.read(...args) }));
vi.mock('@/session/CompanionProfileNativeView', () => ({ CompanionProfileNativeView: (p: any) => { h.profile = p; return p.visible ? p.models : null; } }));
vi.mock('@/session/CompanionCreateNativeView', () => ({ CompanionCreateNativeView: () => null }));
vi.mock('@/voice-call/MobileVoiceSettingsSheet', () => ({ MobileVoiceSettingsSheet: () => null }));
vi.mock('@/session/useRemoteAgentCatalogs', () => ({ useRemoteAgentCatalogs: () => [] }));
vi.mock('@/session/pluginEngines', async original => ({ ...await original<object>(),
  usePluginEngines: () => ({ engines: [], loading: false, refresh: vi.fn() }),
  useControlledRemotePluginEngines: () => ({ engines: [], settled: true, refresh: vi.fn() }) }));
// ModelPickerSheet forwards unified options directly; only its unrelated legacy surface is omitted.
vi.mock('@/session/ModelPickerSheet', async () => { const { UnifiedModelPickerSheet } = await import('@/session/UnifiedModelPickerSheet');
  return { ModelPickerSheet: (p: any) => createElement(UnifiedModelPickerSheet, p) }; });
vi.mock('@/session/UnifiedModelPickerView', () => ({ UnifiedModelPickerView: (p: any) => { h.picker = p; return null; } }));
vi.mock('@/session/useMobileModelQuotas', () => ({ useMobileModelQuotas: () => ({ quotas: {}, pluginEngineQuotas: {}, now: 0, quotaOf: () => undefined }) }));
vi.mock('@/session/useMobileMixedBalances', () => ({ useMobileMixedBalances: () => new Map() }));
vi.mock('@/session/mobileModelPreferences', () => ({ useMobileModelPreferences: () => ({ ready: true, favoritesReady: true, value: { favorites: [], engines: {} }, save: h.savePrefs }) }));
vi.mock('@/session/providerModelSections', () => ({ buildMobileModelSections: () => ({ activeSourceId: 'account' }) }));
vi.mock('@/session/draftModelMemory', () => ({ useDraftModelMemoryVersion: () => 0 }));
vi.mock('@/session/sessionModelMirror', () => ({ useSessionModelMirrorVersion: () => 0 }));
vi.mock('@/session/modelPickerRows', () => ({ budgetRowDisabled: () => false, presentPickerPrice: () => null }));
vi.mock('@/session/unifiedMobileModels', async original => ({ ...await original<object>(), mobileUnifiedEntries: () => [{
  providerId: 'account', modelId: 'model', displayName: 'Candidate', candidates: ['codex'], recommended: 'codex', nativeAgent: 'codex',
  capabilities: { codex: { wireModelId: 'codex/model', efforts: ['medium', 'high'], defaultEffort: 'medium', supportsFastMode: true, contextWindow: 200000 } },
}] }));
import { CompanionProfileSheet } from '@/session/CompanionProfileSheet';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('saves the candidate effort chosen from companion settings', async () => {
  const resource = { ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, display: { title: 'Cindy' }, links: [], revision: 'v1' };
  const route = { harness: 'codex', model: 'previous', providerId: 'account', effort: 'medium', fastMode: false };
  const modelPanel = { id: 'models', acceptsModelSelection: true, values: { modelChain: JSON.stringify([route]), followsDefault: false },
    action: { id: 'model-grant', fields: ['modelChain', 'followsDefault'].map(id => ({ id, kind: 'text' })) } };
  let savedValues = modelPanel.values;
  h.read.mockImplementation(async () => ({ resource, panels: [{ ...modelPanel, values: savedValues }] }));
  h.invoke.mockImplementation(async (_invoke, _device, request) => {
    savedValues = { ...savedValues, ...request.input };
    return { effects: [] };
  });
  h.openLink.mockResolvedValue(undefined);
  const node = document.createElement('div');
  const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(CompanionProfileSheet, { visible: true, resource: resource as any, collectionId: 'teammates', deviceId: 'host', deviceName: 'Mac', online: true, onClose() {} })));
    await act(async () => h.profile.onOpen('models'));
    const modelButton = [...node.querySelectorAll('button')].find(button => button.textContent?.includes('previous'));
    expect(modelButton).toBeDefined();
    await act(async () => modelButton!.click());
    await act(async () => h.profile.onClosed());
    const candidate = () => h.picker.groups.flatMap((group: any) => group.rows).find((row: any) => row.entry.modelId === 'model');
    expect(candidate().selected).toBe(false);
    await act(async () => h.picker.onOptions(candidate()));
    await act(async () => h.picker.options.onChange({ ...h.picker.options.row.config, effort: 'high' }));
    await act(async () => h.picker.onBack());
    await act(async () => h.picker.onSelect(candidate()));
    await act(async () => h.picker.onClosed());
    expect(JSON.parse(h.profile.values.modelChain)[0]).toMatchObject({ model: 'codex/model', effort: 'high' });
    await act(async () => h.profile.onSubmit(h.profile.panel));
    expect(h.invoke).toHaveBeenCalledOnce();
    const request = h.invoke.mock.calls[0][2];
    expect(request.actionId).toBe('model-grant');
    expect(JSON.parse(request.input.modelChain)[0]).toMatchObject({ harness: 'codex', providerId: 'account', model: 'codex/model', effort: 'high' });
    expect(h.savePrefs).not.toHaveBeenCalled();
    await act(async () => h.profile.onOpen('home'));
    await act(async () => h.profile.onOpen('models'));
    expect(JSON.parse(h.profile.values.modelChain)[0]).toMatchObject({ model: 'codex/model', effort: 'high' });
  } finally {
    act(() => root.unmount());
  }
});
