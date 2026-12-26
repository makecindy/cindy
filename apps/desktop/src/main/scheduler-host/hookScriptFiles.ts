import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { windowsHookFile } from './windowsHookFile.js';

type Mode = 'read' | 'replace' | 'create';
const { O_RDONLY, O_WRONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_EXCL, O_CREAT } = fs.constants;
const identity = (stat: fs.BigIntStats) => stat.dev + ':' + stat.ino;

const darwinScript = String.raw`
use strict;
use warnings;
use Fcntl qw(:DEFAULT :mode);
use Errno qw(ENOENT EEXIST);
my ($mode, $anchor, $count, @parts) = @ARGV;
my $leaf = pop @parts;
chdir '/' or die "root";
for my $i (0 .. scalar @parts) {
  if ($i == $count) {
    my @s = stat '.';
    die "directory changed" unless "$s[0]:$s[1]" eq $anchor;
  }
  last if $i == @parts;
  my $name = $parts[$i];
  if (!sysopen(my $probe, $name, O_RDONLY|O_DIRECTORY|O_NOFOLLOW)) {
    die "unsafe directory" unless $! == ENOENT;
    exit 20 if $mode eq 'read';
    die "missing directory" unless $mode eq 'create' && $i >= $count;
    mkdir($name, 0777) or $! == EEXIST or die "mkdir";
  }
  sysopen(my $dir, $name, O_RDONLY|O_DIRECTORY|O_NOFOLLOW) or die "directory";
  chdir $dir or die "chdir";
}
my $flags = $mode eq 'read' ? O_RDONLY : O_WRONLY;
$flags |= O_CREAT|O_EXCL if $mode eq 'create';
sysopen(my $file, $leaf, $flags|O_NOFOLLOW|O_NONBLOCK, 0666) or do {
  exit 20 if $mode eq 'read' && $! == ENOENT;
  exit 21 if $mode eq 'create' && $! == EEXIST;
  die "unsafe script";
};
my @s = stat $file;
die "unsafe script" unless S_ISREG($s[2]) && $s[3] == 1;
if ($mode eq 'read') {
  sysread($file, my $text, 65536) // die "read";
  print STDOUT $text;
} else {
  truncate($file, 0) or die "truncate";
  local $/;
  my $text = <STDIN>;
  print {$file} $text or die "write";
  close $file or die "close";
}
`;

function linuxFile(parts: string[], anchor: string, depth: number, mode: Mode, content?: string) {
  const dirs = [fs.openSync('/', O_RDONLY | O_DIRECTORY)];
  try {
    for (let i = 0; i < parts.length; i++) {
      const parent = dirs[dirs.length - 1];
      if (i === depth && identity(fs.fstatSync(parent, { bigint: true })) !== anchor) throw Error('Hook directory changed');
      const target = '/proc/self/fd/' + parent + '/' + parts[i];
      if (i < parts.length - 1) {
        try {
          dirs.push(fs.openSync(target, O_RDONLY | O_DIRECTORY | O_NOFOLLOW));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          if (mode === 'read') return null;
          if (mode !== 'create' || i < depth) throw err;
          try { fs.mkdirSync(target); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
          dirs.push(fs.openSync(target, O_RDONLY | O_DIRECTORY | O_NOFOLLOW));
        }
        continue;
      }
      const flags = mode === 'read' ? O_RDONLY : mode === 'create' ? O_WRONLY | O_EXCL | O_CREAT : O_WRONLY;
      let file: number;
      try { file = fs.openSync(target, flags | O_NOFOLLOW | O_NONBLOCK); } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if ((mode === 'create' && code === 'EEXIST') || (mode === 'read' && code === 'ENOENT')) return null;
        throw e;
      }
      try {
        const st = fs.fstatSync(file, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n) throw Error('Unsafe hook script');
        if (mode === 'read') {
          const buf = Buffer.alloc(65536);
          return buf.toString('utf8', 0, fs.readSync(file, buf));
        }
        fs.ftruncateSync(file, 0);
        fs.writeFileSync(file, content!, 'utf8');
        return '';
      } finally { fs.closeSync(file); }
    }
    throw Error('Missing hook script');
  } finally { for (const fd of dirs.reverse()) fs.closeSync(fd); }
}

export function pinHookDirectory(directory: string) {
  let physical = path.resolve(directory);
  if (process.platform === 'darwin') physical = physical.replace(/^\/(var|tmp|etc)(?=\/|$)/, '/private/$1');
  const volume = path.parse(physical).root;
  const parts = physical.slice(volume.length).split(path.sep).filter(Boolean);
  if (process.platform === 'win32' && parts.some(p => /[:<>|"?*]|[. ]$/.test(p))) throw Error('Invalid hook directory');
  let depth = parts.length;
  let fd: number;
  for (;;) {
    try {
      fd = fs.openSync(path.join(volume, ...parts.slice(0, depth)), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || !depth) throw err;
      depth--;
    }
  }
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) throw Error('Invalid hook directory');
    const anchor = identity(stat);
    return {
      directoryIdentity: depth === parts.length ? anchor : null,
      close: () => fs.closeSync(fd),
      async access(name: string, mode: Mode, content?: string): Promise<string | null> {
        if (name !== path.basename(name) || !name.endsWith('.mjs') || /[\\/:\0]/.test(name)) throw Error('Invalid hook script name');
        const segments = [...parts, name];
        if (process.platform === 'linux') return linuxFile(segments, anchor, depth, mode, content);
        if (process.platform === 'win32') return windowsHookFile(volume, segments, depth, anchor, mode, content);
        if (process.platform !== 'darwin') throw Error('Unsupported hook script filesystem');
        return new Promise<string | null>((resolve, reject) => {
          const child = execFile('/usr/bin/perl', ['-e', darwinScript, '--', mode, anchor, String(depth), ...segments],
            { encoding: 'utf8', timeout: 10000, env: { PATH: '/usr/bin:/bin' } }, (error, stdout, stderr) => {
              const missing = mode === 'read' && error?.code === 20;
              const occupied = mode === 'create' && error?.code === 21;
              if ((missing || occupied) && !stderr) resolve(null);
              else if (error) reject(Error('Unsafe or unavailable hook script: ' + stderr.trim()));
              else resolve(stdout);
            });
          child.stdin?.on('error', error => {
            if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
          });
          child.stdin?.end(content ?? '');
        });
      },
    };
  } catch (e) { fs.closeSync(fd); throw e; }
}
