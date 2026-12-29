import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { DeviceLinkError, parseProviderSharePeer, type InvokeResultPayload } from '@cindy/device-link';
import { ServerApiError } from '../../serverApiClient';
import { isLiveShareCatalogRead } from '../../../shared/controlledModelCatalog';
import { PLUGIN_ENGINES_INVOKE } from '../../../shared/pluginEngines';
import { logicalPoolShare, receivedHostPeer } from '../agentNetPoolTarget.js';
import { isTemporaryProviderMetadataFailure } from '../providerMetadataContinuity';
import { isShareAvailabilityRead, projectShareAvailabilityRead } from '../providerShareAvailabilityModels';

const source = ts.createSourceFile('index.ts', readFileSync(new URL('../index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'remoteBackgroundInvoke');
if (!declaration) throw new Error('remoteBackgroundInvoke not found');
const compiled = ts.transpileModule(declaration.getText(source).replace(/^export /, ''), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

type BackgroundInvoke = (peer: string, channel: string, args: unknown[], options?: object) => Promise<InvokeResultPayload>;

export function loadBackgroundInvoke(overrides: Record<string, unknown>): BackgroundInvoke {
  const dependencies = {
    DeviceLinkError, ServerApiError, PLUGIN_ENGINES_INVOKE, parseProviderSharePeer, logicalPoolShare, receivedHostPeer,
    isLiveShareCatalogRead, isShareAvailabilityRead, projectShareAvailabilityRead, isTemporaryProviderMetadataFailure,
    parseProviderShareAgentDeviceId: (id: string) => id.startsWith('share:') ? id.slice(6) : null,
    resolveRemoteAgentTargetWhenReady: async (id: string) => id,
    isAppSessionBoundaryPending: () => false,
    getRemoteLinkCloseEpoch: () => 0,
    isCrossRegionProviderShareTarget: () => false,
    isProviderShareRefusal: () => false,
    noteProviderShareAccessFailure: () => {},
    PROVIDER_SHARE_UNAVAILABLE_MESSAGE: 'unavailable',
    assertNotStandby: () => {},
    assertRemoteControlTargetEnabled: () => {},
    ...overrides,
  };
  return new Function(...Object.keys(dependencies), compiled + '; return remoteBackgroundInvoke;')(...Object.values(dependencies)) as BackgroundInvoke;
}
