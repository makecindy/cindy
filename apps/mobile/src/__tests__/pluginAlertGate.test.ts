import { describe, it, expect, vi } from "vitest";
import { updatePluginAlert } from "../notifications/pluginAlertGate";

describe("explicit phone choice", () => {
  const allowed = async () => true;
  const create = () => ({
    pageId: "page",
    enabled: false,
    current: () => true,
    bound() { return this.current(); },
    write: vi.fn(async (enabled: boolean) => ({ enabled })),
  });
  it("requires both permissions to enable and never blocks disabling", async () => {
    const c = create();
    expect(await updatePluginAlert(c, true, async () => false)).toBe("denied");
    expect(c.write).not.toHaveBeenCalled();
    expect(await updatePluginAlert(c, false, async () => false)).toBe("saved");
    expect(c.write).toHaveBeenCalledWith(false);
    expect(await updatePluginAlert(c, true, allowed)).toBe("saved");
  });
  it("fences a change during permissions and while waiting for a receipt", async () => {
    const c = create();
    expect(
      await updatePluginAlert(c, true, async () => {
        c.current = () => false;
        return true;
      }),
    ).toBe("stale");
    expect(c.write).not.toHaveBeenCalled();
    c.current = () => true;
    c.write.mockImplementationOnce(async (enabled) => {
      c.current = () => false;
      return { enabled };
    });
    expect(await updatePluginAlert(c, true, allowed)).toBe("stale");
    expect(c.write).toHaveBeenCalledTimes(1);
  });
  it("does not retry or assume success after a wrong or absent receipt", async () => {
    const c = create();
    c.write.mockRejectedValueOnce(Error("no receipt"));
    expect(await updatePluginAlert(c, true, allowed)).toBe("unknown");
    c.write.mockResolvedValueOnce({ enabled: false });
    expect(await updatePluginAlert(c, true, allowed)).toBe("unknown");
    expect(c.write).toHaveBeenCalledTimes(2);
  });
});
