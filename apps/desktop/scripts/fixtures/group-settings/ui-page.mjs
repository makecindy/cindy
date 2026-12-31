import assert from 'node:assert/strict';

const key = name => `bots.groupChat.server.settings.${name}`;
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const row = async (page, text) => page.getByRole('button', { name: new RegExp(`^${escape(text)}`) });

export default {
  name: 'group-settings',
  entry: './group-settings-fixture.tsx',
  viewport: { width: 1040, height: 860 },
  real: 'BotGroupSettingsDrawer, ChatGroupSettings (群设置 | 成员, 群管理, 编辑群资料, 本群资料, 伙伴在本群), ChatGroupMembersTab, ChatGroupInviteMenu, ChatBotAccessField, ProfileEditDialog',
  notCovered: 'Server writes (settings updates are simulated), the invite link dialog, AI 代答 (see group-mask), full chat host/entry, real accounts and mobile rendering',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: 'export const useOptionalDataOwnerGeneration = () => 0; export const useOptionalAuthUser = () => null;' },
    'src/renderer/features/bots/BotRosterView': 'export const BotRosterView = () => null;',
  },
  cases: {
    'profile-owner-empty': { about: 'Owner opens group info with an empty topic and description', data: { role: 'owner', noAbout: true } },
    'profile-owner-filled': { about: 'Owner opens group info with a topic and description', data: { role: 'owner' } },
    'profile-admin-empty': { about: 'Admin opens group info with an empty topic and description', data: { role: 'admin', noAbout: true } },
    'profile-admin-filled': { about: 'Admin opens group info with a topic and description', data: { role: 'admin' } },
    'profile-member-filled': { about: 'Member reads the group topic and description', data: { role: 'member' } },
    'profile-member-empty': { about: 'An empty group info section stays hidden for members', data: { role: 'member', noAbout: true } },
    'unregistered-folder': { about: 'Group management shows how to add an unregistered folder', data: { role: 'owner', unregisteredFolder: true } },
    computer: { about: 'A member chooses the computer for their own group Cindy', data: { role: 'member', assistant: 'on', computers: true } },
    'member-invites': { about: 'Owner manages friend invitations; members can still invite their own teammates', data: { role: 'owner', memberInvites: true } },
    'bot-replies': { about: 'Admin moves group Cindy and companion replies into threads and restores the default', data: { role: 'admin', assistant: 'on', botReplyPosition: true } },
    'topic-mode': { about: 'Owner enables Topic Mode from replyMode=all via atomic confirmation and configures topicPostPermission', data: { role: 'owner', topicMode: true } },
    'topic-mode-slowmode': { about: 'Owner configures standard message slowmode and dual topic-mode slowmode intervals', data: { role: 'owner', topicMode: true, slowmode: true } },
    default: { about: 'Owner: streamlined danger card with transfer+leave and dissolve, member menus, invite menu', data: { role: 'owner' } },
    dismissal: { about: 'Scrim and × close, nested layers stay isolated, Escape backs out of subpages, reopening clears route state', data: { role: 'owner' } },
    admin: { about: 'Admin: 群管理 without 解散, cannot manage the owner', data: { role: 'admin' } },
    member: { about: 'Member: no 群管理, read-only 群介绍, 邀请朋友 locked', data: { role: 'member' } },
    'member-active': { about: 'Ordinary member withdrawing own companion with active group requests', data: { role: 'member', activeRemoval: true } },
    'member-no-about': { about: 'Member of a group without 群介绍: the section is hidden', data: { role: 'member', noAbout: true } },
    alone: { about: 'Only the owner is left: direct 退出并解散群聊 on main settings', data: { role: 'owner', alone: true } },
    archived: { about: 'Archived group seen by its owner', data: { role: 'owner', archived: true } },
    dissolved: { about: 'Dissolved group: no invite, no personal sections', data: { role: 'member', dissolved: true } },
    'many-teammates': { about: '邀请伙伴 with 30 spare teammates: search and scrolling', data: { role: 'owner', spare: 30 } },
    'group-cindy': { about: 'Server with the group Cindy, on: its switch, 「Cindy 回答」, organizer under 分工, Cindy in 成员 without a menu', data: { role: 'owner', assistant: 'on' } },
    'group-picture': { about: 'Owner sees the group picture with a camera badge on it', data: { role: 'owner', picture: true } },
    'group-picture-editor': { about: 'Admin opens 更换群头像 from the group avatar', data: { role: 'admin' } },
    'group-cindy-off': { about: 'The group Cindy switched off: 没有 @ 人的时候 reads as before', data: { role: 'owner', assistant: 'off' } },
  },
  async ready(page) { await page.getByRole('dialog').waitFor(); },
  async check(page, ui) {
    const t = name => ui.t(key(name));
    const dialog = page.getByRole('dialog');
    if (ui.case.startsWith('profile-')) {
      const heading = dialog.getByRole('heading', { name: await t('about'), exact: true });
      const editLabel = await t(ui.data.noAbout && ui.role === 'before' ? 'add' : 'edit');
      const edit = dialog.getByRole('button', { name: editLabel, exact: true });
      if (ui.data.role === 'member') {
        assert.equal(await edit.count(), 0);
        assert.equal(await heading.count(), ui.data.noAbout ? 0 : 1);
      } else {
        await heading.waitFor();
        assert.equal(await edit.count(), 1);
        if (ui.data.noAbout) {
          await dialog.getByText(await t('aboutEmpty'), { exact: true }).waitFor();
          if (ui.role === 'after') {
            assert.equal(await edit.evaluate(button => button.parentElement?.contains(button.closest('section')?.querySelector('h2, h3'))), true);
          }
        }
        await edit.click();
        await dialog.getByRole('heading', { name: await t('editTitle'), exact: true }).waitFor();
        for (const field of ['name', 'topic', 'description']) {
          await dialog.getByRole('textbox', { name: await t(field), exact: true }).waitFor();
        }
        await dialog.getByText(await t('topicHint'), { exact: true }).waitFor();
        await ui.capture('edit-group-info');
        await dialog.getByRole('button', { name: await t('back'), exact: true }).click();
      }
      if (!ui.data.noAbout) {
        await dialog.getByText('周四发版前收口 Android 更新卡与伙伴群聊', { exact: true }).waitFor();
        await dialog.getByText(/这里讨论每周发版/).waitFor();
      }
      return;
    }
    const invite = page.getByTestId('chat-group-invite');
    const manage = await row(page, await t('manage'));
    if (ui.case === 'unregistered-folder') {
      await manage.click();
      await dialog.getByRole('button', { name: await t('ownFolder') }).click();
      const hint = dialog.getByText(await ui.t('bots.groupChat.settings.projectDirNotRegistered'));
      await hint.scrollIntoViewIfNeeded();
      await ui.capture('registration-hint');
      return;
    }
    if (ui.case === 'computer') {
      const picker = dialog.getByRole('combobox', { name: await t('assistantComputer') });
      const triggerWidth = await picker.evaluate(element => element.offsetWidth);
      await picker.click();
      const mac = page.getByRole('option', { name: 'QA-Mac.local', exact: true });
      await mac.waitFor();
      const listboxWidth = await page.getByRole('listbox').evaluate(element => element.offsetWidth);
      assert.equal(listboxWidth, triggerWidth, 'the group settings listbox matches its trigger');
      assert.equal(await page.getByRole('option', { name: 'a'.repeat(64) }).count(), 0, 'routing IDs are never device labels');
      assert.equal(await mac.getAttribute('title'), 'QA-Mac.local', 'the full name is available on hover');
      assert.ok(await mac.evaluate(option => {
        const label = option.querySelector('span');
        return label && label.scrollWidth <= label.clientWidth;
      }), 'a normal hostname is not truncated');
      const macBounds = await mac.boundingBox();
      const windowsBounds = await page.getByRole('option', { name: 'Windows', exact: true }).boundingBox();
      assert.equal(macBounds.height, windowsBounds.height, 'a normal hostname fits on one line');
      await ui.capture('choose-computer');
      return;
    }
    if (ui.case === 'group-picture' || ui.case === 'group-picture-editor') {
      const change = dialog.getByRole('button', { name: await t('changeGroupPicture') });
      await change.waitFor();
      if (ui.case === 'group-picture') {
        await dialog.locator('img').first().waitFor();
        await ui.capture('group-picture');
        return;
      }
      await change.click();
      await page.getByText(await t('groupPictureHint')).waitFor();
      await ui.capture('group-picture-editor');
      return;
    }
    if (ui.case === 'member-invites') {
      await manage.click();
      const toggle = dialog.getByRole('switch', { name: await ui.t('bots.groupChat.settings.allowMemberInvites') });
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), 'true');
      await ui.capture('member-invites');
      return;
    }
    if (ui.case === 'bot-replies') {
      await manage.click();
      const toggle = dialog.getByRole('switch', { name: await t('botReplyInThread') });
      await toggle.scrollIntoViewIfNeeded();
      assert.equal(await toggle.getAttribute('aria-checked'), 'false');
      await ui.capture('bot-replies-default');
      for (const checked of ['true', 'false']) {
        await toggle.click();
        await dialog.getByRole('switch', { name: await t('botReplyInThread'), checked: checked === 'true', disabled: false }).waitFor();
        if (checked === 'true') await ui.capture('bot-replies-enabled');
      }
      return;
    }
    if (ui.case === 'topic-mode') {
      await manage.click();
      const topicSwitch = dialog.getByRole('switch', { name: await t('topicMode') });
      await topicSwitch.waitFor();
      assert.equal(await topicSwitch.getAttribute('aria-checked'), 'false');
      await topicSwitch.click();
      const confirmTitle = page.getByText(await t('topicModeSwitchTitle'));
      await confirmTitle.waitFor();
      await ui.capture('topic-mode-confirm');
      await page.getByRole('button', { name: await t('topicModeSwitchConfirm') }).click();
      await page.waitForFunction(
        label => {
          const el = [...document.querySelectorAll('[role="switch"]')].find(node => node.getAttribute('aria-label') === label);
          return el?.getAttribute('aria-checked') === 'true';
        },
        await t('topicMode'),
      );
      const postPerm = dialog.getByText(await t('topicPostPermission'));
      await postPerm.waitFor();
      await ui.capture('topic-mode-enabled');
      return;
    }
    if (ui.case === 'topic-mode-slowmode') {
      await manage.click();
      const standardSelect = dialog.getByRole('combobox', { name: await t('messageSlowmode'), exact: true });
      await standardSelect.waitFor();
      await standardSelect.click();
      await page.getByRole('option', { name: await ui.t(key('slowmodeSeconds'), { count: 30 }), exact: true }).click();
      await ui.capture('standard-slowmode');
      const topicSwitch = dialog.getByRole('switch', { name: await t('topicMode'), exact: true });
      await topicSwitch.click();
      await page.getByRole('button', { name: await t('topicModeSwitchConfirm') }).click();
      const postSelect = dialog.getByRole('combobox', { name: await t('topicPostSlowmode'), exact: true });
      await postSelect.waitFor();
      await postSelect.click();
      await page.getByRole('option', { name: await ui.t(key('slowmodeMinutes'), { count: 5 }), exact: true }).click();
      const replySelect = dialog.getByRole('combobox', { name: await t('topicReplySlowmode'), exact: true });
      await replySelect.scrollIntoViewIfNeeded();
      await replySelect.click();
      await page.getByRole('option', { name: await ui.t(key('slowmodeMinutes'), { count: 1 }), exact: true }).click();
      await ui.capture('topic-mode-slowmode');
      return;
    }
    if (ui.case === 'dismissal') {
      const scrimPoint = { x: 80, y: 340 };
      const clickScrim = () => page.mouse.click(scrimPoint.x, scrimPoint.y);
      const settleLayers = () => page.evaluate(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));
      const closed = async () => {
        await dialog.waitFor({ state: 'detached' });
        assert.equal(await page.getByTestId('settings-route').textContent(), '');
        assert.equal(await page.getByTestId('background-clicks').textContent(), '0');
      };
      const reopen = async () => {
        await page.getByTestId('reopen-settings').click();
        await dialog.waitFor();
        assert.equal(await dialog.getByRole('button', { name: await t('back'), exact: true }).count(), 0);
      };
      await dialog.getByRole('heading', { name: await ui.t('bots.groupChat.settings.title'), exact: true }).click();
      assert.equal(await dialog.count(), 1);
      await invite.click();
      const menu = page.getByTestId('chat-group-invite-menu');
      await menu.getByRole('menuitem', { name: new RegExp(escape(await t('inviteBotsItem'))) }).click();
      await menu.getByRole('menuitem', { name: '伙伴 1', exact: true }).waitFor();
      await ui.capture('nested-menu');
      await clickScrim();
      await menu.waitFor({ state: 'detached' });
      assert.equal(await dialog.count(), 1, 'dismissing the portaled menu must keep settings open');

      await manage.click();
      await (await row(page, await t('archive'))).click();
      const confirmation = page.getByRole('alertdialog');
      await confirmation.waitFor();
      await settleLayers();
      await clickScrim();
      assert.equal(await confirmation.count(), 1, 'confirmation scrim must not dismiss either layer');
      assert.equal(await page.getByRole('dialog', { includeHidden: true }).count(), 1);
      await ui.capture('nested-confirmation');
      await confirmation.getByRole('button', { name: await ui.t('bots.cancel'), exact: true }).click();
      await confirmation.waitFor({ state: 'detached' });
      await settleLayers();
      await page.keyboard.press('Escape');
      await dialog.getByRole('button', { name: await t('back'), exact: true }).waitFor({ state: 'detached' });
      assert.equal(await dialog.count(), 1, 'Escape from a subpage goes back, not out');

      await manage.click();
      await ui.capture('before-scrim');
      await clickScrim();
      await closed();
      await ui.capture('after-scrim');
      await reopen();
      await manage.click();
      await dialog.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
      await closed();
      await reopen();
      await dialog.focus();
      await settleLayers();
      await page.keyboard.press('Escape');
      await closed();
      await reopen();
      await ui.capture('reopened');
      return;
    }
    if (ui.case === 'default') {
      const name = (await manage.evaluate((el) => {
        const title = el.querySelector('span span span') ?? el;
        const box = el.getBoundingClientRect();
        return { size: getComputedStyle(title).fontSize, weight: getComputedStyle(title).fontWeight, height: box.height };
      }));
      const section = await page.getByRole('heading', { name: await t('me') }).evaluate((el) => getComputedStyle(el).fontSize);
      assert.deepEqual([name.size, name.weight, section], ['13px', '500', '13px']);
      assert.ok(name.height >= 48, `Drawer rows stay at least 48px, got ${name.height}`);
    }
    const role = ui.case === 'default' || ['alone', 'archived', 'many-teammates'].includes(ui.case) ? 'owner' : ui.case === 'admin' ? 'admin' : 'member';

    if (ui.case === 'dissolved') {
      assert.equal(await invite.count(), 0, 'a dissolved group takes no invitations');
      await dialog.getByText(await ui.t('bots.groupChat.lifecycle.dissolved')).waitFor();
      assert.equal(await manage.count(), 0);
      return;
    }
    if (ui.case === 'alone') {
      await (await row(page, await ui.t('bots.groupChat.lifecycle.leaveAndDissolve'))).waitFor();
      assert.equal(await dialog.getByRole('button', { name: await ui.t('bots.groupChat.lifecycle.leave'), exact: true }).count(), 0);
      await ui.capture('alone-main');
      return;
    }
    if (ui.case === 'archived') {
      await dialog.getByText(await t('archived')).first().waitFor();
      await manage.click();
      await (await row(page, await t('unarchive'))).waitFor();
      await ui.capture('archived-manage');
      return;
    }
    if (ui.case === 'group-cindy' || ui.case === 'group-cindy-off') {
      const on = ui.case === 'group-cindy';
      await manage.click();
      const toggle = dialog.getByTestId('bot-group-assistant');
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), String(on));
      const replyHint = on ? await t('replyModeAssistantNote') : await ui.t('bots.groupChat.settings.replyModeNote');
      await dialog.getByText(replyHint, { exact: true }).waitFor();
      const organizer = dialog.getByRole('combobox', { name: await ui.t('bots.groupChat.organizer') });
      assert.equal(await organizer.evaluate(el => el.closest('section')?.querySelector('h2, h3')?.textContent), await t('work'));
      await ui.capture('manage-group-cindy');
      await dialog.getByRole('button', { name: await t('back'), exact: true }).click();
      await dialog.getByRole('tab', { name: new RegExp(escape(await ui.t('bots.groupChat.settings.members'))) }).click();
      const members = page.getByTestId('chat-group-members');
      await members.getByText('Cindy', { exact: true }).waitFor();
      assert.equal(await members.getByRole('button', { name: 'Cindy', exact: true }).count(), 0, 'the group Cindy has no member menu');
      await ui.capture('members-group-cindy');
      return;
    }
    if (ui.case === 'member-no-about') {
      assert.equal(await dialog.getByRole('heading', { name: await t('about') }).count(), 0, 'an empty 群介绍 is hidden from members');
      return;
    }

    await invite.click();
    const menu = page.getByTestId('chat-group-invite-menu');
    await menu.waitFor();
    const friends = menu.getByRole('menuitem', { name: new RegExp(escape(await t('inviteFriendsItem'))) });
    assert.equal(await friends.getAttribute('aria-disabled') === 'true', role === 'member');
    await ui.capture('invite-menu');
    await menu.getByRole('menuitem', { name: new RegExp(escape(await t('inviteBotsItem'))) }).click();
    if (ui.case === 'many-teammates') {
      const search = menu.getByRole('textbox', { name: await t('searchTeammates') });
      await search.waitFor();
      await ui.capture('invite-bots-many');
      await search.fill('伙伴 2');
      assert.ok(await menu.getByRole('menuitem', { name: '伙伴 2', exact: true }).count() === 1);
      await ui.capture('invite-bots-search');
      return;
    }
    await menu.getByRole('menuitem', { name: '伙伴 1', exact: true }).waitFor();
    assert.equal(await menu.getByRole('menuitem', { name: 'Aster', exact: true }).count(), 0);
    await ui.capture('invite-bots');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });

    assert.equal(await manage.count(), role === 'member' ? 0 : 1);
    const edit = dialog.getByRole('button', { name: await t('edit'), exact: true });
    assert.equal(await edit.count(), role === 'member' ? 0 : 1, 'only managers edit 群介绍');

    await dialog.getByRole('tab', { name: new RegExp(escape(await ui.t('bots.groupChat.settings.members'))) }).click();
    const members = page.getByTestId('chat-group-members');
    await members.waitFor();
    await ui.capture('members');
    const menuFor = name => members.getByRole('button', { name, exact: true });
    if (role === 'owner') {
      await menuFor('Alex').click();
      await page.getByRole('menuitem', { name: await t('transfer'), exact: true }).waitFor();
      await ui.capture('member-menu-owner');
      await page.keyboard.press('Escape');
      await menuFor('Aster').click();
      await page.getByRole('menuitem', { name: await t('accessMenu'), exact: true }).waitFor();
      assert.equal(await page.getByRole('menuitem', { name: await t('transfer'), exact: true }).count(), 0);
      await page.keyboard.press('Escape');
    } else if (role === 'admin') {
      assert.equal(await menuFor('Alex').count(), 0, 'admins do not manage the owner');
      await menuFor('Lin').click();
      await page.getByRole('menuitem', { name: await t('makeAdmin'), exact: true }).waitFor();
      assert.equal(await page.getByRole('menuitem', { name: await t('transfer'), exact: true }).count(), 0);
      await page.keyboard.press('Escape');
    } else {
      assert.equal(await menuFor('Lin').count(), 0, 'members manage nobody');
      await menuFor('Aster').click();
      await page.getByRole('menuitem', { name: await t('accessMenu'), exact: true }).waitFor();
      await page.keyboard.press('Escape');
    }
    await dialog.getByRole('textbox', { name: await t('searchMembers') }).fill('zzz');
    await dialog.getByText(await ui.t(key('membersNoMatch'), { query: 'zzz' })).waitFor();
    await dialog.getByRole('tab', { name: await t('tabSettings') }).click();

    const back = dialog.getByRole('button', { name: await t('back'), exact: true });
    if (role === 'owner') {
      await (await row(page, await ui.t('bots.groupChat.lifecycle.dissolve'))).waitFor();
      await (await row(page, await ui.t('bots.groupChat.lifecycle.leave'))).click();
      await page.getByTestId('chat-group-transfer-leave-dialog').waitFor();
      await page.mouse.click(4, 4);
      assert.equal(await page.getByTestId('chat-group-transfer-leave-dialog').isVisible(), true);
      await ui.capture('transfer-leave-dialog');
      await page.getByTestId('chat-group-transfer-leave-dialog').getByRole('button', { name: await ui.t('bots.cancel'), exact: true }).click();
      await page.getByTestId('chat-group-transfer-leave-dialog').waitFor({ state: 'detached' });
    }
    if (role !== 'member') {
      await manage.click();
      await back.waitFor();
      assert.equal(await (await row(page, await ui.t('bots.groupChat.lifecycle.dissolve'))).count(), 0, 'dissolve lives on main settings');
      if (role === 'owner') {
        await dialog.getByRole('switch', { name: await ui.t('bots.groupChat.settings.allowMentionAllBots'), exact: true }).waitFor();
        await dialog.getByText(await ui.t('bots.groupChat.settings.allowMentionAllBotsHint'), { exact: true }).waitFor();
      }
      await ui.capture('manage');
      await back.click();
      await edit.click();
      await dialog.getByRole('textbox').first().waitFor();
      await ui.capture('edit');
      await back.click();
    }

    await (await row(page, 'Aster')).click();
    await dialog.getByRole('radiogroup').waitFor();
    await ui.capture('companion');
    await (await row(page, await t('removeOwn'))).click();
    const withdrawal = page.getByRole('alertdialog');
    await withdrawal.waitFor();
    await ui.capture('companion-remove-confirm');
    await withdrawal.getByRole('button', { name: await ui.t('bots.cancel'), exact: true }).click();
    await back.click();

    await (await row(page, 'Nana')).click();
    await dialog.getByRole('button', { name: await t('groupAvatar'), exact: true }).click();
    await page.getByText(await t('groupAvatarHint'), { exact: true }).last().waitFor();
    assert.equal(await page.getByRole('alertdialog').getByRole('textbox').count(), 0);
    await ui.capture('profile-avatar');
  },
};
