import * as nodeModule from 'node:module';
import { resolve, loadSync } from './raw-hook.mjs';
import { useSynchronousHooks } from './hook-mode.mjs';

if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load: loadSync });
else nodeModule.register('./raw-hook.mjs', import.meta.url);
