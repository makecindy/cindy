import { REMOTE_RESOURCE_INVOKE_CHANNEL, type RemoteActionInvokeResponse } from '@cindy/device-link';
import { readRemoteBotSettings, settingsClient } from './remoteBotSettingsData';

export async function createRemoteBuddy(deviceId: string, locale: string, input: {
  name: string;
  avatarImageBase64: string;
  requestId: string;
}, beforeSubmit: () => void): Promise<string> {
  // B issues a one-use action for this controller. Re-read it on each manual retry.
  await window.electronAPI.deviceLink.openLink(deviceId);
  const { resource, panels } = await readRemoteBotSettings(deviceId, 'create', locale);
  const action = panels.find(panel => panel.id === 'create')?.action;
  if (!action || action.disabled) throw new Error('Buddy creation unavailable');
  beforeSubmit();
  const response = await window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
    client: settingsClient(locale), collectionId: resource.ref.collectionId,
    resourceRef: resource.ref, actionId: action.id, input,
  }]) as RemoteActionInvokeResponse | null;
  const navigation = response?.effects?.find(effect => effect?.kind === 'navigate');
  const ref = navigation?.target?.kind === 'resource' && navigation.target.ref;
  if (!ref || ref.collectionId !== 'teammates' || ref.kind !== 'bot' || !/^bot_[A-Za-z0-9_-]{1,124}$/.test(ref.id))
    throw new Error('Missing buddy creation receipt');
  return ref.id;
}
