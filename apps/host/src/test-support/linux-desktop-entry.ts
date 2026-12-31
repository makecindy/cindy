import { createCipheriv, createDecipheriv, pbkdf2Sync } from 'node:crypto';
import fs from 'node:fs';
import {
  answerLinuxCredentialRequest, hasLinuxDesktopSession, type LinuxCredentialAnswer, type LinuxCredentialWallet,
} from '../../../desktop/src/main/linuxCredentialHelperCore.js';

export interface FakeWallet {
  readonly backend: LinuxCredentialWallet | 'basic_text';
  readonly state: 'open' | 'locked' | 'hang' | 'silent' | 'endless';
  readonly secret: string;
  readonly leavesFiles?: boolean;
}

function seal(secret: string) {
  const key = pbkdf2Sync(secret, 'saltysalt', 1, 16, 'sha1');
  const iv = Buffer.alloc(16, 0x20);
  return {
    encryptString(value: string) {
      const cipher = createCipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([Buffer.from('v11'), cipher.update(value, 'utf8'), cipher.final()]);
    },
    decryptString(value: Buffer) {
      const cipher = createDecipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([cipher.update(value.subarray(3)), cipher.final()]).toString('utf8');
    },
  };
}

const [walletFile, launchFile, ...args] = process.argv.slice(2);
const wallet = JSON.parse(fs.readFileSync(walletFile, 'utf8')) as FakeWallet;
const profile = args.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length) ?? '';
fs.writeFileSync(profile + '/used', '');
if (wallet.leavesFiles) {
  fs.mkdirSync(profile + '/kept');
  fs.writeFileSync(profile + '/kept/file', '');
  fs.chmodSync(profile + '/kept', 0o500);
}
fs.appendFileSync(launchFile, JSON.stringify({ args, env: process.env, profile, pid: process.pid }) + '\n');
const input = fs.readFileSync(0, 'utf8');
if (wallet.state === 'hang') setInterval(() => {}, 1000);
else if (wallet.state === 'endless') {
  const more = () => { while (process.stdout.write('x'.repeat(1024 * 1024))); };
  process.stdout.on('drain', more);
  more();
} else if (wallet.state !== 'silent') {
  const answer: LinuxCredentialAnswer = hasLinuxDesktopSession(process.env)
    ? answerLinuxCredentialRequest(input, {
      ...seal(wallet.secret),
      isEncryptionAvailable: () => wallet.state === 'open',
      getSelectedStorageBackend: () => wallet.backend,
    })
    : { error: 'no-session' };
  process.stdout.write(JSON.stringify(answer));
}
