export const GHOST_COMPOSER_STATE_TOPIC = 'composer-state';
export const GHOST_COMPOSER_STATE_EVENT = 'did-composer-state-changed';

export interface GhostComposerAttachmentMetadata {
  readonly kind: 'image' | 'pdf' | 'text' | 'office' | 'file';
  readonly mimeType?: string;
  readonly sizeBytes?: number;
  readonly name?: string;
}

export interface GhostComposerRuntimeConfig {
  readonly agentKind: string;
  readonly model: string;
  readonly providerId?: string | null;
  readonly effort: string | null;
  readonly fastMode: boolean | 'ultrafast';
  readonly permissionMode: string;
}

export interface GhostComposerState {
  readonly sessionId: string;
  readonly draftText: string;
  readonly draftRevision: number;
  readonly attachments: readonly GhostComposerAttachmentMetadata[];
  readonly runtimeConfig: GhostComposerRuntimeConfig;
  readonly contextTokens: number;
}
