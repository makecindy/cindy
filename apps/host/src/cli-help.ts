export interface HostCliCommand {
  readonly name: string;
  readonly group: HostCliGroup;
  readonly summary: string;
  readonly usage: readonly (readonly [syntax: string, description: string])[];
  readonly options?: readonly (readonly [flag: string, description: string])[];
  readonly notes?: readonly string[];
  readonly examples?: readonly string[];
}

type HostCliGroup = 'run' | 'account' | 'models' | 'plugins' | 'remote' | 'chat' | 'maintenance';

const GROUP_TITLES: Record<HostCliGroup, string> = {
  run: 'Run the Host',
  account: 'Account',
  models: 'Models',
  plugins: 'Plugins',
  remote: 'Remote access',
  chat: 'Chat apps',
  maintenance: 'Maintenance',
};

const PROGRAM = 'cindy-host';
const HELP_FLAGS = new Set(['--help', '-h']);

export const HOST_CLI_COMMANDS: readonly HostCliCommand[] = [
  {
    name: 'serve',
    group: 'run',
    summary: 'Start Cindy Host in the foreground',
    usage: [['serve', 'Start the Host and keep it running until stopped']],
    notes: ['Running cindy-host with no command does the same as serve.'],
  },
  {
    name: 'unattended',
    group: 'run',
    summary: 'Start Host at boot and connect Cindy Desktop on Linux or macOS',
    usage: [
      ['unattended status', 'Check service registration, runtime and remote connectivity'],
      ['unattended open', 'Open the local web client for this service'],
      ['unattended remote enable | disable | status | rejoin', 'Control access through the signed-in account'],
      ['unattended providers list', 'Check providers for this device'],
      ['unattended plugins list | search | install | enable | disable', 'Search, install, and manage market plugins for this service'],
      ['unattended teammates list | rename <teammate-id> <new-name> | sync <teammate-id>', 'List, rename, or sync local teammates'],
    ],
    notes: [
      'Quit Cindy Desktop. Use a trusted, administrator-installed Host package matching Desktop. Run these commands from its root directory.',
      'After enable, Desktop opens the service tasks. Previous desktop history is preserved separately. Disable and reopen to see it.',
      'Linux (systemd 250+, Python 3): sudo ./bin/cindy-boot login [--method=<id> | --org=<org>]',
      'macOS: sudo ./bin/cindy-boot prepare, then ./cindy-host unattended login --no-open',
      'Start at boot: sudo ./bin/cindy-boot enable. Stop and unregister: sudo ./bin/cindy-boot disable.',
      'Run ./cindy-host unattended remote enable separately to allow remote access before desktop login.',
      'The service runs as your OS user after disk unlock. It has its own account storage and no login-screen control.',
    ],
  },
  {
    name: 'open',
    group: 'run',
    summary: 'Open the Host web client in your browser',
    usage: [['open', 'Open the web client of the running Host']],
  },
  {
    name: 'status',
    group: 'run',
    summary: 'Show sign-in and process status',
    usage: [['status [--json]', 'Show whether you are signed in and whether the Host is running']],
    options: [['--json', 'Print the status as JSON']],
  },
  {
    name: 'stop',
    group: 'run',
    summary: 'Stop the running Host',
    usage: [['stop', 'Ask the running Host to stop']],
  },
  {
    name: 'login',
    group: 'account',
    summary: 'Sign in to your Cindy account',
    usage: [['login [--region=cn|global] [--org=<domain-or-id>] [--method=<id>] [--no-open]', 'Sign in on this computer']],
    options: [
      ['--region=cn|global', 'Choose the account region (defaults to this release)'],
      ['--org=<domain-or-id>', 'Sign in through your organization'],
      ['--method=<id>', 'Choose a sign-in method without being asked'],
      ['--no-open', 'Print the sign-in link instead of opening a browser'],
    ],
    notes: [
      'Cindy email and phone verification codes are not supported here.',
      'Sign in with a social account offered by this command (--method=<id>) or through your organization (--org=<domain-or-id>).',
    ],
    examples: ['cindy-host login --region=cn', 'cindy-host login --org=example.com'],
  },
  {
    name: 'providers',
    group: 'models',
    summary: 'List model providers and turn remote calls on or off',
    usage: [
      ['providers list [--all] [--json]', 'List the providers you can use'],
      ['providers show <provider-id> [--json]', 'Show one provider and its models'],
      ['providers remote <provider-id> on|off [--json]', 'Let your other computers run tasks with this provider, or stop them'],
    ],
    options: [
      ['--all', 'Also list providers that are not connected'],
      ['--json', 'Print the result as JSON'],
    ],
    notes: [
      'Needs a running, signed-in Host that uses the same data directory.',
      "Remote calls are off by default. Other computers also need remote access to this one ('cindy-host remote status').",
    ],
    examples: ['cindy-host providers list', 'cindy-host providers show anthropic --json', 'cindy-host providers remote anthropic on'],
  },
  {
    name: 'pi',
    group: 'models',
    summary: 'Check or install the Pi engine version',
    usage: [
      ['pi status [--json]', 'Show the installed Pi version'],
      ['pi check', 'Check for available Pi versions'],
      ['pi install --source=official|upstream --version=<semver> [--json]', 'Install a Pi version (takes effect after restart)'],
    ],
    examples: ['cindy-host pi install --source=official --version=1.10.0'],
  },
  {
    name: 'plugins',
    group: 'plugins',
    summary: 'Search, install, and manage plugins from the Cindy marketplace',
    usage: [
      ['plugins list [--json]', 'List installed plugins and their status'],
      ['plugins search <query> [--json]', 'Search the Cindy plugin marketplace'],
      ['plugins install <plugin-id> [--release-id=<id>] [--yes] [--json]', 'Install or update a plugin from the Cindy marketplace'],
      ['plugins enable <instance-id> [--json]', 'Enable an installed plugin'],
      ['plugins disable <instance-id> [--json]', 'Disable an installed plugin'],
    ],
    options: [
      ['--release-id=<id>', 'Pin installation to an exact marketplace release ID'],
      ['--yes', 'Approve the displayed plugin permissions and complete installation'],
      ['--json', 'Print the result as JSON'],
    ],
    notes: [
      'Needs a running, signed-in Host that uses the same data directory.',
      'Running install without --yes inspects the release and prints requested permissions without installing.',
    ],
    examples: [
      'cindy-host plugins search antigravity',
      'cindy-host plugins install <plugin-id> --release-id=<release-id> --yes',
    ],
  },
  {
    name: 'remote',
    group: 'remote',
    summary: 'Control remote access, Agent-Net and SSH for this computer',
    usage: [
      ['remote status', 'Show remote access status'],
      ['remote enable | disable', 'Allow or stop remote control of this computer'],
      ['remote revoke <device-id>', 'Remove access for one of your devices'],
      ['remote agent-net-on | agent-net-off', 'Turn the Agent-Net connection on or off'],
      ['remote rejoin', 'Reconnect this computer to Agent-Net'],
      ['remote ssh-access [status|on|off|default]', 'Show or change SSH access'],
      ['remote ssh-key add <public-key-file> [label]', 'Allow an SSH public key (.pub file)'],
      ['remote ssh-key remove <SHA256:fingerprint>', 'Remove an allowed SSH key'],
    ],
    notes: ['Needs a running Host that uses the same data directory.'],
    examples: ['cindy-host remote ssh-key add ~/.ssh/id_ed25519.pub laptop'],
  },
  {
    name: 'teammates',
    group: 'chat',
    summary: 'List, rename, and sync teammates on this Host',
    usage: [
      ['teammates list [--json]', 'List local teammates and their cloud sync names'],
      ['teammates rename <teammate-id> <new-name> [--json]', 'Rename a teammate locally and sync the new name to cloud'],
      ['teammates sync <teammate-id> [--name-only] [--json]', 'Push a teammate profile to cloud immediately'],
    ],
    options: [
      ['--name-only', 'Sync only the display name and keep the current cloud avatar'],
      ['--json', 'Print the result as JSON'],
    ],
    notes: [
      'Needs a running, signed-in Host that uses the same data directory.',
      'Renaming preserves avatar, persona, model, and memory without restarting the Host.',
    ],
    examples: [
      'cindy-host teammates list',
      'cindy-host teammates rename bot_123 "New Name"',
      'cindy-host teammates sync bot_123 --name-only',
    ],
  },
  {
    name: 'telegram',
    group: 'chat',
    summary: 'Connect a Telegram bot',
    usage: [
      ['telegram list', 'Show the connected bot'],
      ['telegram connect <telegram-user-id>', 'Connect your own bot; pass the BotFather token on stdin'],
      ['telegram online | offline | remove', 'Bring the bot online, take it offline, or remove it'],
      ['telegram official list | connect | cancel | online | offline', 'Manage the official Cindy bot'],
      ['telegram official remove <binding-id>', 'Remove an official bot binding'],
    ],
    examples: ['cindy-host telegram connect 123456789 < token.txt'],
  },
  {
    name: 'feishu',
    group: 'chat',
    summary: 'Connect a Feishu or Lark app',
    usage: [
      ['feishu list', 'Show the connected app'],
      ['feishu connect <feishu|lark> <app-id> [--owner-open-id <open-id>]', 'Connect your own app; pass the app secret on stdin'],
      ['feishu remove | reconnect', 'Remove or reconnect the app'],
      ['feishu official list | cancel', 'Show or cancel the official Cindy app binding'],
      ['feishu official connect <app-id>', 'Connect the official Cindy app'],
      ['feishu official select | remove <binding-id>', 'Choose or remove an official binding'],
    ],
  },
  {
    name: 'discord',
    group: 'chat',
    summary: 'Connect a Discord bot',
    usage: [
      ['discord list', 'Show the connected bot'],
      ['discord connect <discord-user-id>', 'Connect your own bot; pass the bot token on stdin'],
      ['discord remove | reconnect', 'Remove or reconnect the bot'],
      ['discord official list | connect | cancel', 'Manage the official Cindy app'],
      ['discord official remove <binding-id>', 'Remove an official binding'],
    ],
  },
  {
    name: 'migration-preflight',
    group: 'maintenance',
    summary: 'Check whether a desktop profile can move to the Host',
    usage: [['migration-preflight <profile-directory>', 'Report plugins that block the move']],
  },
  {
    name: 'help',
    group: 'maintenance',
    summary: 'Show help for a command',
    usage: [['help [command]', 'Show all commands, or details for one']],
  },
];

