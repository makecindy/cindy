import * as nodeModule from 'node:module';
import { resolve, loadSync } from './raw-hook.mjs';
import { useSynchronousHooks } from './hook-mode.mjs';

// Keep source loading on tsx's synchronous chain when Node supports it. An
// asynchronous hook makes every synchronous import cross to the loader thread.
if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load: loadSync });
else nodeModule.register('./raw-hook.mjs', import.meta.url);
