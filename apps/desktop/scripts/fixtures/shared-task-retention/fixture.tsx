import { useState } from 'react';
import { SharedTaskOfflineRetention } from '../../../src/renderer/features/device-link/SharedTaskOfflineRetention';
import { mountPage } from '../../ui-page/harness';

function RetentionFixture({ permanent }: { permanent: boolean }) {
  const [value, setValue] = useState({ minutes: 30, permanent });
  return <div className="grid h-full place-items-center bg-[var(--surface)] p-4">
    <div className="w-full max-w-sm rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-5">
      <SharedTaskOfflineRetention value={value} busy={false} onSave={setValue} />
    </div>
  </div>;
}

void mountPage({ render: ctx => <RetentionFixture permanent={ctx.case === 'permanent'} /> });
