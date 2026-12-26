import type {
  MessageSourceGroupRequest,
  MessageSourceGroupThread,
  MessageSourcePluginReply,
} from '@cindy/maker-shared/message-source';

export interface MessageSchedulerOrigin {
  kind: 'scheduler';
  scheduleId?: string;
  scheduleName?: string;
  runId?: string;
}

export interface MessageSessionOrigin {
  kind: 'session';
  senderSessionId?: string;
  senderMessageClientId?: string;
  senderSessionTitle?: string;
  senderBotId?: string;
  senderBotName?: string;
  groupThread?: MessageSourceGroupThread;
  groupRequest?: MessageSourceGroupRequest;
  pluginReply?: MessageSourcePluginReply;
  orcaSenderLabel?: string;
  orcaAutoBridgeBatchCount?: number;
  orcaAutoBridge?: true;
  orcaFollowUpEvent?: true;
  orca?: true;
}

export type MessageAutomationOrigin = MessageSchedulerOrigin | MessageSessionOrigin;
