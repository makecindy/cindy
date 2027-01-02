import { providerShareManagementCommand } from '@/features/provider-group/providerManagement';
import { removeProviderSharePendingRequest } from './providerShareStore';

export async function decideProviderShareRequest(
  action: 'approve' | 'reject', requestId: string, deviceId?: string,
): Promise<void> {
  await providerShareManagementCommand({ action, requestId }, deviceId);
  removeProviderSharePendingRequest(requestId);
}
