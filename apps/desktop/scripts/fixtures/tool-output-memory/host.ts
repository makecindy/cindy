import { registerHost, subscription } from '../../ui-page/harness/host';

registerHost({
  localDb: undefined,
  maker: undefined,
  onUsageSessionSpendChanged: subscription('usage-spend'),
  onSessionAttentionCleared: subscription('attention-cleared'),
});
