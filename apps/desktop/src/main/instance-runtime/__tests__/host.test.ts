import { expect, it, vi } from "vitest";
import { getInstanceSession } from "../host.js";

const mock = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }));
vi.mock("electron", () => ({ net: { fetch: mock.fetch }, safeStorage: {} }));
vi.mock("../config.js", () => ({
  getInstanceConfig: () => ({
    userDataDir: "test-user-data",
    deviceId: "test-device",
    membershipId: "test-membership",
    authProtocol: "instance-v1",
    credentialSource: "bootstrap",
    bootstrapFile: "test-bootstrap-file",
  }),
}));
vi.mock("../store.js", () => ({
  createInstanceStore: () => ({ preflight() {}, read: () => null, write() {} }),
  readBootstrapFile: () => "test-bootstrap-token",
}));

it("exchanges the instance credential without session cookies and refuses redirects", async () => {
  mock.fetch.mockResolvedValue(new Response("{}", { status: 500 }));
  await expect(getInstanceSession("https://auth.example.invalid", "global", () => true).rotate()).rejects.toThrow();
  expect(mock.fetch).toHaveBeenCalledWith(
    expect.stringContaining("https://auth.example.invalid"),
    expect.objectContaining({ credentials: "omit", redirect: "error" }),
  );
});
