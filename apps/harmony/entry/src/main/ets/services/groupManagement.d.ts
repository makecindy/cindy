export interface GroupEdit {
  revision?: number;
  name: string;
  topic: string;
  description: string;
  baseName: string;
  baseTopic: string;
  baseDescription: string;
}
export interface GroupOption { id: string; title: string; detail?: string; reply?: string; external?: boolean }
export interface GroupInvitation { link: string; publicAddress?: boolean; reusable?: boolean; expiresAt?: string }
export interface GroupHistory { rows: GroupOption[]; before: string }
export class GroupManagement {
  refresh(): Promise<void>;
  revision(): number | undefined;
  pending(id: string): boolean;
  save(action: string, target?: string, value?: string, draft?: GroupEdit): Promise<void>;
  pickAvatar(picture: boolean): Promise<boolean>;
  invite(): Promise<GroupInvitation>;
  revoke(link: string): Promise<void>;
  invitees(): GroupOption[];
  requests(): Promise<GroupOption[]>;
  mentions(before?: string): Promise<GroupHistory>;
}
