import { getSkillInstallLockOwner, tryAcquireSkillInstallLock } from '../skillhub/installLock';
import { acquireSharedSkillMutationLease } from '../skillhub/sharedMutationLease';
import { LearnController as LearnControllerCore, type LearnControllerDeps } from './controllerCore';

export { LearnError } from './controllerCore';
export type {
  LearnControllerDeps, LearnRunStoreLike, LearnSessionLike, LearnSessionSendResult,
} from './controllerCore';

export class LearnController extends LearnControllerCore {
  constructor(deps: LearnControllerDeps) {
    super(deps, {
      tryAcquire: name => tryAcquireSkillInstallLock(name, 'learn-apply'),
      getOwner: name => getSkillInstallLockOwner(name),
      acquireShared: name => acquireSharedSkillMutationLease([name]),
    }, null);
  }
}
