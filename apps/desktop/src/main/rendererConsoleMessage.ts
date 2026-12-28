import { withoutNetworkFileKey } from '../shared/networkPath';

export function formatRendererConsoleMessage(details: {
  sourceId: string;
  lineNumber: number;
  message: string;
}): string {
  const source = withoutNetworkFileKey(details.sourceId);
  return `${source}:${details.lineNumber} ${withoutNetworkFileKey(details.message).slice(0, 2000)}`;
}
