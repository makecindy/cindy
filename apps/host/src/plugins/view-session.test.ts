import test from 'node:test';
import { checkViewSessionTranscript } from '../../../desktop/src/main/mcp-apps/__tests__/viewSessionFixture.js';

test('preserves the Node Host view session transcript and unsupported entry points', async () => {
  await checkViewSessionTranscript('node');
});
