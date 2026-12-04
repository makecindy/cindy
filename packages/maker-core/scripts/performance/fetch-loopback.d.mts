import type { Server } from 'node:http';

export function listenFetchLoopback(server: Server): Promise<number>;