const ENVIRONMENT: readonly (readonly [string, string])[] = [
  ['CINDY_HOST_DATA_DIR', 'Data directory (default: a per-region folder in your app data)'],
  ['CINDY_HOST_PORT', 'Local port for serve (default: 3456)'],
  ['CINDY_HOST_REGION', 'cn or global; must match this release'],
];

export function findHostCliCommand(name: string): HostCliCommand | undefined {
  return HOST_CLI_COMMANDS.find(command => command.name === name);
}

export function resolveHelpRequest(argv: readonly string[]): { topic: string | null } | null {
  const [first, ...rest] = argv;
  if (first === undefined) return null;
  if (HELP_FLAGS.has(first)) return { topic: null };
  if (first === 'help') return { topic: rest[0] ?? null };
  if (rest.some(arg => HELP_FLAGS.has(arg))) return { topic: first };
  return null;
}

function columns(rows: readonly (readonly [string, string])[], indent = '  '): string[] {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `${indent}${left.padEnd(width)}   ${right}`);
}

function formatOverview(): string {
  const lines = [
    'Cindy Host runs Cindy on this computer without the desktop app.',
    '',
    `Usage: ${PROGRAM} [command] [options]`,
  ];
  const width = Math.max(...HOST_CLI_COMMANDS.map(command => command.name.length));
  for (const group of Object.keys(GROUP_TITLES) as HostCliGroup[]) {
    const commands = HOST_CLI_COMMANDS.filter(command => command.group === group);
    lines.push('', GROUP_TITLES[group]);
    for (const command of commands) lines.push(`  ${command.name.padEnd(width)}   ${command.summary}`);
  }
  lines.push('', 'Environment', ...columns(ENVIRONMENT), '',
    `Run '${PROGRAM} help <command>' or '${PROGRAM} <command> --help' for details.`);
  return lines.join('\n');
}

