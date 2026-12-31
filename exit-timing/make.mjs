import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [out, layout] = process.argv.slice(2);
const FILES = 156_285, DIRS = 18_893;
const user = ['owners/a/dialogues/2026-12-01', 'owners/a/bots/b/workspace/drafts', 'owners/a/chat-workspaces/room', 'owners/a/task-copies/projects/p'];
const strict = ['owners/a/ghosts', 'owners/a/bots/b/skills', 'owners/a/session-media', 'node-runtime', 'python-runtime', 'cindy-tools'];
const share = layout === 'chats'
  ? [[user[0], .6], [user[1], .35], ...strict.map(name => [name, .05 / strict.length])]
  : layout === 'strict' ? strict.map(name => [name, 1 / strict.length])
  : [...user, ...strict].map(name => [name, 1 / 10]);
let files = 0, dirs = 0;
for (const [area, part] of share) {
  const wantDirs = Math.round(DIRS * part), wantFiles = Math.round(FILES * part);
  const per = Math.ceil(wantFiles / wantDirs);
  let left = wantFiles;
  for (let i = 0; i < wantDirs; i++) {
    const dir = join(out, area, 'p' + (i % 40), 'lib' + (Math.floor(i / 40) % 20), 'd' + Math.floor(i / 800));
    mkdirSync(dir, { recursive: true }); dirs++;
    for (let n = 0; n < per && left > 0; n++, left--) { writeFileSync(join(dir, 'file-' + i + '-' + n + '.js'), 'x'); files++; }
  }
}
console.log(layout, { files, dirs });
