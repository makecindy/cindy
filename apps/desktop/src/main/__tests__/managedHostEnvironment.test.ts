import { expect, it } from 'vitest';
import { managedHostEnvironment, restoreToolCertificates } from '../managedHostEnvironment';

const launched = {
  HOME: '/home/fixture', PATH: '/usr/bin', LC_ALL: 'zh_CN.UTF-8', https_proxy: 'http://proxy', XPC_FLAGS: '0x0',
  CLAUDE_CONFIG_DIR: '/tools/claude', CODEX_HOME: '/tools/codex', CINDY_MANAGED_HANDOVER: '1',
};
const alwaysRemoved = {
  NODE_OPTIONS: '--require /x', NODE_PATH: '/x', ELECTRON_RUN_AS_NODE: '1',
  CINDY_HOST_DATA_DIR: '/x', CINDY_HOST_DRIZZLE_DIR: '/x', XDT_USER_DATA_DIR: '/x',
};
const unknownToMac = {
  NODE_COMPILE_CACHE: '/x', NODE_REPL_EXTERNAL_MODULE: '/x', NODE_V8_COVERAGE: '/x', OPENSSL_CONF: '/x',
  OPENSSL_MODULES: '/x', DYLD_INSERT_LIBRARIES: '/x', MallocStackLogging: '1', UNKNOWN_SETTING: 'x',
};

it('starts the Mac Host with known settings only', () => {
  expect(managedHostEnvironment('darwin', { ...launched, ...alwaysRemoved, ...unknownToMac })).toEqual(launched);
});

it('keeps a company certificate for the tools without letting the Host process start with it', () => {
  const host = managedHostEnvironment('darwin', { ...launched, NODE_EXTRA_CA_CERTS: '/company.pem' });
  expect(host).not.toHaveProperty('NODE_EXTRA_CA_CERTS');
  expect(restoreToolCertificates(host)).toEqual({ ...launched, NODE_EXTRA_CA_CERTS: '/company.pem' });
  expect(restoreToolCertificates({ ...launched })).toEqual(launched);
});

it.each(['win32', 'linux'] as const)('leaves the inherited settings on %s as they were', platform => {
  const kept = { ...launched, ...unknownToMac, NODE_EXTRA_CA_CERTS: '/company.pem' };
  expect(managedHostEnvironment(platform, { ...kept, ...alwaysRemoved })).toEqual(kept);
});
