import { loadSsh2 } from './loadSsh2.js';

export interface OpenSshKeyPair {
  privateKey: string;
  publicKey: string;
}

const CANONICAL_ED25519_BLOB = /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-P][A-Za-z0-9+/]{42}$/;
const MAX_ATTEMPTS = 8;

type Generate = (comment: string) => Promise<{ public: string; private: string }>;

const ssh2Generate: Generate = async (comment) => {
  const { default: ssh2 } = await loadSsh2();
  return new Promise((resolve, reject) => {
    ssh2.utils.generateKeyPair('ed25519', { comment }, (error, pair) => {
      if (error) reject(error);
      else resolve(pair);
    });
  });
};

export async function generateOpenSshEd25519KeyPair(comment: string, generate: Generate = ssh2Generate): Promise<OpenSshKeyPair> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const pair = await generate(comment);
    const [type, blob] = pair.public.trim().split(/\s+/);
    if (type !== 'ssh-ed25519' || !blob) throw new Error('generated public key is not ssh-ed25519');
    if (!CANONICAL_ED25519_BLOB.test(blob)) continue;
    return { privateKey: pair.private, publicKey: `ssh-ed25519 ${blob}` };
  }
  throw new Error('could not generate a canonical ssh-ed25519 key');
}
