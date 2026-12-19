import { describe, expect, it } from "vitest";
import {
  BYOK_PLUGIN_ENGINES_CAPABILITY,
  BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY,
  parseByokCredentialsResponse,
  parseByokProvidersResponse,
} from "../byok.js";

const directory = {
  schemaVersion: 1,
  organizationId: "org-a",
  revision: "1",
  providers: [
    {
      id: "byok-provider-a",
      name: "企业模型",
      connectionRevision: 1,
      models: [
        {
          nativeApi: "openai-completions",
          id: "byok/a/chat",
          name: "Chat",
          currency: "CNY",
          mode: "chat",
          agents: ["pi"],
          perAgent: { pi: { wireProtocol: "openai-completions" } },
          contextWindow: 128000,
          inputCostPerToken: 0,
          outputCostPerToken: 0.000002,
        },
      ],
    },
  ],
};
const ready = {
  providerId: "byok-provider-a",
  connectionRevision: 1,
  status: "ready",
  endpoint: "https://gateway.example.invalid/v1",
  apiKey: "invalid-test-key",
};
const credentials = {
  schemaVersion: 1,
  organizationId: "org-a",
  credentials: [ready],
};

describe("BYOK wire contract", () => {
  it("accepts a plugin-only chat model only when negotiated and drops malformed bindings without losing built-in models", () => {
    const provider = directory.providers[0]!;
    const binding = { market: "organization", pluginId: "c" + "a".repeat(24), ghostId: "droid", name: "Droid" };
    const model = { ...provider.models[0], id: "plugin-only", nativeApi: "anthropic-messages", agents: [], perAgent: {}, pluginEngine: { wireProtocol: "anthropic-messages" } };
    const response = { ...directory, schemaVersion: 3, providers: [{ ...provider, pluginEngine: binding, models: [...provider.models, model] }] };
    const capabilities = [BYOK_PLUGIN_ENGINES_CAPABILITY];
    expect(parseByokProvidersResponse(response, capabilities)).toMatchObject({
      ok: true, value: { providers: [{ pluginEngine: binding, models: [{ id: provider.models[0]!.id }, { id: "plugin-only", agents: [], pluginEngine: model.pluginEngine }] }] },
    });
    expect(parseByokProvidersResponse(response).ok).toBe(false);
    const malformed = { ...response, providers: [{ ...response.providers[0], pluginEngine: { ...binding, market: "public" } }] };
    const result = parseByokProvidersResponse(malformed, capabilities);
    expect(result).toMatchObject({ ok: true, value: { providers: [{ models: [{ id: provider.models[0]!.id }, { id: "plugin-only", invalidPluginEngineModel: true }] }] } });
    if (result.ok) {
      expect(result.value.providers[0]).not.toHaveProperty("pluginEngine");
      expect(result.value.providers[0]?.invalidPluginEngine).toMatchObject({ ghostId: "droid" });
    }
    expect(parseByokProvidersResponse({ ...response, providers: [{ ...provider, pluginEngine: binding, models: [{ ...provider.models[0], pluginEngine: model.pluginEngine }] }] }).ok).toBe(false);
  });

  it.each([
    { nativeApi: "openai-responses", mode: "chat" },
    { nativeApi: "openai-images", mode: "image_generation", agents: [], perAgent: {} },
  ])("pauses a binding for incompatible plugin model metadata (%#)", patch => {
    const provider = directory.providers[0]!;
    const binding = { market: "organization", pluginId: "c" + "a".repeat(24), ghostId: "droid", name: "Droid" };
    const model = { ...provider.models[0], id: "other", ...patch, pluginEngine: { wireProtocol: "anthropic-messages" } };
    const result = parseByokProvidersResponse({ ...directory, schemaVersion: 3, providers: [{ ...provider, pluginEngine: binding, models: [...provider.models, model] }] }, [BYOK_PLUGIN_ENGINES_CAPABILITY]);
    expect(result).toMatchObject({ ok: true, value: { providers: [{ pluginEngine: binding, invalidPluginEngine: { ghostId: "droid" }, models: [{ id: provider.models[0]!.id }, { id: "other" }] }] } });
    if (result.ok) expect(result.value.providers[0]!.models[1]).not.toHaveProperty("pluginEngine");
  });

  it("reads v2 artwork and drops unknown directory, provider and image-binding fields", () => {
    const icon = '<svg>' + 'a'.repeat(6133) + '</svg>';
    const imageBinding = {
      enabled: true,
      modelId: "gpt-image-2",
      supportsEdit: true,
      wireModel: "gpt-image-2",
      litellmModel: "byok-provider-a/gpt-image-2",
    };
    const result = parseByokProvidersResponse({
      ...directory,
      schemaVersion: 2,
      futureDirectoryField: true,
      providers: [{
        ...directory.providers[0],
        apiKey: "should-never-be-forwarded",
        icon,
        imageBinding: { ...imageBinding, futureBindingField: true },
      }],
    });
    expect(result).toMatchObject({
      ok: true, value: { schemaVersion: 2, providers: [{ icon }] },
    });
    if (result.ok) {
      expect(result.value).not.toHaveProperty("futureDirectoryField");
      expect(result.value.providers[0]).not.toHaveProperty("apiKey");
      expect(result.value.providers[0].imageBinding).toEqual(imageBinding);
    }
  });

  it.each([42, "data:image/svg+xml,abc", '<svg>' + '图'.repeat(2045) + '</svg>'])(
    "drops unusable artwork while keeping the v2 provider (case %#)",
    (icon) => {
      const response = {
        ...directory, schemaVersion: 2,
        providers: [{ ...directory.providers[0], icon }],
      };
      expect(parseByokProvidersResponse(response)).toEqual(
        parseByokProvidersResponse({ ...directory, schemaVersion: 2 }),
      );
    },
  );

  it("trims SVG artwork in v2 and ignores the field in v1", () => {
    const response = { ...directory, providers: [{ ...directory.providers[0], icon: "  <svg/>\n" }] };
    expect(parseByokProvidersResponse({ ...response, schemaVersion: 2 })).toMatchObject({
      ok: true, value: { providers: [{ icon: "<svg/>" }] },
    });
    expect(parseByokProvidersResponse(response)).toEqual(parseByokProvidersResponse(directory));
  });

  const v3 = (upstreamAccess?: unknown, schemaVersion = 3) => ({
    ...directory,
    schemaVersion,
    providers: [{
      ...directory.providers[0],
      icon: "<svg/>",
      ...(upstreamAccess === undefined ? {} : { upstreamAccess }),
    }],
  });
  it.each([
    { state: "requires_application", reason: "not_listed" },
    { state: "requires_application", reason: "revoked", applyUrl: "https://apply.example.test/22" },
    { state: "requires_application", reason: "not_listed", applyUrl: "https://a.example.test/" + "a".repeat(1000) },
  ])("reads a v3 upstream lock and keeps v2 artwork (valid fixture %#)", (upstreamAccess) => {
    expect(parseByokProvidersResponse(v3(upstreamAccess))).toMatchObject({
      ok: true,
      value: { schemaVersion: 3, providers: [{ icon: "<svg/>", upstreamAccess }] },
    });
  });

  it("treats a v3 provider without upstreamAccess as open", () => {
    const parsed = parseByokProvidersResponse(v3());
    expect(parsed).toMatchObject({ ok: true, value: { schemaVersion: 3, providers: [{ icon: "<svg/>" }] } });
    if (parsed.ok) expect(parsed.value.providers[0]).not.toHaveProperty("upstreamAccess");
  });

  it.each([
    ["null", null],
    ["wrong state", { state: "approved", reason: "not_listed" }],
    ["unknown reason", { state: "requires_application", reason: "idle" }],
    ["missing reason", { state: "requires_application" }],
    ["extra key", { state: "requires_application", reason: "revoked", note: "x" }],
    ["http link", { state: "requires_application", reason: "revoked", applyUrl: "http://apply.example.test" }],
    ["unparseable link", { state: "requires_application", reason: "revoked", applyUrl: "apply" }],
    ["non-string link", { state: "requires_application", reason: "revoked", applyUrl: 1 }],
    ["oversized link", { state: "requires_application", reason: "revoked", applyUrl: "https://a.example.test/" + "a".repeat(1002) }],
  ])("rejects a malformed v3 upstream lock (%s)", (_name, upstreamAccess) => {
    expect(parseByokProvidersResponse(v3(upstreamAccess)).ok).toBe(false);
  });

  it.each([1, 2])("rejects upstreamAccess in a v%i directory", (schemaVersion) => {
    const access = { state: "requires_application", reason: "not_listed" };
    expect(parseByokProvidersResponse(v3(access, schemaVersion)).ok).toBe(false);
  });

  it("preserves a full Provider-prefixed model ID and rejects oversized IDs", () => {
    const providerId = "byok-" + "p".repeat(186);
    const id = providerId + "/" + "m".repeat(256);
    const response = (modelId: string) => ({
      ...directory,
      providers: [
        {
          ...directory.providers[0],
          id: providerId,
          models: [{ ...directory.providers[0].models[0], id: modelId }],
        },
      ],
    });
    const parsed = parseByokProvidersResponse(response(id));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.providers[0].models[0].id).toBe(id);
    expect(parseByokProvidersResponse(response(id + "m")).ok).toBe(false);
    expect(parseByokProvidersResponse(response("m".repeat(257))).ok).toBe(
      false,
    );
  });

  it("reuses model metadata and preserves an explicit zero price", () => {
    const result = parseByokProvidersResponse(directory);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.providers[0].models[0].nativeApi).toBe(
        "openai-completions",
      );
      expect(result.value.providers[0].models[0].inputCostPerToken).toBe(0);
      expect(
        result.value.providers[0].models[0].perAgent.pi?.wireProtocol,
      ).toBe("openai-completions");
    }
  });
  it("accepts only the strict image binding contract", () => {
    const imageBinding = {
      enabled: true,
      modelId: "gpt-image-2",
      name: "Enterprise Images",
      supportsEdit: true,
      wireModel: "gpt-image-2",
      litellmModel: "byok-provider-a/gpt-image-2",
    };
    const response = {
      ...directory,
      providers: [{ ...directory.providers[0], imageBinding }],
    };
    const parsed = parseByokProvidersResponse(response);
    expect(parsed.ok).toBe(true);
    if (parsed.ok)
      expect(parsed.value.providers[0].imageBinding).toEqual(imageBinding);

    for (const malformed of [
      { ...imageBinding, enabled: false },
      { ...imageBinding, supportsEdit: "yes" },
    ]) {
      expect(
        parseByokProvidersResponse({
          ...directory,
          providers: [{ ...directory.providers[0], imageBinding: malformed }],
        }).ok,
      ).toBe(false);
    }
  });
  it("accepts an authoritative empty directory", () => {
    expect(parseByokProvidersResponse({ ...directory, providers: [] }).ok).toBe(
      true,
    );
  });
  it("rejects duplicate providers and invalid known fields", () => {
    expect(
      parseByokProvidersResponse({
        ...directory,
        providers: [...directory.providers, ...directory.providers],
      }).ok,
    ).toBe(false);
    for (const extra of [
      { id: "xd" },
      { connectionRevision: 0 },
      { models: [] },
    ]) {
      expect(
        parseByokProvidersResponse({
          ...directory,
          providers: [{ ...directory.providers[0], ...extra }],
        }).ok,
      ).toBe(false);
    }
  });
  it("rejects malformed model metadata instead of accepting a partial snapshot", () => {
    expect(
      parseByokProvidersResponse({
        ...directory,
        providers: [
          {
            ...directory.providers[0],
            models: [
              { ...directory.providers[0].models[0], currency: "UNKNOWN" },
            ],
          },
        ],
      }).ok,
    ).toBe(false);
  });
  it("requires an explicit Pi protocol and rejects duplicate model IDs", () => {
    const model = directory.providers[0].models[0];
    for (const models of [
      [{ ...model, perAgent: { pi: {} } }],
      [model, model],
    ]) {
      expect(
        parseByokProvidersResponse({
          ...directory,
          providers: [{ ...directory.providers[0], models }],
        }).ok,
      ).toBe(false);
    }
  });
  it("accepts standalone image-generation models without chat engines", () => {
    const result = parseByokProvidersResponse({
      ...directory,
      providers: [
        {
          ...directory.providers[0],
          models: [
            directory.providers[0].models[0],
            {
              nativeApi: "openai-images",
              id: "byok/a/gpt-image-2",
              name: "Draw",
              currency: "CNY",
              mode: "image_generation",
              agents: [],
              perAgent: {},
              modalities: { input: ["text", "image"], output: ["image"] },
            },
          ],
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(
        result.value.providers[0].models.map((model) => model.mode),
      ).toEqual(["chat", "image_generation"]);
      expect(result.value.providers[0].models[1]?.agents).toEqual([]);
      expect(result.value.providers[0].models[1]?.nativeApi).toBe(
        "openai-images",
      );
    }
  });
  it("rejects image-generation models that still declare chat engines", () => {
    expect(
      parseByokProvidersResponse({
        ...directory,
        providers: [
          {
            ...directory.providers[0],
            models: [
              { ...directory.providers[0].models[0], mode: "image_generation" },
            ],
          },
        ],
      }).ok,
    ).toBe(false);
  });
  it("rejects video and other gateway-unready standalone modes", () => {
    const model = directory.providers[0].models[0];
    for (const mode of [
      "video_generation",
      "audio_speech",
      "embedding",
      "realtime",
    ]) {
      expect(
        parseByokProvidersResponse({
          ...directory,
          providers: [
            {
              ...directory.providers[0],
              models: [{ ...model, mode, agents: [], perAgent: {} }],
            },
          ],
        }).ok,
      ).toBe(false);
    }
  });
  it("accepts independently ready, pending and failed credential items", () => {
    expect(
      parseByokCredentialsResponse({
        ...credentials,
        credentials: [
          ready,
          {
            providerId: "byok-provider-b",
            connectionRevision: 2,
            status: "pending",
          },
          {
            providerId: "byok-provider-c",
            connectionRevision: 3,
            status: "error",
            code: "REVOKED",
          },
        ],
      }).ok,
    ).toBe(true);
  });
  it("allows HTTP only for loopback inference endpoints", () => {
    for (const endpoint of [
      "http://127.0.0.1:32769",
      "http://localhost:32769",
      "http://[::1]:32769",
    ]) {
      expect(
        parseByokCredentialsResponse({
          ...credentials,
          credentials: [{ ...ready, endpoint }],
        }).ok,
      ).toBe(true);
    }
    expect(
      parseByokCredentialsResponse({
        ...credentials,
        credentials: [
          { ...ready, endpoint: "http://gateway.example.invalid/v1" },
        ],
      }).ok,
    ).toBe(false);
  });
  it("rejects duplicate, incomplete, ambiguous and unsafe credentials without echoing secrets", () => {
    expect(
      parseByokCredentialsResponse({
        ...credentials,
        credentials: [ready, ready],
      }).ok,
    ).toBe(false);
    for (const patch of [
      { apiKey: "" },
      { connectionRevision: 1.5 },
      { status: "pending" },
      { endpoint: "http://gateway.example.invalid" },
      { endpoint: "https://user:secret@example.invalid/v1" },
      { endpoint: "https://example.invalid/v1?key=secret" },
    ]) {
      const result = parseByokCredentialsResponse({
        ...credentials,
        credentials: [{ ...ready, ...patch }],
      });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("invalid-test-key");
    }
  });
});

describe("BYOK upstream guide copy", () => {
  const plugin = BYOK_PLUGIN_ENGINES_CAPABILITY;
  const guide = BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY;
  const both = [plugin, guide];
  const access = { state: "requires_application", reason: "revoked" };
  const provider = directory.providers[0]!;
  const parse = (upstreamGuide: unknown) => parseByokProvidersResponse({ ...directory,
    schemaVersion: 3, capabilities: [guide], providers: [{ ...provider, upstreamAccess: access, upstreamGuide }],
  }, both);

  it.each([1, 2, 3])("negotiates known capabilities in canonical order on v%i", schemaVersion => {
    for (const [requested, echoed, confirmed] of [
      [[], [], []], [both, [], []], [both, [plugin], [plugin]], [both, [guide], [guide]],
      [both, both, both], [both, [guide, "future", guide, plugin, plugin], both],
      [[plugin], both, [plugin]], [[guide], both, [guide]], [[], both, []],
    ]) {
      const capabilities = schemaVersion === 3 && confirmed!.length ? confirmed : undefined;
      for (const providers of [[], [{ ...provider, upstreamGuide: { hint: "Ignored without a lock" } }]]) {
        const result = parseByokProvidersResponse({ ...directory, schemaVersion, capabilities: echoed, providers }, requested);
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.value.capabilities).toEqual(capabilities);
        expect(result.value.providers).toHaveLength(providers.length);
        if (providers.length) expect(result.value.providers[0]).not.toHaveProperty("upstreamGuide");
      }
    }
  });

  it.each([
    [[], [guide]], [[plugin], [guide, plugin]], [both, undefined], [both, [plugin]], [both, "invalid"],
  ] as const)("retains the lock without a negotiated guide (%j, %j)", (requested, echoed) => {
    const parsed = parseByokProvidersResponse({ ...directory, schemaVersion: 3, capabilities: echoed,
      providers: [{ ...provider, upstreamAccess: access, upstreamGuide: { hint: "Custom" } }],
    }, requested);
    expect(parsed).toMatchObject({ ok: true, value: { providers: [{ upstreamAccess: access }] } });
    if (parsed.ok) expect(parsed.value.providers[0]).not.toHaveProperty("upstreamGuide");
  });

  it("normalizes both fields, preserves LF in descriptions and counts Unicode code points", () => {
    const hint = "🧪".repeat(100);
    const description = "🧪".repeat(496) + "\na\nb";
    expect(parse({ hint: " " + hint + "  ", description: " \r\n" + description.replace("\n", "\r\n").replace("a\n", "a\r") + " " }))
      .toMatchObject({ ok: true, value: { providers: [{ upstreamGuide: { hint, description } }] } });
  });

  it.each(["\0", "\t", "\x1f", "\x7f", "\x85", "\u2028", "\u2029", "\u061c", "\u200e", "\u202e", "\u2067", "\ud800", "\udc00"])(
    "drops a malformed field and retains its valid sibling and original lock (%j)", forbidden => {
      const bad = "first" + forbidden + "second";
      for (const field of ["hint", "description"] as const) {
        const other = field === "hint" ? "description" : "hint";
        const parsed = parse({ [field]: bad, [other]: "Keep me" });
        expect(parsed).toMatchObject({ ok: true, value: { providers: [{ upstreamAccess: access }] } });
        if (parsed.ok) expect(parsed.value.providers[0]?.upstreamGuide).toEqual({ [other]: "Keep me" });
      }
    },
  );

  it.each([null, [], true, {}, { hint: " ", description: 0 }, { hint: "Long\r\nhint", description: "🧪".repeat(501) },
    { hint: "🧪".repeat(101), description: "\n" }, { hint: "\rLeading", description: "Text\t" }])("omits guide copy when no field is usable (%j)", upstreamGuide => {
    const parsed = parse(upstreamGuide);
    expect(parsed).toMatchObject({ ok: true, value: { providers: [{ upstreamAccess: access }] } });
    if (parsed.ok) expect(parsed.value.providers[0]).not.toHaveProperty("upstreamGuide");
  });
});
