import { useTranslation } from 'react-i18next';
import { mountPage } from '../../ui-page/harness';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { checkForUpdateWithToast } from '../../../src/renderer/lib/checkForUpdateWithToast';

type Progress = { failed: boolean; error?: string; total: number };
let reportProgress: ((progress: Progress) => void) | undefined;

function Page() {
  const { t } = useTranslation();
  return (
    <main className="flex h-screen items-end justify-start bg-content-area p-6">
      <button type="button" className="text-sm" onClick={() => void checkForUpdateWithToast(t)}>
        {t('titleBar.menuItems.checkForUpdates')}
      </button>
      <ToastContainer />
    </main>
  );
}

void mountPage({
  cases: ['default', 'network'],
  host: (ctx) => ({
    appVersion: '1.3.0',
    onAppUpdateProgress: (listener: (progress: Progress) => void) => {
      reportProgress = listener;
      return () => { reportProgress = undefined; };
    },
    checkForUpdate: async () => {
      reportProgress?.({ failed: true, error: ctx.case === 'network' ? 'NETWORK' : 'DISK', total: 1_280_000_000 });
      return { result: 'download_failed' };
    },
  }),
  render: () => <Page />,
});
