import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  botProfileDir, ensureBotWorkspaceDir, migrateBotSkillsIntoProfileFolder,
} from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';

const [mode, owner, legacy, botId] = process.argv.slice(2);
const home = botProfileDir(owner, botId);

if (mode === 'workspace') {
  const symlink = fs.promises.symlink;
  fs.promises.symlink = async (target, link, type) => {
    if (link === path.join(home, 'workspace')) {
      await fs.promises.writeFile(path.join(String(target), 'note.md'), 'retained workspace note');
      process.exit(82);
    }
    return symlink(target, link, type);
  };
  await ensureBotWorkspaceDir(owner, botId, legacy);
} else {
  assert.equal(mode, 'skills');
  const copy = fs.promises.copyFile;
  fs.promises.copyFile = async (source, target, flags) => {
    await copy(source, target, flags);
    if (path.basename(String(target)) === 'SKILL.md') process.exit(83);
  };
  await migrateBotSkillsIntoProfileFolder(owner, botId, legacy, undefined, {
    ownerId: 'fixture-owner', assertWritable() {}, async verifyBot() {}, async readProjectMode() { return false; },
  });
}

assert.fail('Migration completed without reaching the interruption point');
