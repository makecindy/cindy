import { createRoot } from 'react-dom/client';
import { installMotionPreferenceMatchMediaShim } from './lib/motionPreference';
import { QuotaTray } from './quota-tray-panel';

installMotionPreferenceMatchMediaShim();

createRoot(document.getElementById('root')!).render(<QuotaTray/>);
