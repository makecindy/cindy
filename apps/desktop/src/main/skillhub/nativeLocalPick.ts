import path from 'node:path';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isValidImportSkillName } from './importLocalSkill.pure.js';
import { inspectSkillInstallRoot } from './installStage.js';

/** Selection happens in trusted Main. Closing the picker sends no request. */
export async function runNativeSkillPicker(ports: {
  check(): void;
  pick(): Promise<{ canceled: boolean; filePaths: string[] }>;
  inspect(filePath: string): Promise<unknown>;
}) {
  ports.check();
  const { canceled, filePaths } = await ports.pick();
  if (canceled || !filePaths[0]) return { success: true, canceled: true };
  ports.check();
  return ports.inspect(filePaths[0]);
}

export async function runNativeSkillDestinationPicker(args: readonly unknown[], ports: {
  check(): void;
  pick(): Promise<{ canceled: boolean; filePaths: string[] }>;
  authorize(selection: { directory: string; root: string; identity: string; name: string }): Promise<unknown>;
}) {
  const [name] = args;
  if (args.length !== 1 || typeof name !== 'string' || !isValidImportSkillName(name)) {
    throwIpcError('INVALID_PARAMS', 'Invalid Skill name');
  }
  return runNativeSkillPicker({ ...ports, inspect(filePath) {
    if (!path.isAbsolute(filePath)) throwIpcError('PRECONDITION_FAILED', 'Selected Skill directory is unavailable');
    const directory = path.resolve(filePath);
    return ports.authorize({ directory, ...inspectSkillInstallRoot(directory), name });
  } });
}