export function formatCommandHelp(command: HostCliCommand): string {
  const lines = [`${PROGRAM} ${command.name}: ${command.summary}`, '', 'Usage:',
    ...columns(command.usage.map(([syntax, description]) => [`${PROGRAM} ${syntax}`, description]))];
  if (command.options?.length) lines.push('', 'Options:', ...columns(command.options));
  if (command.notes?.length) lines.push('', ...command.notes);
  if (command.examples?.length) lines.push('', 'Examples:', ...command.examples.map(example => `  ${example}`));
  return lines.join('\n');
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

export function suggestHostCliCommand(name: string): string | null {
  const lowered = name.toLowerCase();
  const tolerance = Math.min(2, Math.floor(lowered.length / 3));
  let best: { name: string; distance: number } | null = null;
  for (const command of HOST_CLI_COMMANDS) {
    const distance = command.name.startsWith(lowered) && lowered.length >= 2 ? 0 : editDistance(lowered, command.name);
    if (distance <= tolerance && (!best || distance < best.distance)) best = { name: command.name, distance };
  }
  return best?.name ?? null;
}

export function formatUnknownCommand(name: string): string {
  const suggestion = suggestHostCliCommand(name);
  return [`Unknown command: ${name}`,
    ...(suggestion ? [`Did you mean '${PROGRAM} ${suggestion}'?`] : []),
    `Run '${PROGRAM} help' to see all commands.`].join('\n');
}

export function formatHostHelp(topic: string | null): { text: string; exitCode: 0 | 2 } {
  if (topic === null) return { text: formatOverview(), exitCode: 0 };
  const command = findHostCliCommand(topic);
  if (!command) return { text: formatUnknownCommand(topic), exitCode: 2 };
  return { text: formatCommandHelp(command), exitCode: 0 };
}
