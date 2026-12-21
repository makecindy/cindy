import { GroupMember, GroupProfile, TrackedMention } from './workspace';

export interface RoomMentionOption {
  id: string;
  label: string;
  hint: string;
  divider: boolean;
  member?: GroupMember;
}

export class RoomMentionPicker {
  constructor(profile: GroupProfile | undefined, locale: string);
  query(text: string, caret: number): { start: number; query: string } | null;
  options(query: string): RoomMentionOption[];
  pick(text: string, caret: number, option: RoomMentionOption, tracked: TrackedMention[]):
    { text: string; caret: number; tracked: TrackedMention[] } | undefined;
}
