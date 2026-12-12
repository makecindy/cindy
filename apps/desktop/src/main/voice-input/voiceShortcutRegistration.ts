import { EventEmitter } from 'node:events';

export const voiceShortcutRegistration = new EventEmitter<{ released: [accelerator: string] }>();
