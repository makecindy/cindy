export type LoginEmailCaptchaGate = () => Promise<string | null | undefined>;

let gate: LoginEmailCaptchaGate | null = null;

export function setLoginEmailCaptchaGate(value: LoginEmailCaptchaGate | null): void {
  gate = value;
}

export function getLoginEmailCaptchaGate(): LoginEmailCaptchaGate | null {
  return gate;
}
