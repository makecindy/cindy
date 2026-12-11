import {
  assertPluginOauthIdentityTime,
  pluginOauthIdentityDeadline,
  pluginOauthControllerDeadline,
  oauthExact,
  parsePluginOauthHelloReply,
  pluginOauthTranscript,
  type PluginOauthAction,
  type PluginOauthPeerIdentity,
  type PluginOauthHello,
  type PluginOauthRequest,
} from "@cindy/device-link";
import {
  MobileOauthBox,
  encodeOauthBytes,
  verifyOauthSignature,
  type PluginOauthCrypto,
} from "./pluginOauthCrypto";
const fail = () => new Error("OAUTH_BRIDGE_UNAVAILABLE");
export async function authenticateMobilePluginOauth(deps: {
  crypto: PluginOauthCrypto;
  target: PluginOauthPeerIdentity;
  trustIdentity(
    target: PluginOauthPeerIdentity,
    assertCurrent: () => void,
  ): Promise<void>;
  peer: string;
  action: PluginOauthAction;
  ghostId: string;
  invoke(raw: unknown, cleanup?: boolean): Promise<unknown>;
  assertCurrent(): void;
  now?(): number;
}) {
  const now = deps.now ?? Date.now;
  deps.assertCurrent();
  const startedAt = now();
  const identityDeadline = pluginOauthIdentityDeadline(deps.target, startedAt, startedAt);
  const key = new MobileOauthBox(deps.crypto);
  try {
    const hello: PluginOauthHello = {
      op: "hello",
      version: 3,
      nonce: encodeOauthBytes(deps.crypto.random(32)),
      publicKey: key.publicKey,
      action: deps.action,
    };
    const reply = parsePluginOauthHelloReply(await deps.invoke(hello));
    deps.assertCurrent();
    assertPluginOauthIdentityTime(deps.target, now());
    const deadline = pluginOauthControllerDeadline(reply.expiresAtMs, startedAt, now());
    if (
      identityDeadline <= now() ||
      reply.bootId !== deps.target.bootId ||
      reply.ghostId !== deps.ghostId ||
      !verifyOauthSignature(
        deps.target.publicKey,
        reply.signature,
        pluginOauthTranscript(hello, reply, deps.target, deps.peer),
      )
    )
      throw fail();
    await deps.trustIdentity(deps.target, deps.assertCurrent);
    deps.assertCurrent();
    if (now() >= deadline) throw fail();
    return {
      dispose: () => key.dispose(),
      request: async (request: PluginOauthRequest) => {
        if (request.op !== "cancel") deps.assertCurrent();
        if (now() >= deadline) throw fail();
        const nonce = encodeOauthBytes(deps.crypto.random(32));
        const response = oauthExact(
          await deps.invoke(
            {
              op: "exchange",
              id: reply.id,
              box: await key.seal(
                reply.publicKey,
                `authenticated-plugin-oauth-v3:${reply.id}`,
                "callback",
                { nonce, request },
              ),
            },
            request.op === "cancel",
          ),
          ["box"],
        );
        if (request.op !== "cancel") deps.assertCurrent();
        if (now() >= deadline) throw fail();
        if (typeof response.box !== "string") throw fail();
        const opened = (await key.open(
          reply.publicKey,
          `authenticated-plugin-oauth-v3:${reply.id}`,
          "offer",
          response.box,
        )) as { ok?: unknown };
        const value = oauthExact(
          opened,
          opened?.ok === true ? ["nonce", "ok", "result"] : ["nonce", "ok"],
        );
        if (value.nonce !== nonce || value.ok !== true) throw fail();
        return value.result;
      },
    };
  } catch (e) {
    key.dispose();
    throw e;
  }
}
