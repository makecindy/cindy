import { androidUpdateDismissAction, type AndroidInstallPhase } from './androidInstallController';

export interface AndroidUpdatePresentation {
  note: 'permission' | 'denied' | 'error' | null;
  progress: { value: number | null; label: 'downloading' | 'installing' } | null;
  ready: boolean;
  primary: { label: 'updateNow' | 'grantAndUpdate' | 'grantAgain' | 'install' | 'retry'; busy: boolean } | null;
  dismiss: 'later' | 'cancel';
  browser: boolean;
}

export function presentAndroidUpdate(phase: AndroidInstallPhase, progress: number | null): AndroidUpdatePresentation {
  const base: AndroidUpdatePresentation = { note: null, progress: null, ready: false, primary: null, dismiss: androidUpdateDismissAction(phase), browser: false };
  switch (phase) {
    case 'offer':
      return { ...base, primary: { label: 'updateNow', busy: false } };
    case 'permission':
      return { ...base, primary: { label: 'updateNow', busy: true } };
    case 'permission-required':
      return { ...base, note: 'permission', primary: { label: 'grantAndUpdate', busy: false }, browser: true };
    case 'permission-denied':
      return { ...base, note: 'denied', primary: { label: 'grantAgain', busy: false }, browser: true };
    case 'downloading':
      return { ...base, progress: { value: progress, label: 'downloading' } };
    case 'installing':
      return { ...base, progress: { value: 1, label: 'installing' } };
    case 'ready':
      return { ...base, ready: true, primary: { label: 'install', busy: false }, browser: true };
    case 'error':
      return { ...base, note: 'error', primary: { label: 'retry', busy: false }, browser: true };
    case 'idle':
      return base;
  }
}

export function indeterminateSweepRange(animating: boolean, segment: number, width: number): [number, number] {
  return animating ? [-segment, width] : [0, 0];
}
