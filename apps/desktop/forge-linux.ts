import fs from 'node:fs';
import path from 'node:path';
import { MakerDeb, debianArch, type MakerDebConfig } from '@electron-forge/maker-deb';
import type { MakerOptions } from '@electron-forge/maker-base';
import { CINDY_MIME_TYPE, SHARE_MIME_TYPE } from './src/shared/fileTypes';

export const LINUX_FILE_MIME_TYPES = [CINDY_MIME_TYPE, SHARE_MIME_TYPE] as const;

export const LINUX_DEB_RECOMMENDS = ['python3-gi'] as const;

export function linuxDebRecommends(): string[] {
  return [...LINUX_DEB_RECOMMENDS];
}

export function linuxDesktopMimeTypes(schemes: readonly string[]): string[] {
  return [...schemes.map((scheme) => `x-scheme-handler/${scheme}`), ...LINUX_FILE_MIME_TYPES];
}

export function stageSharedMimeInfoXml(
  stagingDir: string,
  packageName: string,
  xmlSourcePath: string,
): string {
  if (!/^[a-z0-9][a-z0-9.+-]*$/.test(packageName)) {
    throw new Error(`Invalid Debian package name for MIME XML: ${packageName}`);
  }
  const destDir = path.join(stagingDir, 'usr', 'share', 'mime', 'packages');
  const dest = path.join(destDir, `${packageName}.xml`);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
  fs.copyFileSync(xmlSourcePath, dest);
  fs.chmodSync(dest, 0o644);
  return dest;
}

export interface CindyMakerDebConfig extends MakerDebConfig {
  sharedMimeInfoXml?: string;
}

type DebianInstallerInstance = {
  readonly stagingDir: string;
  readonly appIdentifier: string;
  readonly defaults?: { recommends?: string[] };
  readonly options: { packagePaths: string[]; depends?: string[]; recommends?: string[] };
  generateDefaults(): Promise<unknown>;
  generateOptions(): unknown;
  createStagingDir(): Promise<unknown>;
  createContents(): Promise<unknown>;
  createPackage(): Promise<unknown>;
  movePackage(): Promise<unknown>;
};

type DebianInstallerConstructor = new (data: Record<string, unknown>) => DebianInstallerInstance;

export class CindyMakerDeb extends MakerDeb {
  private readonly sharedMimeInfoXml: string;

  constructor(config: CindyMakerDebConfig, platforms?: string[]) {
    const { sharedMimeInfoXml, ...debConfig } = config;
    super(debConfig, platforms);
    this.sharedMimeInfoXml =
      sharedMimeInfoXml ?? path.join(__dirname, 'resources', 'linux', 'cindy-mime.xml');
  }

  createInstaller(
    dir: string,
    outDir: string,
    targetArch: MakerOptions['targetArch'],
  ): DebianInstallerInstance {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const debianInstaller = require('electron-installer-debian') as {
      Installer: DebianInstallerConstructor;
    };
    return new debianInstaller.Installer({
      options: {},
      ...this.config,
      arch: debianArch(targetArch),
      src: dir,
      dest: outDir,
      rename: (dest: string) =>
        path.join(
          dest,
          '<%= name %>_<%= version %><% if (revision) { %>-<%= revision %><% } %>_<%= arch %>.deb',
        ),
      logger: () => undefined,
    });
  }

  override async make({ dir, makeDir, targetArch }: MakerOptions): Promise<string[]> {
    const outDir = path.resolve(makeDir, 'deb', targetArch);
    await this.ensureDirectory(outDir);
    const installer = this.createInstaller(dir, outDir, targetArch);
    await installer.generateDefaults();
    installer.generateOptions();
    await installer.createStagingDir();
    await installer.createContents();
    stageSharedMimeInfoXml(installer.stagingDir, installer.appIdentifier, this.sharedMimeInfoXml);
    await installer.createPackage();
    await installer.movePackage();
    return installer.options.packagePaths;
  }
}

export function stageLinuxBuildInfo(
  buildPath: string, platform: string, arch: string, version: string, region: string,
): void {
  if (platform !== 'linux') return;
  if (!['x64', 'arm64'].includes(arch) || !['global', 'cn', 'dev'].includes(region)
    || !/^[0-9]+\.[0-9]+\.[0-9]+([+-][A-Za-z0-9.-]+)?$/.test(version)) {
    throw new Error('Invalid Linux build identity');
  }
  fs.writeFileSync(path.join(buildPath, 'resources', 'linux-build-info'),
    `cindy-linux-v1\n${version}\n${arch}\n${region}\n${region === 'dev' ? 'CindyDev' : 'Cindy'}\n`);
}
