import { beforeEach, expect, it, vi } from 'vitest';

// Unit: only the compiled allowlist enters the remote settings management call table.
import {
  cloudManagementProviderRegistry,
  hasCloudManagementCall,
  registerCloudDomainCall,
  registerCloudImCall,
  registerPrivateCloudManagementCall,
} from '../managementCalls';

const names = [
  'maker:provider:list',
  'telegramBot:get-status',
  'maker:mcp:custom:list',
  'cloud:provider:key-replace',
];
const native = { handle: vi.fn() };
function registerAll() {
  cloudManagementProviderRegistry(native).handle(names[0]!, () => null);
  registerCloudImCall(names[1]!, () => null);
  registerCloudDomainCall(names[2]!, () => null);
  registerPrivateCloudManagementCall(names[3]!, () => null);
}
beforeEach(() => native.handle.mockClear());

it('captures the listed remote settings calls on any desktop and rejects unlisted channels', () => {
  registerAll();
  registerCloudDomainCall('safe-storage-read', () => null);
  expect(native.handle).toHaveBeenCalledTimes(1);
  expect(names.filter(hasCloudManagementCall)).toEqual(names);
  expect(hasCloudManagementCall('safe-storage-read')).toBe(false);
});
