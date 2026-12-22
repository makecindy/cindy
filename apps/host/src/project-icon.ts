import { configureProjectIconRuntime } from '../../desktop/src/main/projectAutomaticIcon.js';
import { hostOutbound } from './outbound.mjs';

export function bindHostProjectIconRuntime(): void {
  configureProjectIconRuntime({ fetch: hostOutbound.guardedOutboundFetch });
}
