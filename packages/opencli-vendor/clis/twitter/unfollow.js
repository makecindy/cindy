import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { buildTwitterProfileFollowScopeSource } from './shared.js';
cli({
    site: 'twitter',
    name: 'unfollow',
    access: 'write',
    description: 'Unfollow a Twitter user',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    args: [
        { name: 'username', type: 'string', positional: true, required: true, help: 'Twitter screen name (without @)' },
    ],
    columns: ['status', 'message'],
    func: async (page, kwargs) => {
        if (!page)
            throw new CommandExecutionError('Browser session required for twitter unfollow');
        const username = String(kwargs.username ?? '').trim().replace(/^@+/, '');
        if (!username)
            throw new CommandExecutionError('Twitter username is required');
        await page.goto(`https://x.com/${username}`);
        await page.wait({ selector: '[data-testid="primaryColumn"]' });
        const result = await page.evaluate(`(async () => {
        let writeStarted = false;
        try {
            ${buildTwitterProfileFollowScopeSource(username)}
            let attempts = 0;
            let unfollowBtn = null;
            if (!__twGetPrimary()) {
                return { ok: false, message: 'Could not find profile surface for @' + __twTargetUsername + '. Are you logged in?' };
            }

            while (attempts < 20) {
                if (!__twGetPrimary()) {
                    return { ok: false, message: 'Could not find profile surface for @' + __twTargetUsername + '. Are you logged in?' };
                }
                unfollowBtn = __twFindTargetFollowingOrPending();
                if (unfollowBtn) break;

                const followBtn = __twFindTargetButton('follow');
                if (followBtn) {
                    return { ok: true, message: 'Not following @' + __twTargetUsername + ' (already unfollowed).' };
                }

                const unavailable = __twDetectProfileUnavailable();
                if (unavailable) {
                    return { ok: false, message: 'Account @' + __twTargetUsername + ' is unavailable: ' + unavailable };
                }

                await new Promise(r => setTimeout(r, 500));
                attempts++;
            }

            if (!unfollowBtn) {
                return { ok: false, message: 'Could not find Unfollow button for @' + __twTargetUsername + '. Account may not exist, be suspended, or you may not be logged in.' };
            }

            const clickedPrefix = __twGetTestIdPrefix(unfollowBtn);
            unfollowBtn.click();
            await new Promise(r => setTimeout(r, 1000));

            const confirmBtn = document.querySelector('[data-testid="confirmationSheetConfirm"]');
            if (!confirmBtn) {
                return { ok: false, message: 'Unfollow confirmation dialog did not appear.' };
            }
            writeStarted = true;
            confirmBtn.click();
            await new Promise(r => setTimeout(r, 1000));

            const verify = __twFindTargetButton('follow', clickedPrefix);
            if (verify && !__twFindTargetFollowingOrPending(clickedPrefix)) {
                return { ok: true, message: 'Successfully unfollowed @' + __twTargetUsername + '.' };
            } else {
                return { ok: false, unconfirmed: true, message: 'Unfollow action initiated but UI did not update.' };
            }
        } catch (e) {
            return { ok: false, unconfirmed: writeStarted, message: e.toString() };
        }
    })()`);
        if (result.unconfirmed) {
            throw new TimeoutError('twitter unfollow confirmation', 1, `${result.message} Check the profile before retrying; the unfollow may already have succeeded.`);
        }
        if (!result.ok) {
            throw new CommandExecutionError(result.message, 'Nothing changed. Open the profile in the browser and retry.');
        }
        await page.wait(2);
        return [{
                status: 'success',
                message: result.message
            }];
    }
});
