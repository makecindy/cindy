import { t } from '../../i18n.desktop.js';
import { redactToolInputForUntrustedBoundary } from '../../toolInputRedaction.js';
import { IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings.js';
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../../maker-host/model-visibility-mirror.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../shared/runtimePorts.js';

export function bindImRuntimeFixture(
  overrides: Partial<Omit<ImRuntimePorts, 'sessionControl'>> & {
    sessionControl?: Partial<ImRuntimePorts['sessionControl']>;
  } = {},
) {
  return bindImRuntimePorts({
    isExecutionPaused: () => false,
    readDefaults: () => IM_DEFAULT_SETTINGS,
    async prepareModelVisibility() {
      await waitForModelVisibilityMirror();
      return getModelVisibilityOverride;
    },
    getTaskDefaults: () => undefined,
    resolveDeviceName: () => null,
    translate: key => t(key),
    enqueueDurableWrite: (_id, _label, write) => write(),
    redactToolInputForUntrustedBoundary,
    recordStartupError: () => {},
    sessionCreated: () => {},
    sessionPatched: () => {},
    ...overrides,
    sessionControl: {
      beginTurnChangeSetAtDispatch: async () => {},
      readPendingAgentSwitchRoute: () => undefined,
      ...overrides.sessionControl,
    },
  } as ImRuntimePorts);
}
