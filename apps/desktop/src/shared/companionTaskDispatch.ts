export type CompanionTaskRouteFailure = 'task-request' | 'local-task-default';
export type CompanionTaskModelSource = CompanionTaskRouteFailure | 'companion-chat' | 'existing-task';

export interface BotStartedTaskLink {
  sessionId: string;
  /** Title from the receipt; the live title wins when this computer knows the task. */
  title: string | null;
  created: boolean;
  route?: {
    source: CompanionTaskModelSource;
    agentKind: string;
    model: string;
    effort?: string;
    providerId?: string;
  };
}

export type BotStartedTask = BotStartedTaskLink | {
  failure: CompanionTaskRouteFailure;
  toolUseId: string;
  sessionId?: never;
  created?: never;
};
