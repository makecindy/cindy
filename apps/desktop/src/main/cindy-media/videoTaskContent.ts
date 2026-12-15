import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { createVideoTaskContent } from './videoTaskContentCore.js';

export { isVideoTaskContentRef, videoTaskContentUrl } from './videoTaskContentCore.js';

export const { fetchVideoTaskContent } = createVideoTaskContent((url, init) => outboundFetch(url, init));
