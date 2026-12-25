import { OnlineHostItem } from './settingsService';

export interface McpAction {
  id: string;
}
export interface McpActions {
  edit?: McpAction;
  delete?: McpAction;
  setHeader?: McpAction;
  removeHeader?: McpAction;
  setToken?: McpAction;
  removeToken?: McpAction;
}
export interface McpServer {
  itemId: string;
  name: string;
  url: string;
  transport: string;
  hasToken: boolean;
  headerNames: string[];
  actions: McpActions;
}
export interface McpView {
  servers: McpServer[];
  create: boolean;
  error: string;
}
export interface McpInput {
  name: string;
  url: string;
  transport: string;
  header: string;
  secret: string;
}
export interface McpDefaults {
  valid: boolean;
  suggestedName: string;
  suggestedTransport: string;
  normalizedUrl: string;
}
export interface VoiceChoice {
  id: string;
  label: string;
  translated: boolean;
}
export interface VoiceRow {
  key: string;
  label: string;
  options: VoiceChoice[];
  selected?: VoiceChoice;
  active: string;
  manual: boolean;
}
export interface VoiceSwitch {
  key: string;
  label: string;
  enabled: boolean;
}
export interface VoiceView {
  error: string;
  rows?: VoiceRow[];
  switches?: VoiceSwitch[];
  draft?: boolean;
}
export class ComputerSettings {
  dispose(): void;
  hosts(): OnlineHostItem[];
  infer(url: string): McpDefaults;
  loadMcp(host: string): Promise<McpView>;
  loadVoice(host: string): Promise<VoiceView>;
  changeMcp(kind: string, id: string, input: McpInput): Promise<string>;
  changeVoice(key: string, value: string): Promise<VoiceView>;
}
