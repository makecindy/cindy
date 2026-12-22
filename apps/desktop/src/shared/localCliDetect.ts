export type LocalCliId = 'claude-cli' | 'codex-cli' | 'pi-cli';

const LOCAL_CLI_DISPLAY_NAME: Record<LocalCliId, string> = {
  'claude-cli': 'Claude Code CLI',
  'codex-cli': 'Codex CLI',
  'pi-cli': 'Pi CLI',
};

export function localCliDisplayName(cli: LocalCliId): string {
  return LOCAL_CLI_DISPLAY_NAME[cli];
}

export type CredentialProbe = 'file' | 'claude-oauth';

export interface LocalCliDetection {
  cli: LocalCliId;
  providerId: string;
  installed: boolean;
  loggedIn: boolean;
  sharedWithCindy: boolean;
}

export type LocalCliHomeBase = 'home' | 'codex-home';

export const LOCAL_CLI_DETECT_MAP: ReadonlyArray<{
  cli: Exclude<LocalCliId, 'pi-cli'>;
  providerId: string;
  homeBase: LocalCliHomeBase;
  configDirSegments: readonly string[];
  credentialProbe: CredentialProbe;
  credentialFileSegments?: readonly string[];
}> = [
  {
    cli: 'claude-cli',
    providerId: 'anthropic',
    homeBase: 'home',
    configDirSegments: ['.claude'],
    credentialProbe: 'claude-oauth',
  },
  {
    cli: 'codex-cli',
    providerId: 'openai',
    homeBase: 'codex-home',
    configDirSegments: [],
    credentialProbe: 'file',
    credentialFileSegments: ['auth.json'],
  },
];
