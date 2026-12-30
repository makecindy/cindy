import { GroupMember, GroupProfile } from './workspace';
import { GroupOption } from './groupManagement';

export interface GroupControl {
  id: string;
  label: string;
  section: string;
  checked?: boolean;
  locked?: boolean;
  options: GroupOption[];
  display?: string;
  value: string;
}

export interface DirectoryMember extends GroupMember { caption: string; isSelf: boolean; accessLabel: string; accessHint: string }
export function groupText(locale: string, key: string, values?: Record<string, string | number>): string;
export function groupProblem(locale: string, error: Error, notification: boolean): string;
export function groupChoices(profile?: GroupProfile, memberId?: string): string[];
export function groupControls(profile: GroupProfile | undefined, locale: string, personal: boolean): GroupControl[];
export function groupDirectory(profile: GroupProfile | undefined, locale: string): (query: string) => DirectoryMember[];
export function transferCandidates(profile: GroupProfile): GroupMember[];
