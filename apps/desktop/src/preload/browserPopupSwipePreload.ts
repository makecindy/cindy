import { ipcRenderer } from 'electron';
import { RSB_POPUP_SWIPE_ENABLE_CHANNEL } from '../shared/navigationGestures';
import { installGuestSwipeNavigation } from './guestSwipeNavigation';

if (process.isMainFrame) {
  ipcRenderer.once(RSB_POPUP_SWIPE_ENABLE_CHANNEL, () => {
    installGuestSwipeNavigation({
      navigatePopupHistory: (direction) => window.history.go(direction === 'back' ? -1 : 1),
    });
  });
}
