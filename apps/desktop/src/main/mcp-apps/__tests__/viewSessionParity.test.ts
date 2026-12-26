import { it } from 'vitest';
import { checkViewSessionTranscript } from './viewSessionFixture.js';

it('preserves the desktop view session transcript', async () => {
  await checkViewSessionTranscript('desktop');
});
