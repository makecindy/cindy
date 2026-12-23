import type {
  PluginOauthAction,
  PluginSecretPresentation,
  PluginConnectionPresentation,
  PluginConnectionInput,
  InputHandoffPresentation,
  InputHandoffSubmission,
} from '@cindy/device-link';
import type { GhostSetupInlineSecretField } from './ghost.js';

export interface LocalPluginOauthRequest extends PluginOauthAction {
  deviceId: string;
  ghostId: string;
}

export interface LocalPluginSecretRequest extends LocalPluginOauthRequest {
  value: string;
  presentation: PluginSecretPresentation;
}

export interface LocalPluginConnectionRequest extends LocalPluginOauthRequest {
  value: PluginConnectionInput;
  presentation: PluginConnectionPresentation;
}

export interface LocalInputHandoffRequest extends LocalPluginOauthRequest {
  submission: InputHandoffSubmission;
  presentation: InputHandoffPresentation;
}

export interface LocalInputHandoffPictureRequest extends LocalPluginOauthRequest {
  presentation: InputHandoffPresentation;
}

export function createPluginConnectionPresentation(
  card: { ghost: { name: string }; intro?: string },
  step: { title: string; description: string; action?: { id: string } },
): PluginConnectionPresentation {
  const prefix = 'manage_connection:connection:';
  if (!step.action?.id.startsWith(prefix)) throw new Error('PLUGIN_CONNECTION_UNAVAILABLE');
  return {
    ghostName: card.ghost.name,
    title: step.title,
    description: step.description,
    intro: card.intro ?? '',
    connectionKey: step.action.id.slice(prefix.length),
  };
}

export function createPluginSecretPresentation(
  card: { ghost: { name: string }; intro?: string },
  step: Pick<PluginSecretPresentation, 'title' | 'description'>,
  field: Pick<GhostSetupInlineSecretField, 'label' | 'description' | 'maxLength'>,
): PluginSecretPresentation {
  return {
    ghostName: card.ghost.name,
    title: step.title,
    description: step.description,
    intro: card.intro ?? '',
    fieldLabel: field.label,
    fieldDescription: field.description ?? '',
    maxLength: field.maxLength,
  };
}
