import { t } from '../../i18n.desktop.js';
import { redactToolInputForUntrustedBoundary } from '../../toolInputRedaction.js';
import { IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings.js';
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../../maker-host/model-visibility-mirror.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../shared/runtimePorts.js';

/** Bind the fixture's existing platform doubles at the IM execution boundary. */
export function bindImRuntimeFixture(
  overrides: Partial<Omit<ImRuntimePorts, 'sessionControl'>> & {
    sessionControl?: Partial<ImRuntimePorts['sessionControl']>;
  } = {},
) {
  return bindImRuntimePorts({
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
