export interface AgentIslandGroupChatInput {
  groupId: string;
  name: string;
  messageId: string;
  threadRootId?: string;
  mentioned: boolean;
  preview: string;
  lastMessageAt: number;
  members: Array<{ name: string; avatar: string; avatarColor: string }>;
}

export function groupChatIslandId(groupId: string): string {
  return `chat-group:${groupId}`;
}
