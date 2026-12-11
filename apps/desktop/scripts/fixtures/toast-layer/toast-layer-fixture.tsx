import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as Dialog from '@radix-ui/react-dialog';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';
import '@/themes/colors';
import { ThemeService } from '@/themes/theme-service';
import { cindyLight } from '@/themes/builtin/cindy-light';
import { cindyDark } from '@/themes/builtin/cindy-dark';
import { ToastContainer } from '@/components/ui/toast/ToastContainer';
import { toast } from '@/lib/toast';
import { addFileTransferToast } from '@/lib/fileTransferToasts';

const counters = { background: 0, accept: 0, download: 0 };
Object.assign(window, { counters });
const params = new URLSearchParams(location.search);
new ThemeService().applyTheme(params.has('dark') ? cindyDark : cindyLight);
document.documentElement.dataset.platform = params.has('win32') ? 'win32' : 'darwin';
const blocking = params.has('blocking');
const outside = (event: { preventDefault(): void }) => {
  if (blocking) event.preventDefault();
};
function emitToasts() {
  toast.error('Selected branch no longer exists. Refresh the list.', { duration: 0 });
  toast.info('Invitation received', {
    duration: 0, placement: 'top-right',
    action: { label: 'Accept', onClick: () => { counters.accept++; }, keepOpen: true },
  });
  addFileTransferToast({
    id: 'download', name: 'example.zip', message: 'example.zip downloaded',
    variant: 'success', createdAt: Date.now(), duration: 0,
    action: { label: 'Open', onClick: () => { counters.download++; } },
  });
}
function Fixture() {
  const [open, setOpen] = useState(false);
  const [nested, setNested] = useState(false);
  return <>
    <main className="flex flex-col items-start gap-4 w-full h-full p-8">
      <h1 className="text-2xl font-semibold">Toast layer regression fixture</h1>
      <p>Production ToastContainer, Radix dialog, and renderer CSS.</p>
      <button id="background" onClick={() => { counters.background++; }}>Background action</button>
      <button id="show" onClick={() => { setOpen(true); if (!params.has('late')) emitToasts(); }}>Show modal</button>
    </main>
    <ToastContainer />
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" id="scrim" />
        <Dialog.Content id="modal" className="modal-panel fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-modal w-[480px] p-6" onPointerDownOutside={outside}>
          <Dialog.Title className="text-lg font-medium">Create Worker</Dialog.Title>
          <Dialog.Description className="mt-4">The dialog stays open after a failed submission.</Dialog.Description>
          <button id="emit" className="mt-5 block" onClick={emitToasts}>Emit notifications</button>
          <button id="nested" className="mt-5 block" onClick={() => setNested(true)}>Open nested dialog</button>
          <Dialog.Close id="close" className="mt-5 block">Close modal</Dialog.Close>
          <Dialog.Root open={nested} onOpenChange={setNested}>
            <Dialog.Portal>
              <Dialog.Overlay id="nested-scrim" className="modal-scrim fixed inset-0 z-modal-nested" />
              <Dialog.Content id="nested-modal" className="modal-panel fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-modal-nested w-[320px] p-6" onPointerDownOutside={outside}>
                <Dialog.Title>Nested dialog</Dialog.Title>
                <Dialog.Description>Nested modal guard</Dialog.Description>
                <Dialog.Close>Close nested</Dialog.Close>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>;
}
void i18n.init({
  lng: 'en',
  resources: { en: { translation: { commonUi: { toastContainer: { ariaLabel: 'Notifications' } } } } },
}).then(() => {
  createRoot(document.getElementById('root')!).render(<I18nextProvider i18n={i18n}><Fixture /></I18nextProvider>);
});
