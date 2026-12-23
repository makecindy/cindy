import type { ToolArtifact } from '../managed-tools/types.js';

export const GH_VERSION = '2.108.0';
export const PREVIOUS_GH_VERSION = '2.101.0';
export type GhVersion = typeof GH_VERSION | typeof PREVIOUS_GH_VERSION;
const hashes: Record<GhVersion, Record<string, string>> = {
  [PREVIOUS_GH_VERSION]: {
    'darwin-arm64': 'e4303e39d8f07141c4bad4b99b01079f05029c59b27076e8fbc825c985ecdd8b',
    'darwin-x64': 'a6fd66c88e2f07d6e4e058173db341d07dd74d58cf8f19ae668293d2bb614ca3',
    'linux-arm64': 'b57e8063f18862647c9d22727c32e9da1b963f8bf9db648fe123a6975695640f',
    'linux-x64': '9bca2d1c16825f109907a23307628a2f0698fbf99662b73a5cf0b020293072b8',
    'win32-arm64': 'e6cbb2d4afdad3e70f3d38b8d1ebaa3a0870a897cfc0e4cf569826710b96b4fd',
    'win32-x64': 'bc6c814367b193cd8e713611d61e36013c0ef843b8f516458fe3eda039192794',
  },
  [GH_VERSION]: {
    'darwin-arm64': '1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509',
    'darwin-x64': '6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4',
    'linux-arm64': '46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02',
    'linux-x64': '09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e',
    'win32-arm64': 'b5c83ab9c836e89ebbe779902495565903b9eddf98688c7bf4af8898693c087e',
    'win32-x64': 'fbf16c540c4c167fd0b55da15e52cd62ee47a36bdb54e3092583699eff301ef7',
  },
};
export function ghArtifact(
  platform: string,
  arch: string,
  version: GhVersion = GH_VERSION,
): ToolArtifact | undefined {
  const host = `${platform}-${arch}`;
  const sha256 = hashes[version][host];
  if (!sha256) return;
  const os = platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'windows' : 'linux';
  const name = `gh_${version}_${os}_${arch === 'x64' ? 'amd64' : arch}`;
  const format = platform === 'linux' ? 'tar.gz' : 'zip';
  return {
    id: 'gh',
    version,
    host,
    sha256,
    format,
    url: `https://github.com/cli/cli/releases/download/v${version}/${name}.${format}`,
    executable: platform === 'win32' ? 'bin/gh.exe' : `${name}/bin/gh`,
  };
}
