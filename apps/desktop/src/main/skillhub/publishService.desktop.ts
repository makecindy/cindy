import { net } from 'electron';
import { getCurrentDataOwnerId, getCurrentUserId } from '../authManager';
import { getAppCapabilities } from '../appCapabilities.js';
import { skillhubApiFetch } from './hubApi';
import { currentSkillhubIdentityPolicy } from './identityPolicy';
import { SkillPublishServiceCore, type SkillPublishServiceOptions } from './publishService';

export class SkillPublishService extends SkillPublishServiceCore {
  constructor(options: SkillPublishServiceOptions = {}) {
    super({
      fetch: skillhubApiFetch,
      upload: (url, init) => net.fetch(url, init),
      owner: () => ({ id: getCurrentDataOwnerId(), authorId: getCurrentUserId() ?? '' }),
      canPublish: () => getAppCapabilities().canUseSkillHubCloud,
      policy: currentSkillhubIdentityPolicy,
    }, options);
  }
}
