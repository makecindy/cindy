import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COMPUTER_TOOL_NAMES } from '@cindy/mcps/computer';
import { codexHomeDir } from '../../shared/codexHome.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';

const DRIVER_ACTION_VERBS = [
  'call', 'mcp', 'run_steps', 'end_session', 'start_session',
  'run_script', 'kill_app', 'clipboard_read', 'clipboard_write', 'agent_display',
  'page', 'get_browser_state', 'browser_prepare', 'browser_cdp', 'parse_visual_regions',
  'set_config', 'install_extension', 'cursor', 'connect', 'test',
  'set_agent_cursor', 'set_agent_cursor_enabled', 'set_agent_cursor_motion', 'set_agent_cursor_style',
  'set_agent_cursor_theme', 'set_agent_cursor_badge',
];
const DRIVER_NESTED_ACTIONS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['permissions', ['grant', 'vnc']],
  ['skills', ['install', 'update']],
  ['config', ['set', 'reset']],
  ['recording', ['start']],
  ['update', ['--apply']],
];
const INPUT_PROGRAMS = ['cliclick', 'wtype', 'dotool', 'dotoolc', 'xvkbd', 'nircmd', 'nircmd.exe', 'nircmdc', 'nircmdc.exe'];
const X11_INPUT_PROGRAMS = ['xdotool', 'ydotool', 'xte'];
const X11_INPUT_VERBS = ['key', 'type', 'click', 'mousemove', 'mousedown', 'mouseup'];

const verbs = new Set([...DRIVER_ACTION_VERBS, ...COMPUTER_TOOL_NAMES]);
verbs.delete('status');
verbs.delete('check_permissions');
const aliases = [...new Set([...verbs].flatMap(verb => [verb, verb.replaceAll('_', '-')]))];
const forbid = (...pattern: Array<string | readonly string[]>) =>
  `prefix_rule(pattern=${JSON.stringify(pattern)}, decision="forbidden", justification="SHELL_DESKTOP_INPUT_NOT_ALLOWED: Use cindy_computer for desktop operations.")\n`;
const rule = '# Managed by Cindy.\n' + [
  ...['cua-driver', 'cua-driver.exe'].flatMap(program => [
    forbid(program, aliases),
    ...DRIVER_NESTED_ACTIONS.map(([verb, actions]) => forbid(program, verb, actions)),
  ]),
  ...INPUT_PROGRAMS.map(program => forbid(program)),
  ...X11_INPUT_PROGRAMS.map(program => forbid(program, X11_INPUT_VERBS)),
].join('');

async function ensureManagedDirectory(root: string, directory: string): Promise<string> {
  let parent = await fs.realpath(root);
  const relative = path.relative(root, directory);
  const target = path.join(parent, relative);
  try {
    if (await fs.realpath(directory) !== target) throw new Error('Unexpected Codex rules directory');
    return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  for (const component of relative.split(path.sep)) {
    parent = path.join(parent, component);
    try {
      await fs.mkdir(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!(await fs.lstat(parent)).isDirectory()) throw new Error('Unexpected Codex desktop rule directory');
    }
  }
  return parent;
}

function sameResolvedPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function resolveLinkedAppHomeRoot(appHome: string): Promise<'skip' | 'linked' | 'default'> {
  let stat;
  try {
    stat = await fs.lstat(appHome);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'default';
    throw error;
  }
  if (!stat.isSymbolicLink()) return 'default';

  const resolvedAppHome = await fs.realpath(appHome);
  if (!(await fs.stat(resolvedAppHome)).isDirectory()) {
    throw new Error('Unexpected Codex desktop rule directory');
  }

  const standaloneCandidates = new Set([
    codexHomeDir(process.env, os.homedir()),
    path.join(os.homedir(), '.codex'),
  ]);
  for (const candidate of standaloneCandidates) {
    const standaloneHome = await fs.realpath(candidate).catch(() => null);
    if (standaloneHome && sameResolvedPath(resolvedAppHome, standaloneHome)) return 'skip';
  }
  return 'linked';
}

export async function prepareCodexDesktopInputRules(runtimeHome: string, appHome: string): Promise<void> {
  const profile = path.relative(os.homedir(), runtimeHome);
  const account = path.relative(path.join(path.dirname(appHome), 'codex-accounts'), runtimeHome).split(path.sep);
  const legacyAccount = account.length === 2 && /^[a-f0-9]{64}$/.test(account[0]!) && /^[a-z0-9_-]{1,40}$/.test(account[1]!);
  const poolAccount = /^\.codex-cindy-[a-f0-9]{12}-[a-f0-9-]{36}$/.test(profile);
  if (runtimeHome !== appHome && !legacyAccount && !poolAccount) return;

  const linkedAppHome = !legacyAccount && !poolAccount
    ? await resolveLinkedAppHomeRoot(appHome)
    : 'default';
  if (linkedAppHome === 'skip') return;

  const root = poolAccount
    ? os.homedir()
    : linkedAppHome === 'linked'
      ? appHome
      : path.dirname(appHome);
  const directory = path.join(runtimeHome, 'rules');
  const resolvedDirectory = await ensureManagedDirectory(root, directory);
  const file = path.join(resolvedDirectory, 'cindy-computer-use.rules');
  try {
    if (!(await fs.lstat(file)).isFile()) throw new Error('Unexpected Codex desktop input rule file');
    const current = await fs.readFile(file, 'utf8');
    if (current === rule) return;
    if (!current.startsWith('# Managed by Cindy.\n')) throw new Error('Codex desktop input rule filename is already in use');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  atomicWriteFileSync(file, rule);
}
