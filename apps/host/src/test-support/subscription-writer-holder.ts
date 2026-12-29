import { once } from 'node:events';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { withDesktopSubscriptionWriter } from '../../../desktop/src/main/subscription-accounts/quotaWriterCore.js';

const [profile, ownerId] = process.argv.slice(2);
if (!process.send || !profile || !ownerId) throw new Error('Missing fixture scope');
configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
await withDesktopSubscriptionWriter(async () => {
  const release = once(process, 'message');
  process.send?.('held');
  await release;
});
process.send('released');
process.disconnect?.();
