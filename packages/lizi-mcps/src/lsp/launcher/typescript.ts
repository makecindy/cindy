import type { LiziMcpLogger } from '../../types.js';
import type { NpmInstaller } from '../installer/npm-installer.js';
import { LspServerProcess } from '../server/lsp-server-process.js';
import type { LanguageServerLauncher } from './base.js';

export class TypescriptLauncher implements LanguageServerLauncher {
  readonly language = 'typescript';

  constructor(private readonly logger: LiziMcpLogger) {}

  async launch(workdir: string, installer: NpmInstaller): Promise<LspServerProcess> {
    const nodeExecutable = await installer.resolveNodeExecutable();
    const cliPath = await installer.ensureTypescriptLanguageServer(workdir);
    const proc = new LspServerProcess({
      command: nodeExecutable,
      args: [cliPath, '--stdio'],
      cwd: workdir,
      env: installer.buildChildEnv(nodeExecutable),
      logger: this.logger,
    });
    proc.spawn();
    return proc;
  }
}
