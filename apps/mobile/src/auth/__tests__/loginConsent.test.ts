import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import ts from "typescript";

import { parseLegalSegments } from "@/auth/legalText";
import { LOGIN_CONSENT_ROW, LOGIN_SOCIAL } from "@/auth/loginSkinLayout";
import { LEGAL_LINKS } from "@/config/legalLinks";
import { fontWeight, loginPalettes } from "@/theme/tokens";
import { loginMessages } from "@/auth/loginMessages";

it('evaluates the production regional legal links for the Global build', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/config/legalLinks.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: any = {};
  new Function('require', 'exports', compiled)(() => ({ AUTH_REGION: 'global' }), exports);
  expect(exports.LEGAL_LINKS).toEqual({ termsOfService: 'https://cindy.app/terms', privacyPolicy: 'https://cindy.app/privacy' });
});

it.each(['light', 'dark'] as const)('keeps consent reachable, whole-row interactive, centered and clear of social row in %s mode', (mode) => {
  const source = ts.createSourceFile('controls.tsx', readFileSync(resolve(process.cwd(), 'src/components/LoginSkinControls.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const legal = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'LegalStatementText');
  const row = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'LoginConsentRow');
  if (!legal || !row) throw new Error('Missing production consent components');
  const code = ts.transpileModule(
    legal.getText(source) + '\n' + row.getText(source).replace(/^export\s+/, ''),
    { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const bindings = { React, View: 'View', Pressable: 'Pressable', Text: 'Text', ConsentCheckGlyph: 'Check',
    useTheme: () => ({ colors: { login: loginPalettes[mode] } }), LOGIN_CONSENT_ROW, parseLegalSegments, fontWeight };
  const { LoginConsentRow, LegalStatementText } = new Function(...Object.keys(bindings), code + '\nreturn { LoginConsentRow, LegalStatementText };')(...Object.values(bindings));
  const toggle = vi.fn();
  const openTerms = vi.fn();
  const openPrivacy = vi.fn();
  const tree = LoginConsentRow({ checked: true, onToggle: toggle, statement: loginMessages['zh-CN'].consentStatement, onOpenTerms: openTerms, onOpenPrivacy: openPrivacy });
  const radio = tree.props.children[0];
  const statementEl = tree.props.children[1];

  expect(tree.type).toBe('Pressable');
  expect(tree.props.accessible).toBe(false);
  expect(tree.props.style.top).toBeGreaterThanOrEqual(LOGIN_SOCIAL.y + LOGIN_SOCIAL.size);
  expect(tree.props.style.top + tree.props.style.height).toBe(560 + LOGIN_CONSENT_ROW.hitBottomOverflow);

  expect(radio.props.accessibilityRole).toBe('checkbox');
  expect(radio.props.accessibilityState).toEqual({ checked: true });
  expect(radio.props.accessibilityLabel).not.toMatch(/[<>]/);
  expect(radio.props.style.height).toBeGreaterThanOrEqual(88);
  expect(radio.props.style.width).toBeGreaterThanOrEqual(88);
  expect(radio.props.hitSlop).toBeUndefined();
  const circleTopInHit = radio.props.style.paddingTop;
  const circleBottomInHit = radio.props.style.height - circleTopInHit - LOGIN_CONSENT_ROW.radio.ringSize;
  expect(circleTopInHit).toBeGreaterThanOrEqual(24);
  expect(circleBottomInHit).toBeGreaterThanOrEqual(24);
  expect(radio.props.children.props.style.backgroundColor).toBe(loginPalettes[mode].consentRadioCheckedBg);

  tree.props.onPress();
  expect(toggle).toHaveBeenCalledTimes(1);
  const radioStop = vi.fn();
  radio.props.onPress({ stopPropagation: radioStop });
  expect(radioStop).toHaveBeenCalledOnce();
  expect(toggle).toHaveBeenCalledTimes(2);

  const renderedStatement = LegalStatementText(statementEl.props);
  const segments = renderedStatement.props.children as Array<any>;
  const plainSeg = segments.find((el) => !el.props.accessibilityRole);
  const termsSeg = segments.find((el) => el.props.testID === 'login.consent.termsLink');
  const privacySeg = segments.find((el) => el.props.testID === 'login.consent.privacyLink');
  expect(plainSeg).toBeDefined();
  expect(plainSeg.props.onPress).toBeUndefined();
  expect(termsSeg).toBeDefined();
  expect(privacySeg).toBeDefined();

  const termsStop = vi.fn();
  termsSeg.props.onPress({ stopPropagation: termsStop });
  expect(termsStop).toHaveBeenCalledOnce();
  expect(openTerms).toHaveBeenCalledOnce();
  expect(toggle).toHaveBeenCalledTimes(2);

  const privacyStop = vi.fn();
  privacySeg.props.onPress({ stopPropagation: privacyStop });
  expect(privacyStop).toHaveBeenCalledOnce();
  expect(openPrivacy).toHaveBeenCalledOnce();
  expect(toggle).toHaveBeenCalledTimes(2);
});

describe("parseLegalSegments(单 key 内联链接标记,词序无关)", () => {
  it("zh 语序:前缀文本 + terms/privacy 链接段 + 连接词", () => {
    expect(
      parseLegalSegments(
        "我已阅读并同意 <terms>服务条款</terms> 和 <privacy>隐私协议</privacy>",
      ),
    ).toEqual([
      { kind: "text", text: "我已阅读并同意 " },
      { kind: "terms", text: "服务条款" },
      { kind: "text", text: " 和 " },
      { kind: "privacy", text: "隐私协议" },
    ]);
  });

  it("ja 语序:链接前置 + 尾缀文本", () => {
    expect(
      parseLegalSegments(
        "<terms>利用規約</terms>と<privacy>プライバシーポリシー</privacy>を読み、同意します",
      ),
    ).toEqual([
      { kind: "terms", text: "利用規約" },
      { kind: "text", text: "と" },
      { kind: "privacy", text: "プライバシーポリシー" },
      { kind: "text", text: "を読み、同意します" },
    ]);
  });

  it("无标记文本原样单段透传", () => {
    expect(parseLegalSegments("plain")).toEqual([
      { kind: "text", text: "plain" },
    ]);
  });
});

describe("LEGAL_LINKS(区域分流,测试构建 = cn)", () => {
  it("cn 构建 → cindy.cn 双链接", () => {
    expect(LEGAL_LINKS.termsOfService).toBe(
      "https://cindy.cn/terms",
    );
    expect(LEGAL_LINKS.privacyPolicy).toBe(
      "https://cindy.cn/privacy",
    );
  });
});

describe("consent 双态色板(figma wave5 SVG 源码核对值,与桌面 --login-consent-* 同源)", () => {
  it("radio 四态双模式反色(选中 = 对勾非圆点)", () => {
    expect(loginPalettes.light.consentRadioBg).toBe("#F1F0F1");
    expect(loginPalettes.light.consentRadioBorder).toBe("#434343");
    expect(loginPalettes.light.consentRadioCheckedBg).toBe("#2A2828");
    expect(loginPalettes.light.consentRadioCheck).toBe("#FFFFFF");
    expect(loginPalettes.dark.consentRadioBg).toBe("#2A2828");
    expect(loginPalettes.dark.consentRadioBorder).toBe("#F1F0F1");
    expect(loginPalettes.dark.consentRadioCheckedBg).toBe("#F1F0F1");
    expect(loginPalettes.dark.consentRadioCheck).toBe("#2A2828");
  });

  it("弹窗遮罩黑 85% 两模式同值;次级钮 wave5 双色小按钮双态", () => {
    expect(loginPalettes.light.consentOverlay).toBe("rgba(0, 0, 0, 0.85)");
    expect(loginPalettes.dark.consentOverlay).toBe("rgba(0, 0, 0, 0.85)");
    expect(loginPalettes.light.secondaryButtonBg).toBe("#EEEEEE");
    expect(loginPalettes.light.secondaryButtonBorder).toBe("#FFFFFF");
    expect(loginPalettes.light.secondaryButtonText).toBe("#2A2828");
    expect(loginPalettes.dark.secondaryButtonBg).toBe("#434141");
    expect(loginPalettes.dark.secondaryButtonBorder).toBe("#565454");
    expect(loginPalettes.dark.secondaryButtonText).toBe("#EEEEEE");
    expect(loginPalettes.light.overlaySecondaryPressed).toBe(
      "rgba(0, 0, 0, 0.1)",
    );
    expect(loginPalettes.dark.overlaySecondaryPressed).toBe(
      "rgba(0, 0, 0, 0.2)",
    );
  });
});

describe("consent 文案(5 语 catalog 全给标记链接段)", () => {
  it.each(["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-PT", "pt-BR"] as const)(
    "%s:statement 与 body 均含 terms/privacy 标记",
    (locale) => {
      const messages = loginMessages[locale];
      for (const key of ["consentStatement", "consentDialogBody"] as const) {
        const text = messages[key];
        expect(text).toMatch(/<terms>.+<\/terms>/);
        expect(text).toMatch(/<privacy>.+<\/privacy>/);
      }
      expect(messages.consentDialogTitle.length).toBeGreaterThan(0);
      expect(messages.consentAgree.length).toBeGreaterThan(0);
      expect(messages.consentDisagree.length).toBeGreaterThan(0);
    },
  );

  it.each(["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-PT", "pt-BR"] as const)(
    "%s:catalog 过 parser 严校验",
    (locale) => {
      const messages = loginMessages[locale];
      for (const key of ["consentStatement", "consentDialogBody"] as const) {
        const segments = parseLegalSegments(messages[key]);
        expect(segments.filter((s) => s.kind === "terms")).toHaveLength(1);
        expect(segments.filter((s) => s.kind === "privacy")).toHaveLength(1);
        for (const s of segments) {
          expect(s.text.length).toBeGreaterThan(0);
          expect(s.text).not.toMatch(/[<>]/);
          if (s.kind !== "text") expect(s.text.length).toBeGreaterThan(1);
        }
      }
    },
  );
});

describe("consent radio 无障碍(codex P1 双修:读屏标签 + 44pt 触摸区)", () => {
  it("触摸区常量:pressSize ≥88 设计px(phone ~0.5 缩放 → ≈44pt),行底 622 不变", () => {
    const { radio } = LOGIN_CONSENT_ROW;
    expect(radio.pressSize).toBeGreaterThanOrEqual(88);
    expect(radio.hitSize).toBe(24);
    expect(radio.ringSize).toBe(20);
    expect(LOGIN_CONSENT_ROW.y + LOGIN_CONSENT_ROW.height).toBe(
      560 + LOGIN_CONSENT_ROW.bottomOverflow,
    );
    expect(radio.pressSize).toBeLessThanOrEqual(
      LOGIN_CONSENT_ROW.y + LOGIN_CONSENT_ROW.height,
    );
  });

  it("读屏标签:accessibilityLabel = 协议声明剥标记纯文本,多语随 i18n 无新增 key", () => {
    for (const locale of ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-PT", "pt-BR"] as const) {
      const label = parseLegalSegments(loginMessages[locale].consentStatement)
        .map((segment) => segment.text)
        .join("");
      expect(label.length).toBeGreaterThan(5);
      expect(label).not.toMatch(/[<>]/);
    }
  });
});
