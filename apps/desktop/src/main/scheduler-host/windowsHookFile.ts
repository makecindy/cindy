import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { windowsRelativeFileScript } from '../cindy-brain/libraryDirFd.js';

const script = windowsRelativeFileScript(String.raw`
  public static int Run(string[] parts, int depth, string anchor, string mode, byte[] content) {
    var handles = new System.Collections.Generic.List<SafeFileHandle>();
    IntPtr parent = GetStdHandle(-12);
    try {
      for (int i=0; i<parts.Length; i++) {
        BY_HANDLE_FILE_INFORMATION info;
        if (i==depth && (!GetFileInformationByHandle(parent, out info) ||
            info.VolumeSerialNumber+":"+(((ulong)info.FileIndexHigh<<32)|info.FileIndexLow)!=anchor)) return 1;
        bool dir = i < parts.Length-1;
        uint access = FILE_READ_ATTRIBUTES | SYNCHRONIZE |
          (dir ? FILE_TRAVERSE : mode=="read" ? 1u : FILE_WRITE_DATA);
        uint disposition = mode=="create" && i>=depth ? (dir ? FILE_OPEN_IF : FILE_CREATE) : FILE_OPEN;
        RelativeOpen opened = CreateRelative(parent, parts[i], dir, disposition, access, caseInsensitive: true);
        if (mode=="read" && opened.Status==RelativeStatus.Missing) return 20;
        if (!dir && mode=="create" && opened.Status==RelativeStatus.Collision) return 21;
        if (opened.Status!=RelativeStatus.Ok) return 1;
        handles.Add(opened.Handle);
        parent = opened.Handle.DangerousGetHandle();
        if (!dir) {
          if (!GetFileInformationByHandle(parent, out info) || info.NumberOfLinks!=1) return 1;
          using (var stream = new System.IO.FileStream(opened.Handle, mode=="read" ? System.IO.FileAccess.Read : System.IO.FileAccess.Write)) {
            if (mode=="read") {
              byte[] buffer = new byte[65536];
              int size = stream.Read(buffer,0,buffer.Length);
              Console.Write(Convert.ToBase64String(buffer,0,size));
            } else {
              stream.SetLength(0);
              stream.Write(content,0,content.Length);
            }
          }
        }
      }
      return 0;
    } finally { for (int i=handles.Count-1;i>=0;i--) handles[i].Dispose(); }
  }`, String.raw`
try {
  $r = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())))
  $code = [CindyRelativeFiles]::Run([string[]]$r.parts,$r.depth,$r.anchor,$r.mode,[Convert]::FromBase64String($r.content))
  exit $code
} catch { exit 1 }`);

export function windowsHookFile(volume: string, parts: string[], depth: number, anchor: string, mode: string, content?: string) {
  if (!/^[A-Za-z]:\\$/.test(volume) && !/^\\\\[^?.\\][^\\]*\\[^\\]+\\$/.test(volume)) throw Error('Invalid hook volume');
  if (parts.some(p => /[:<>|"?*]|[. ]$/.test(p) || /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw Error('Invalid hook path');
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const request = JSON.stringify({ parts, depth, anchor, mode, content: Buffer.from(content ?? '').toString('base64') });
  const payload = Buffer.from(request).toString('base64') + '\n';
  const volumeFd = fs.openSync(volume, 'r');
  try {
    const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      stdio: ['pipe', 'pipe', volumeFd], windowsHide: true, timeout: 30000, input: payload, encoding: 'utf8',
    });
    if (result.status === 20 || result.status === 21) return null;
    if (result.status !== 0) throw result.error ?? Error('Unsafe or unavailable hook file');
    return Buffer.from(result.stdout, 'base64').toString('utf8');
  } finally { fs.closeSync(volumeFd); }
}
