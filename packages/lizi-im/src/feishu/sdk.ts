let sdk: typeof import('@larksuiteoapi/node-sdk') | undefined;
let loading: Promise<typeof import('@larksuiteoapi/node-sdk')> | undefined;

export function getFeishuSdk() {
  return sdk;
}

export function loadFeishuSdk() {
  if (sdk) return Promise.resolve(sdk);
  loading ??= import('@larksuiteoapi/node-sdk').then(
    (mod) => {
      sdk = mod;
      return mod;
    },
    (err) => {
      loading = undefined;
      throw err;
    },
  );
  return loading;
}
