import { expect, it } from "vitest";

import { parseLegalSegments } from "@/auth/legalText";
import { loginMessages } from "@/auth/loginMessages";
import { LOGIN_CONSENT_DIALOG, LOGIN_CONSENT_ROW } from "@/auth/loginSkinLayout";

it.each(Object.keys(loginMessages) as (keyof typeof loginMessages)[])(
  "%s:协议行与弹窗标题在单行长度预算内",
  (locale) => {
    const estimate = (text: string, font: number) =>
      [...text].reduce((sum, character) => sum + (/\p{M}/u.test(character) ? 0 : (character.codePointAt(0) ?? 0) <= 0xff ? 0.5 : /\p{Script=Thai}/u.test(character) ? 0.6 : 1) * font, 0);
    const messages = loginMessages[locale];
    const statement = parseLegalSegments(messages.consentStatement).map((s) => s.text).join("");
    const rowWidth = LOGIN_CONSENT_ROW.width - LOGIN_CONSENT_ROW.radio.hitSize - LOGIN_CONSENT_ROW.gap;
    expect(estimate(statement, LOGIN_CONSENT_ROW.font), statement).toBeLessThanOrEqual(rowWidth * 0.95);
    expect(estimate(messages.consentDialogTitle, LOGIN_CONSENT_DIALOG.title.font), messages.consentDialogTitle)
      .toBeLessThanOrEqual(LOGIN_CONSENT_DIALOG.width * 0.95);
  },
);
