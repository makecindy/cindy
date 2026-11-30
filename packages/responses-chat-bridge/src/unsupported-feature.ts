import { UnsupportedResponsesFeatureError } from './types.js';

export { isUnsupportedResponsesFeatureError, unsupportedFeatureErrorBody } from '@cindy/model-compat';

/**
 * 跨实例时 error.feature 可能缺失;日志只需要一个可读的字段名。
 */
export function unsupportedFeatureOf(error: UnsupportedResponsesFeatureError): string | undefined {
  const feature = (error as { feature?: unknown }).feature;
  return typeof feature === 'string' && feature ? feature : undefined;
}
