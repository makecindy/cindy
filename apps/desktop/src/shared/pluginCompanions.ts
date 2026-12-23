import type { TeammateStatus } from '@cindy/maker-shared/teammate-status';

export interface PluginCompanionProject {
  name: string;
  path: string;
  available: boolean;
}

export type PluginCompanionInteractionKind = 'question' | 'permission' | 'plan' | 'other';

export interface PluginCompanionInteraction {
  ref: string;
  kind: PluginCompanionInteractionKind;
  title: string | null;
}

export type PluginCompanionInteractionDetail =
  | {
      ref: string;
      kind: 'question';
      questions: Array<{
        question: string;
        header: string | null;
        options: Array<{ label: string; description: string | null }>;
        multiSelect: boolean;
      }>;
    }
  | {
      ref: string;
      kind: 'permission';
      action: 'command' | 'file-read' | 'file-write' | 'browser' | 'plugin' | 'tool';
      tool: string;
      subject: string | null;
      preview: string;
      allowHere: boolean;
    }
  | {
      ref: string;
      kind: 'plan';
      plan: string;
      truncated: boolean;
      allowHere: boolean;
    }
  | { ref: string; kind: 'other'; title: string | null };

export type PluginCompanionAnswer =
  | { kind: 'question'; answers: Array<{ choices: string[]; text?: string }> }
  | { kind: 'permission'; decision: 'allow' | 'deny' }
  | { kind: 'plan'; decision: 'allow' | 'deny'; feedback?: string };

export interface PluginCompanion {
  id: string;
  name: string;
  description: string;
  home: { isSelf: boolean; online: boolean; deviceName: string | null };
  status: TeammateStatus | 'offline';
  activity: {
    phase: string;
    workingPhase: string | null;
    summary: string | null;
    startedAt: number | null;
    lastActivityAt: number | null;
  };
  interactions: PluginCompanionInteraction[];
  unread?: boolean;
  lastReplyAt: number | null;
}

export interface PluginCompanionAvatar {
  src: string | null;
  fallback: string;
}

export interface PluginCompanionReply {
  text: string;
  createdAt: number;
  truncated: boolean;
}

export interface PluginCompanionMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  truncated: boolean;
}

export interface PluginCompanionHistory {
  messages: PluginCompanionMessage[];
  more: boolean;
}
