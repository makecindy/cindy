import type { PeerDialReport } from './socketPorts.js';

const LOGGED_FIRST_ATTEMPTS = 5;
const LOGGED_EVERY_ATTEMPTS = 10;

export function shouldLogPeerDial(report: PeerDialReport): boolean {
  return report.attempt === null || report.attempt <= LOGGED_FIRST_ATTEMPTS || report.attempt % LOGGED_EVERY_ATTEMPTS === 0;
}

export function formatPeerDialReport(report: PeerDialReport): string {
  return [
    `outcome=${report.outcome}`,
    ...(report.attempt === null ? [] : [`attempt=${report.attempt}`]),
    ...(report.reason === null ? [] : [`reason=${report.reason}`]),
    `waited=${report.elapsedMs}ms`,
    `limit=${report.timeoutMs}ms`,
    `basis=${report.timeoutBasis}`,
    `rtt=${report.rttMs === null ? 'unknown' : `${report.rttMs}ms`}`,
    `route=${report.route}`,
    ...(report.lanTried && report.route === 'relay' ? ['lan=failed'] : []),
    `listed=${report.listedOnline ? 'online' : 'offline'}`,
    `relay=${report.relayConnected ? 'up' : 'down'}`,
  ].join(' ');
}
