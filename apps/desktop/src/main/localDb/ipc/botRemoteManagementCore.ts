import type { RemoteCollectionDescriptor } from '@cindy/device-link';
import { BOT_SETTINGS_ACTION_ID } from '../../../shared/botRemoteSettings.js';
import { editorCopy } from './botRemoteEditors.js';
import {
  BOT_REMOTE_RESOURCE_KIND,
  TEAMMATES_REMOTE_COLLECTION_ID,
  TEAMMATES_TITLE,
} from './botRemoteResourceProjection.js';

/** Advertise only the buddy actions the launcher actually registers. */
export function createTeammatesCollection(options: { settings?: boolean; create?: boolean }): RemoteCollectionDescriptor {
  const actions = [
    ...(options.create ? [{ id: 'open-create', label: editorCopy.create }] : []),
    ...(options.settings ? [{ id: BOT_SETTINGS_ACTION_ID, label: editorCopy.settingsAction }] : []),
  ];
  return {
    id: TEAMMATES_REMOTE_COLLECTION_ID,
    resourceKind: BOT_REMOTE_RESOURCE_KIND,
    title: TEAMMATES_TITLE,
    placement: 'home-scope',
    icon: { name: 'users', fallbackText: '••' },
    ...(actions.length ? { actions } : {}),
  };
}
