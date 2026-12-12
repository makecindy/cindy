import { useTranslation } from 'react-i18next';
import { mountPage } from '../../ui-page/harness';
import { PermissionPrompt } from '../../../src/renderer/components/new-chat/PermissionPrompt';
import {
  PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL,
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
} from '../../../src/shared/providerShareCredentialConsent';

declare global {
  interface Window {
    sharedProviderTrustFixtureAnswers?: CCAgentPermissionResult[];
  }
}

window.sharedProviderTrustFixtureAnswers = [];

function Fixture() {
  const { t } = useTranslation();
  return (
    <main className="flex h-screen flex-col justify-end bg-[var(--surface)] p-5 text-[var(--text-primary)]">
      <PermissionPrompt
        permission={{
          requestId: 'fixture-shared-credential-1',
          toolName: 'Read',
          input: { file_path: '/workspace/project/.env.local' },
          description: t('newChat.sharedProviderCredential.descriptionWithOwner', { name: 'Alex' }),
          suggestions: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL, PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
          sharedProviderTrust: { ownerName: 'Alex', providerLabel: 'Antigravity' },
        }}
        onRespond={(result) => {
          window.sharedProviderTrustFixtureAnswers?.push(result);
        }}
      />
    </main>
  );
}

void mountPage({
  route: '/chat/fixture-shared-provider-trust',
  render: () => <Fixture />,
});
