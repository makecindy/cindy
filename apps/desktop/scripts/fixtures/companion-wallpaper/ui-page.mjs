import assert from 'node:assert/strict';

const settle = (page) => page.waitForTimeout(220);

export default {
  name: 'companion-wallpaper',
  entry: './fixture.tsx',
  viewport: { width: 1280, height: 800 },
  real: 'WallpaperSettingsProvider, useWallpaperBackground, BotSessionContentHeader, BotSettingsDrawer, BotSettings, BotWallpaperSettings, WallpaperPickerCard, BotAvatar, companionWallpaperKeyFromLocation, themes and translations',
  notCovered: 'Native file picker import dialog, MP4 video playback, macOS vibrancy / Windows Acrylic native window backdrop, and SQLite/disk persistence (covered by main-process unit tests)',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial:
        "export const useAuth = () => ({ mode: 'local', dataOwnerId: 'fixture-owner', dataOwnerGeneration: 1, isAuthenticated: true, user: null }); export const useOptionalAuthDeviceId = () => null; export const useOptionalAuthUser = () => null; export const useOptionalDataOwnerGeneration = () => 1;",
    },
  },
  cases: {
    default: {
      about: 'Full interaction walkthrough: Buddy A defaults to follow-app (none), opens buddy settings drawer, picks independent wallpaper with unobscured live preview, adjusts visibility, switches to Buddy B (different wallpaper), and returns to an ordinary task (restores app wallpaper)',
      data: {
        appWallpaperId: 'none',
        initialBuddyWallpapers: {
          'bot-aria': {
            wallpaperId: 'ocean-clouds',
            wallpaperVisibility: 0.65,
          },
        },
      },
    },
    'app-wallpaper-fallback': {
      about: 'When the app already has a global wallpaper (Dune Dawn), Follow App previews it, Buddy A overrides it with Neon Silhouette, and leaving restores Dune Dawn',
      data: {
        appWallpaperId: 'dune-dawn',
        appWallpaperVisibility: 0.55,
        initialBuddyWallpapers: {
          'bot-aria': {
            wallpaperId: 'ocean-clouds',
            wallpaperVisibility: 0.65,
          },
        },
      },
    },
  },
  async ready(page) {
    await page.getByTestId('bot-session-content-header').waitFor();
    await page.getByTestId('sidebar-buddy-bot-lin').waitFor();
    await settle(page);
  },
  async check(page, ui) {
    const settingsLabel = await ui.t('bots.settings');
    const wallpaperTitle = await ui.t('bots.wallpaper.title');
    const followAppLabel = await ui.t('bots.wallpaper.followApp');
    const neonLabel = await ui.t('settings.appearance.wallpaper.options.cindy-neon');
    const backLabel = await ui.t('bots.settingsBack');
    const closeLabel = await ui.t('bots.close');
    const visibilityLabel = await ui.t('settings.appearance.wallpaper.visibilityLabel');

    // Step 1: Entered Buddy A (Lin), default follow-app wallpaper
    await ui.capture('01-buddy-a-initial');

    // Step 2: Open Buddy A settings drawer from header gear button
    await page.getByRole('button', { name: settingsLabel }).click();
    await page.getByRole('dialog').waitFor();
    await page.getByRole('button', { name: new RegExp(wallpaperTitle) }).waitFor();
    await settle(page);
    await ui.capture('02-settings-drawer-home');

    // Step 3: Enter Buddy A's Wallpaper sub-page (default: Follow App selected, transparent scrim)
    await page.getByRole('button', { name: new RegExp(wallpaperTitle) }).click();
    const followRadio = page.getByRole('radio', { name: followAppLabel });
    await followRadio.waitFor();
    assert.equal(await followRadio.getAttribute('aria-checked'), 'true');
    await settle(page);
    await ui.capture('03-wallpaper-page-follow-app');

    // Step 4: Select Cindy · Neon Silhouette -> entire App updates live behind the drawer!
    const neonRadio = page.getByRole('radio', { name: neonLabel });
    await neonRadio.click();
    assert.equal(await neonRadio.getAttribute('aria-checked'), 'true');
    await page.waitForFunction(() => document.documentElement.dataset.wallpaperActive === 'true');
    await settle(page);
    await ui.capture('04-wallpaper-tile-selected');

    // Step 5: Scroll down inside drawer & adjust Visibility slider -> live preview updates smoothly
    const visThumb = page.getByRole('slider', { name: visibilityLabel });
    await visThumb.waitFor();
    await visThumb.scrollIntoViewIfNeeded();
    await visThumb.focus();
    for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowRight');
    await settle(page);
    await ui.capture('05-wallpaper-controls-adjusted');

    // Step 6: Go back to Buddy A Settings home -> Wallpaper row displays active wallpaper name
    const backBtn = page.getByRole('button', { name: backLabel });
    await backBtn.scrollIntoViewIfNeeded();
    await backBtn.click();
    await page.getByText(neonLabel, { exact: true }).waitFor();
    await settle(page);
    await ui.capture('06-settings-home-with-summary');

    // Step 7: Close drawer -> full App inside Buddy A shows Buddy A's wallpaper across sidebar, header & chat
    await page.getByRole('button', { name: closeLabel }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await settle(page);
    await ui.capture('07-buddy-a-full-wallpaper');

    // Step 8: Switch to Buddy B (Aria) -> entire App switches to Buddy B's independent wallpaper (Ocean Clouds)
    await page.getByTestId('sidebar-buddy-bot-aria').click();
    await page.getByTestId('bot-session-content-header').getByText('星野').waitFor();
    await page.waitForFunction(() => document.documentElement.dataset.wallpaperActive === 'true');
    await settle(page);
    await ui.capture('08-buddy-b-independent-wallpaper');

    // Step 9: Switch to ordinary task -> entire App restores global App wallpaper
    await page.getByTestId('sidebar-task-ordinary').click();
    await page.getByText('普通任务 · 跟随应用全局壁纸').waitFor();
    if (ui.case === 'default') {
      await page.waitForFunction(() => document.documentElement.dataset.wallpaperActive === undefined);
    } else {
      await page.waitForFunction(() => document.documentElement.dataset.wallpaperActive === 'true');
    }
    await settle(page);
    await ui.capture('09-ordinary-task-restores-app-wallpaper');
  },
};
