import { GroupMember, Row } from './workspace';
import { MessageBlock } from './taskModel';

export interface RoomMentionIdentity {
  member: GroupMember; name: string; external: string; displayName?: string; orgDetail?: string; caption: string;
}

export function isGeneratedRoomReply(row: Row, group: boolean): boolean;
export function roomMessageBlocks(row: Row, members: GroupMember[] | undefined, serverBacked: boolean): MessageBlock[] | undefined;
export function roomMentionIdentity(member: GroupMember | undefined, locale: string): RoomMentionIdentity | undefined;
