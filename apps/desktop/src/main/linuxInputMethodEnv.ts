import { createLogger, type Logger } from './logger';

const log = createLogger('startup-diagnostics');

const LINUX_INPUT_METHOD_ENV_VARS: ReadonlyArray<readonly [string, string]> = [
  ['GTK_IM_MODULE', 'gtk'],
  ['XMODIFIERS', 'xmodifiers'],
  ['QT_IM_MODULE', 'qt'],
  ['SDL_IM_MODULE', 'sdl'],
];

export function linuxInputMethodEnvCodes(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | null {
  if (platform !== 'linux') return null;
  return LINUX_INPUT_METHOD_ENV_VARS.map(([key, name]) => {
    const value = env[key];
    return `im_env_${name}_${typeof value === 'string' && value.trim().length > 0 ? 'present' : 'missing'}`;
  }).join(',');
}

export function logLinuxInputMethodEnv(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  logger: Pick<Logger, 'info'> = log,
): void {
  const codes = linuxInputMethodEnvCodes(platform, env);
  if (!codes) return;
  logger.info(`stage=startup reason=${codes}`);
}
