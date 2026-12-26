import { createBotGroupReadGrant } from '../agent/wave4/botGroupReadGrant.js';
import { createRoomGrantSource } from '../agent/wave4/roomGrantSource.js';
import type { DocumentRegistration } from './request-document.js';

export type Wave4GroupRoomWindowPorts = Parameters<typeof createRoomGrantSource>[0];

export function createWave4GroupRoomWindowCapabilities(ports: Wave4GroupRoomWindowPorts) {
  return (registration: DocumentRegistration) => ({
    captureRoom: createRoomGrantSource(ports, registration),
    captureGroupRead: createBotGroupReadGrant(ports, registration),
  });
}
