import type {
  IMCardActionEvent,
  IMMessageEvent,
  IMStatus,
  InteractiveCardSpec,
  SendFileResult,
  StreamingTextHandle,
} from './types.js';

export type OutboundTurnToken = string;

export interface TextChannelIM {
  readonly name: string;

  onMessage(handler: (e: IMMessageEvent) => void): () => void;
  inboxSecretRevision?(name: string): string | undefined;
  installInboundAdmission?(admit: (event: IMMessageEvent) => Promise<boolean>, retained?: (contextId: string, messageIds: string[]) => Promise<string[]>): () => void;
  restoreInboxInput?(event: IMMessageEvent): void;
  releaseInboxInput?(event: IMMessageEvent): void;
  inboxGroupAuthority?(event: IMMessageEvent): string | undefined;
  onStatusChange(handler: (s: IMStatus) => void): () => void;

  sendText(
    userId: string,
    text: string,
    opts?: { threadTs?: string; fallbackOpenerId?: string; replyToMessageId?: string },
  ): Promise<{ messageId: string }>;

  sendMarkdownText(
    userId: string,
    markdown: string,
    opts?: { threadTs?: string; fallbackOpenerId?: string; replyToMessageId?: string },
  ): Promise<{ messageId: string }>;

  sendFile(
    userId: string,
    absPath: string,
    displayName?: string,
    opts?: { threadTs?: string },
  ): Promise<SendFileResult>;

  reactToMessage?(messageId: string, emoji: string): Promise<string | null>;

  setTyping?(userId: string, typing: boolean): Promise<void>;

  allowsAutomaticReactions?(): boolean;

  removeMessageReaction?(messageId: string, reactionToken: string): Promise<void>;

  getStatus(): IMStatus;
}

export async function reactToMessageAutomatically(
  im: Pick<TextChannelIM, 'reactToMessage' | 'allowsAutomaticReactions'>,
  messageId: string,
  emoji: string,
): Promise<string | null> {
  if (im.allowsAutomaticReactions?.() === false) return null;
  return (await im.reactToMessage?.(messageId, emoji)) ?? null;
}

export interface RichChannelIM extends TextChannelIM {
  onCardAction(handler: (e: IMCardActionEvent) => void): () => void;

  sendInteractiveCard(
    userId: string,
    spec: InteractiveCardSpec,
    opts?: {
      threadTs?: string;
      fallbackOpenerId?: string;
      deliverToOwnerDm?: boolean;
      ownerDmNote?: string;
      ownerDmSourceMessageId?: string;
      questionRespondentId?: string;
    },
  ): Promise<{ messageId: string }>;

  routesOwnerDmCard?(userId: string): boolean;

  updateInteractiveCard(messageId: string, spec: InteractiveCardSpec, opts?: { questionRespondentId?: string; questionClosed?: boolean }): Promise<void>;

  patchMarkdownCard(messageId: string, markdown: string): Promise<void>;

  startStreamingText(
    userId: string,
    initial?: string,
    opts?: {
      threadTs?: string;
      turn?: OutboundTurnToken;
      activeOnly?: boolean;
      verifyGroupTopic?: () => void;
      readTopicBindingCreatedAt?: () => Promise<number | undefined>;
    },
  ): Promise<StreamingTextHandle>;

  beginOutboundTurn?(userId: string, sourceMessageId?: string): OutboundTurnToken;
  endOutboundTurn?(token: OutboundTurnToken): void;

  threadKeyForMessage?(messageId: string): string;

  consumePendingOpenerCard?(userId: string, markdown: string): Promise<boolean>;

  consumePendingOpenerAsCard?(userId: string, spec: InteractiveCardSpec): Promise<boolean>;

  getPendingOpenerTrigger?(userId: string): string | undefined;

  takeNotedFallbackOpenerId?(userId: string, kind: 'markdown' | 'spec'): string | undefined;
}

export type ChannelIM = RichChannelIM;

export interface ImFinalOutput {
  userId: string;
  text: string;
  terminal: 'done' | 'aborted' | 'error';
  threadTs?: string;
  errorCode?: string;
  mediaAbsPaths?: string[];
  unsentImagesReported?: boolean;
  allowedFileRoots?: string[];
}

export type ImOutputDriver =
  | {
      kind: 'rich-card';
      im: RichChannelIM;
      commitFinal?(output: ImFinalOutput & { inputMessageId: string; progressMessageId?: string }): Promise<void>;
    }
  | {
      kind: 'chunked-text';
      im: TextChannelIM;
      maxReplyImages?: number;
      beginReply?(userId: string): Promise<void>;
      commitFinal(output: ImFinalOutput): Promise<void>;
    };
