import { expect, it } from 'vitest';
import { DEVICE_SIGNED_PUSH_CHANNELS, SUBSCRIPTION_CONTENT_PUSH_CHANNELS } from '@cindy/device-link';
import { DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL } from '@cindy/maker-shared/device-link-contract';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc.js';
import { DL_VOICE_DICTIONARY_SYNC_CHANNEL } from '../../voice-input/dictionarySyncDriver.js';
import { REMOTE_CONTROL_CONSENT_CHANNEL } from '../remoteControlConsent.js';

it('signs every push that changes state on the other device', () => {
  for (const channel of [REMOTE_CONTROL_CONSENT_CHANNEL, DL_VOICE_DICTIONARY_SYNC_CHANNEL, DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL,
    DEVICE_LINK_PUSH.ACCESS_REVOKED]) {
    expect(DEVICE_SIGNED_PUSH_CHANNELS.has(channel)).toBe(true);
    expect(SUBSCRIPTION_CONTENT_PUSH_CHANNELS.has(channel)).toBe(false);
  }
});
