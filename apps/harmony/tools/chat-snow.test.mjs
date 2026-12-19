import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as snow from '../entry/src/main/ets/services/chatSnow.js';

test('chat snow seasonality, preference parsing, and midnight scheduling', () => {
  assert.equal(snow.isSnowSeason(new Date(2026, 10, 30, 23, 59, 59)), false);
  assert.equal(snow.isSnowSeason(new Date(2026, 11, 1, 0, 0, 0)), true);
  assert.equal(snow.isSnowSeason(new Date(2026, 11, 31, 23, 59, 59)), true);
  assert.equal(snow.isSnowSeason(new Date(2027, 0, 1, 0, 0, 0)), false);
  assert.equal(snow.msUntilNextLocalMidnight(new Date(2026, 10, 30, 23, 59, 58)), 2000);

  assert.equal(snow.parseChatSnowPreference(null), true);
  assert.equal(snow.parseChatSnowPreference(undefined), true);
  assert.equal(snow.parseChatSnowPreference('true'), true);
  assert.equal(snow.parseChatSnowPreference('false'), false);
  assert.equal(snow.parseChatSnowPreference(false), false);

  assert.equal(snow.isChatSnowActive(true, new Date(2026, 11, 16)), true);
  assert.equal(snow.isChatSnowActive(false, new Date(2026, 11, 16)), false);
  assert.equal(snow.isChatSnowActive(true, new Date(2026, 5, 16)), false);
});

test('chat snow flake layout, physics sampling, and winter cat hit geometry', () => {
  const fieldFlakes = snow.createSnowFlakes('field', 390, 844, false);
  assert.equal(fieldFlakes.length, Math.round((390 * 844) / 11000));
  assert.equal(snow.createSnowFlakes('field', 390, 844, true).length, Math.floor(fieldFlakes.length / 2));
  assert.equal(snow.createSnowFlakes('rim', 400, 100).length, 3);
  assert.equal(snow.createSnowFlakes('rim', 360, 100).length, 2);
  assert.equal(snow.createSnowFlakes('button', 44, 100).length, 1);

  const lightSample = snow.sampleSnowFlake(fieldFlakes[0], 1.25, false);
  const darkSample = snow.sampleSnowFlake(fieldFlakes[0], 1.25, true);
  assert.ok(Number.isFinite(lightSample.x) && Number.isFinite(lightSample.y));
  assert.ok(darkSample.opacity >= lightSample.opacity);

  const centerFace = snow.winterCatFacePoint(snow.WINTER_CAT_WIDTH * 0.42, snow.WINTER_CAT_HEIGHT * 0.35, 0);
  assert.equal(snow.hitsWinterCatFace(centerFace.x, centerFace.y), true);
  assert.equal(snow.hitsWinterCatFace(0, 120), false);
  assert.equal(snow.hitsWinterCatChest(snow.WINTER_CAT_WIDTH * 0.48, snow.WINTER_CAT_HEIGHT * 0.6), true);

  const gaze = snow.computeWinterCatGaze(120, 40);
  assert.ok(gaze.x > 0 && gaze.y > 0 && gaze.turn > 0);
});

test('chat snow assets, 11 locales, and chat screen wiring', () => {
  const mediaDir = new URL('../entry/src/main/resources/base/media/', import.meta.url);
  assert.ok(readFileSync(new URL('chat_snow_rim.png', mediaDir)).length > 1000);
  assert.ok(readFileSync(new URL('chat_snow_button.png', mediaDir)).length > 1000);

  const resDir = new URL('../entry/src/main/resources/', import.meta.url);
  for (const loc of ['base', 'de', 'en_US', 'es', 'fr', 'ja', 'ko', 'lzh', 'pt_BR', 'pt_PT', 'zh_TW']) {
    const strings = JSON.parse(readFileSync(new URL(`${loc}/element/string.json`, resDir), 'utf8')).string;
    for (const key of ['settings_chat_snow', 'settings_chat_snow_save_failed', 'winter_cat_label']) {
      assert.ok(strings.some(entry => entry.name === key && entry.value), `Missing ${loc}/${key}`);
    }
  }

  const indexSrc = readFileSync(new URL('../entry/src/main/ets/pages/Index.ets', import.meta.url), 'utf8');
  const roomSrc = readFileSync(new URL('../entry/src/main/ets/pages/RoomConversation.ets', import.meta.url), 'utf8');
  const settingsSrc = readFileSync(new URL('../entry/src/main/ets/pages/SettingsPage.ets', import.meta.url), 'utf8');
  assert.ok(indexSrc.includes('ChatSnowfall') && indexSrc.includes('ChatSnowcap') && indexSrc.includes('ChatWinterCat'));
  assert.ok(roomSrc.includes('ChatSnowfall') && roomSrc.includes('ChatSnowcap'));
  assert.ok(settingsSrc.includes('settings-chat-snow-switch'));
});
