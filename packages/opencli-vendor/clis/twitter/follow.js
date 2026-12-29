import { CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { buildTwitterProfileFollowScopeSource } from './shared.js';
cli({
    site: 'twitter',
    name: 'follow',
    access: 'write',
    description: 'Follow a Twitter user',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    args: [
        { name: 'username', type: 'string', positional: true, required: true, help: 'Twitter screen name (without @)' },
    ],
    columns: ['status', 'message'],
    func: async (page, kwargs) => {
        if (!page)
            throw new CommandExecutionError('Browser session required for twitter follow');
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
            let followBtn = null;
            if (!__twGetPrimary()) {
                return { ok: false, message: 'Could not find profile surface for @' + __twTargetUsername + '. Are you logged in?' };
            }

            while (attempts < 20) {
                if (!__twGetPrimary()) {
                    return { ok: false, message: 'Could not find profile surface for @' + __twTargetUsername + '. Are you logged in?' };
                }
                const existingBtn = __twFindTargetFollowingOrPending();
                if (existingBtn) {
                    return { ok: true, message: 'Already following @' + __twTargetUsername + '.' };
                }

                followBtn = __twFindTargetButton('follow');
                if (followBtn) break;

                const unavailable = __twDetectProfileUnavailable();
                if (unavailable) {
                    return { ok: false, message: 'Account @' + __twTargetUsername + ' is unavailable: ' + unavailable };
                }

                await new Promise(r => setTimeout(r, 500));
                attempts++;
            }

            if (!followBtn) {
                return { ok: false, message: 'Could not find Follow button for @' + __twTargetUsername + '. Account may not exist, be suspended, or you may not be logged in.' };
            }

            const clickedPrefix = __twGetTestIdPrefix(followBtn);
            writeStarted = true;
            followBtn.click();
            await new Promise(r => setTimeout(r, 1500));

            const verify = __twFindTargetFollowingOrPending(clickedPrefix);
            if (verify) {
                return { ok: true, message: 'Successfully followed @' + __twTargetUsername + '.' };
            } else {
                return { ok: false, unconfirmed: true, message: 'Follow action initiated but UI did not update.' };
            }
        } catch (e) {
            return { ok: false, unconfirmed: writeStarted, message: e.toString() };
        }
    })()`);
        if (result.unconfirmed) {
            throw new TimeoutError('twitter follow confirmation', 1.5, `${result.message} Check the profile before retrying; the follow may already have succeeded.`);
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
