export const BROWSER_PARTITION = 'persist:xdmaker-browser-app';

export const LOGIN_CAPTCHA_PARTITION = 'login-captcha';

export const LOGIN_CAPTCHA_CANCEL_RESULT_CODE = 'cancelled';
export const LOGIN_CAPTCHA_CANCEL_HASH =
  `#cindy-captcha=err.${LOGIN_CAPTCHA_CANCEL_RESULT_CODE}`;

import { CAPTCHA_CHALLENGE_PAGE_PATH } from '@cindy/auth-client';

export const LOGIN_CAPTCHA_PAGE_PATH = CAPTCHA_CHALLENGE_PAGE_PATH;
