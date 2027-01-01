import { connectLoopback } from '../loopback-tunnel/connectLoopback.js';
import type { SshTunnelConnect } from './sshTunnelTarget.js';

export const connectSshTunnelLoopback: SshTunnelConnect = (port, events) => connectLoopback('127.0.0.1', port, events);
