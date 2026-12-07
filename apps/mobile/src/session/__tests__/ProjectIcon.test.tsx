// @vitest-environment jsdom
import { createHash } from "node:crypto";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ owner: { id: "a" }, read: vi.fn(), mode: 'light' as 'light' | 'dark' }));
vi.mock('react-native-svg', () => ({
  Defs: ({ children }: any) => <defs>{children}</defs>,
  LinearGradient: ({ children, ...props }: any) => <linearGradient {...props}>{children}</linearGradient>,
  Stop: (props: any) => <stop {...props} />,
}));
vi.mock("react-native", () => ({
  Image: ({ source }: any) => <img src={source.uri} />,
  View: ({ children }: any) => <div>{children}</div>,
}));
vi.mock("lucide-react-native", () => ({
  Folder: () => null,
  createLucideIcon: (_name: string, nodes: readonly (readonly [string, Record<string, string>])[]) =>
    ({ children, color, fill }: any) => <svg stroke={color} fill={fill}>
      {nodes.map(([tag, attrs], index) => React.createElement(tag, { ...attrs, key: index }))}
      {children}
    </svg>,
  Icon: ({ children, color, fill, iconNode }: any) => <svg stroke={color} fill={fill}>
    {iconNode.map(([tag, attrs]: [string, Record<string, string>], index: number) => React.createElement(tag, { ...attrs, key: index }))}
    {children}
  </svg>,
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: any) => <span>{children}</span>,
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: { textPrimary: "#222222" }, mode: h.mode }),
  typeScale: {},
  lineHeight: {},
  radius: {},
  fontWeight: {},
  iconStroke: {},
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({ invoke: h.read }),
}));
vi.mock("@/auth/authOwnerGeneration", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/auth/authOwnerGeneration")>(),
  getMobileAuthOwner: () => h.owner,
  isMobileAuthOwnerCurrent: (owner: unknown) => owner === h.owner,
}));
import { ProjectIcon } from "../ProjectIcon";
import { projectSymbolPaintNode } from '@cindy/maker-shared';
it('uses unique SVG gradients and theme-specific multistop paint', () => {
  const props = { value: 'symbol:CindyMark:gradient-holo', projectKey: 'local:/repo', projectName: 'Repo', automaticEnabled: false };
  h.mode = 'light';
  const light = renderToString(<><ProjectIcon {...props} /><ProjectIcon {...props} /></>);
  const ids = [...light.matchAll(/<linearGradient id="([^"]+)"/g)].map((match) => match[1]);
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toBe(ids[1]);
  expect(light).toContain(`stroke="url(#${ids[0]})"`);
  expect(light).toContain(`fill="url(#${ids[0]})"`);
  expect(light).toContain('stop-color="#2fd3f5"');
  expect(light).toContain('offset="33%"');
  expect((light.match(/<stop /g) ?? [])).toHaveLength(8);
  h.mode = 'dark';
  const dark = renderToString(<ProjectIcon {...props} />);
  expect(dark).toContain('stop-color="#4fdcf8"');
  expect(dark).not.toContain('stop-color="#2fd3f5"');
  h.mode = 'light';
});
it('paints Palette currentColor nodes while preserving explicit SVG paint', () => {
  const html = renderToString(<ProjectIcon value="symbol:Palette:gradient-holo" projectKey="local:/repo" projectName="Repo" automaticEnabled={false} />);
  const root = document.createElement('div');
  root.innerHTML = html;
  const gradient = root.querySelector('linearGradient');
  const paint = `url(#${gradient?.id})`;
  expect(root.querySelectorAll('circle[fill]')).toHaveLength(4);
  expect([...root.querySelectorAll('circle[fill]')].every((node) => node.getAttribute('fill') === paint)).toBe(true);
  const nodes = projectSymbolPaintNode([
    ['circle', { fill: 'none', stroke: '#123456' }],
    ['path', { fill: '#abcdef', stroke: 'currentColor' }],
  ], paint);
  expect(nodes[0]?.[1]).toEqual({ fill: 'none', stroke: '#123456' });
  expect(nodes[1]?.[1]).toEqual({ fill: '#abcdef', stroke: paint });
});
it("shares image downloads and never displays bytes belonging to the previous owner or device", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const element = document.createElement("div");
  const root = createRoot(element);
  const base64 = "iVBORw0KGgo=";
  const hash = createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");
  const icon = `cindy-media://blobs/${hash}.png`;
  const image = `data:image/png;base64,${base64}`;
  const props = {
    value: icon,
    projectKey: "local:/repo",
    projectName: "Repo",
    deviceId: "pc",
  };
  const render = async (overrides = {}) =>
    act(async () => {
      root.render(
        <>
          <ProjectIcon {...props} {...overrides} />
          <ProjectIcon {...props} {...overrides} />
        </>,
      );
    });
  try {
    h.read.mockResolvedValue(image);
    await render();
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.read).toHaveBeenCalledWith("pc", "sidebar-settings:get-project-icon-image", [
      { projectKey: "local:/repo" },
    ]);
    const imgs = element.querySelectorAll("img");
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute("src")).toBe(image);
    let resolve!: (data: string) => void;
    h.read.mockImplementation(
      () =>
        new Promise<string>((done) => {
          resolve = done;
        }),
    );
    h.owner = { id: "b" };
    await render();
    expect(element.querySelector("img")).toBeNull();
    expect(h.read).toHaveBeenCalledTimes(2);
    const previousDevice = resolve;
    await render({ deviceId: "other" });
    const settle = resolve;
    await act(async () => previousDevice(image));
    expect(element.querySelector("img")).toBeNull();
    expect(h.read).toHaveBeenCalledTimes(3);
    await act(async () => settle(image));
    expect(element.querySelectorAll("img")).toHaveLength(2);
    await render({
      value: `cindy-media://blobs/${"b".repeat(64)}.png`,
      deviceId: "other",
    });
    expect(element.querySelector("img")).toBeNull();
    expect(h.read).toHaveBeenCalledTimes(4);
  } finally {
    await act(async () => root.unmount());
  }
});
