import React, { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { ConfirmDialogProvider } from '../../src/renderer/components/ui/confirm-dialog-provider';
import { GhostConfirmDialogHost } from '../../src/renderer/cindy-brain/GhostConfirmDialogHost';
void i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: { 'settings.ghosts.confirm.dialogTitle': 'Plugin confirmation' } } }, initAsync: false });
function Ready() { useEffect(() => { (window as unknown as { fixture: { ready(): void } }).fixture.ready(); }, []); return null; }
createRoot(document.getElementById('root')!).render(<ConfirmDialogProvider><GhostConfirmDialogHost /><Ready /><main><h1>Anonymous lifecycle verification</h1><input id="draft" defaultValue="anonymous draft unchanged" /></main></ConfirmDialogProvider>);
