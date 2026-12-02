import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { BotDeleteDialog } from '../../../src/renderer/features/bots/BotDeleteDialog';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';

function Fixture() {
  const [open, setOpen] = useState(true);
  return <>
    {open && <BotDeleteDialog bot={{ id: 'fixture-bot', name: 'Filo' } as never} onOpenChange={setOpen} onDeleted={() => {}} />}
    <ToastContainer />
  </>;
}

void mountPage({
  host: { maker: { runBotLifecycleAction: async (request: { botId: string; action: string; confirmName?: string; keepTaskHistory?: boolean; worktreeDisposition?: string }) => {
    if (request.botId !== 'fixture-bot' || request.action !== 'delete' || request.confirmName !== 'Filo' ||
        request.keepTaskHistory !== true || request.worktreeDisposition !== 'retain') throw new Error('Unexpected lifecycle request');
    return { botId: request.botId, action: 'delete', status: 'deleted',
      affected: { sessions: 0, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 },
      warnings: ['COMPANION_LOCAL_COPY_DELETED'] };
  } } },
  render: () => <Fixture />,
});
