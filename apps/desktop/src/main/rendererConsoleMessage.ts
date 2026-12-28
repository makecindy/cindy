import { withoutNetworkFileKey } from '../shared/networkPath';
import { networkFileKey } from './networkFileKey';

export function formatRendererConsoleMessage(details: {
  sourceId: string;
  lineNumber: number;
  message: string;
}): string {
  const source = withoutNetworkFileKey(details.sourceId, networkFileKey);
  return `${source}:${details.lineNumber} ${withoutNetworkFileKey(details.message, networkFileKey).slice(0, 2000)}`;
}
