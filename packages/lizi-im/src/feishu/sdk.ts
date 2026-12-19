let sdk: typeof import('@larksuiteoapi/node-sdk') | undefined;

export function getFeishuSdk() {
  return sdk;
}

export async function loadFeishuSdk() {
  sdk ??= await import('@larksuiteoapi/node-sdk');
  return sdk;
}
