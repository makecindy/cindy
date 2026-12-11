import { useTranslation } from 'react-i18next';
import type { InputHandoffSnapshot } from '@cindy/device-link';
import { mountPage } from '../../ui-page/harness';
import { Button } from '../../../src/renderer/components/ui/button';
import { InputHandoffDialog } from '../../../src/renderer/features/input-handoff/InputHandoffDialog';
import { InputHandoffCard } from '../../../src/renderer/features/input-handoff/InputHandoffCard';
import { InputHandoffStepForm } from '../../../src/renderer/features/input-handoff/InputHandoffStepForm';

function Form({ count, description = false, clockError = false }: { count: number; description?: boolean; clockError?: boolean }) {
  const { t } = useTranslation();
  const snapshot: InputHandoffSnapshot = {
    kind: 'input_handoff', requestId: 'fixture', revision: 1, phase: 'ready',
    purpose: 'Account verification', stepNumber: 1,
    ...(description ? { purpose: '请填写用于完成验证的账号信息。'.repeat(20).slice(0, 200), note: '这些内容只用于当前页面的验证，请核对页面来源后填写。'.repeat(25).slice(0, 500), command: 'test-command --synthetic-input-only', agentControlled: true } : {}),
    source: clockError ? { app: 'ssh' } : { app: 'Browser', origin: 'https://example.test' },
    ...(clockError ? { command: 'ssh synthetic-user@host.example', purpose: 'SSH password' } : {}),
    controls: Array.from({ length: count }, (_, i) => ({
      id: `field-${i}`, kind: 'text', label: clockError ? 'Password' : i === 0 ? 'Account' : i === 1 ? 'Password' : `Field ${i + 1}`,
      contentType: clockError ? 'password' : i === 0 ? 'username' : i === 1 ? 'password' : 'text',
    })),
  };
  return <InputHandoffDialog open snapshot={snapshot} inputBlocked={false} error={clockError ? t('inputHandoff.error.clockSkew') : null} onClose={() => {}}
    footer={<Button type="submit" form="handoff-fixture" data-input-handoff-continue="" className="w-full">{t('inputHandoff.action.continue')}</Button>}>
    <InputHandoffStepForm formId="handoff-fixture" snapshot={snapshot} busy={false} inputBlocked={false} onSubmit={async () => true} />
  </InputHandoffDialog>;
}

function Verification() {
  const { t } = useTranslation();
  return <InputHandoffCard sessionId="verification-fixture" snapshot={{
    kind: 'input_handoff', requestId: 'synthetic', revision: 1, phase: 'ready', stepNumber: 1,
    purpose: t('antigravityVerification.title'), note: t('antigravityVerification.note'), controls: [],
    source: { app: 'Cindy', origin: 'https://example.test' }, picture: true, qr: 'scan', accountVerification: true,
  }} />;
}

void mountPage({ host: ctx => ({ maker: { getInputHandoffPicture: async () => ctx.data.picture },
  deviceLink: { listDevices: async () => [], onRemotePush: () => () => {} } }), render: (ctx) => ctx.case === 'verification' ? <Verification /> : <Form count={Number(ctx.data.count)} description={Boolean(ctx.data.description)} clockError={Boolean(ctx.data.clockError)} /> });
