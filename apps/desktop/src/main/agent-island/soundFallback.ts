import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

import {
  DEFAULT_AGENT_ISLAND_SOUND_VOLUME,
  isAgentIslandSoundId,
  normalizeAgentIslandSoundVolume,
  type AgentIslandSoundChoice,
} from '../../shared/agentIsland.js';
import { createLogger } from '../logger.js';

const log = createLogger('agent-island:sound');

function builtinSoundPath(id: string): string {
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'tools', 'agent-island')
    : path.join(app.getAppPath(), 'native', 'agent-island');
  return path.join(base, 'sounds', `${id}.mp3`);
}

export function playAgentIslandSoundWithAfplay(
  sound: AgentIslandSoundChoice,
  volume: number = DEFAULT_AGENT_ISLAND_SOUND_VOLUME,
): void {
  const file = sound.type === 'builtin'
    ? (isAgentIslandSoundId(sound.id) ? builtinSoundPath(sound.id) : null)
    : sound.path;
  if (!file || !fs.existsSync(file)) return;
  const normalizedVolume = normalizeAgentIslandSoundVolume(volume);
  if (normalizedVolume <= 0) return;
  try {
    const child = spawn('/usr/bin/afplay', ['-v', String(normalizedVolume), file], { stdio: 'ignore' });
    child.on('error', (error) => log.warn('afplay failed', error));
    child.unref();
  } catch (error) {
    log.warn('afplay failed', error);
  }
}
