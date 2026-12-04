import { REMOTE_RESOURCE_INVOKE_CHANNEL, type RemoteActionInvokeResponse } from '@cindy/device-link';
import { createIpcError } from '../../../shared/ipc-errors';
import { readRemoteBotSettings, settingsClient } from './remoteBotSettingsData';

export async function createRemoteBuddy(deviceId: string, locale: string, input: {
  name: string;
  avatarImageBase64: string;
  requestId: string;
}, retryPending: boolean, beforeSubmit: () => void): Promise<string> {
  // B issues a one-use action for this controller. Re-read it on each manual retry.
  await window.electronAPI.deviceLink.openLink(deviceId);
  const { resource, panels } = await readRemoteBotSettings(deviceId, 'create', locale);
  const editor = panels.find(panel => panel.id === 'create');
  const action = editor?.action;
  if (!action || action.disabled) throw new Error('Buddy creation unavailable');
  // An existing intent can recover its committed profile even after B loses its model.
  if (!retryPending && editor?.creationModelAvailable === false)
    throw createIpcError('BOT_CREATION_MODEL_UNAVAILABLE', 'Model route unavailable');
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
