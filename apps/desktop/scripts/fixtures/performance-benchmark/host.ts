import '../../ui-page/harness/scenario-locale-host';
import { registerHost, subscription } from '../../ui-page/harness/host';

// Register before importing product modules that subscribe at module evaluation.
// This fixture has no desktop database or agent runtime.
registerHost({
  localDb: undefined,
  maker: undefined,
  modelAccess: undefined,
  onAuthStateChange: subscription('auth-state'),
  onUsageSessionSpendChanged: subscription('usage-spend'),
  onSessionAttentionCleared: subscription('attention-cleared'),
});
