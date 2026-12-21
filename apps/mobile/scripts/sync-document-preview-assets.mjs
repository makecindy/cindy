import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build, transform } from "esbuild";

function gzipDeterministic(text) {
  const compressed = gzipSync(Buffer.from(text, "utf8"), { level: 9 });
  compressed[9] = 0xff;
  return compressed;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const pdfRoot = join(root, "node_modules/pdfjs-dist");
const modelRoot = join(root, "node_modules/@google/model-viewer");
const output = join(
  root,
  "apps/mobile/src/session/documentPreviewAssets.generated.ts",
);
const runtimeAssetsDir = join(root, "apps/mobile/assets/webview-runtimes");
const pdfVersion = JSON.parse(
  await readFile(join(pdfRoot, "package.json"), "utf8"),
).version;
const modelVersion = JSON.parse(
  await readFile(join(modelRoot, "package.json"), "utf8"),
).version;
const pdfBundle = await build({
  stdin: {
    contents: `import * as pdf from 'pdfjs-dist/legacy/build/pdf.mjs'; import * as worker from 'pdfjs-dist/legacy/build/pdf.worker.mjs'; globalThis.pdfjsLib = pdf; globalThis.pdfjsWorker = worker;`,
    resolveDir: root,
  },
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  charset: "ascii",
  minify: true,
  external: ["node:*"],
  target: ["safari16", "chrome105"],
});
const binaryAssets = {};
for (const [kind, directory, extensions] of [
  ["cMapUrl", "cmaps", [".bcmap"]],
  ["standardFontDataUrl", "standard_fonts", [".pfb", ".ttf"]],
]) {
  binaryAssets[kind] = {};
  for (const name of await readdir(join(pdfRoot, directory))) {
    if (!extensions.some((ext) => name.endsWith(ext))) continue;
    binaryAssets[kind][name] = (
      await readFile(join(pdfRoot, directory, name))
    ).toString("base64");
  }
}
const modelBundle = await build({
  entryPoints: [join(modelRoot, "dist/model-viewer.min.js")],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  charset: "ascii",
  minify: true,
  target: ["safari16", "chrome105"],
});
const modelJs = modelBundle.outputFiles[0].text;
const drawioRawJs = await readFile(
  join(root, "apps/desktop/src/renderer/vendor/drawio/viewer-static.min.js"),
  "utf8",
);
const drawioTransformed = await transform(drawioRawJs, {
  loader: "js",
  charset: "ascii",
  minifyWhitespace: true,
  legalComments: "inline",
  target: ["safari16", "chrome105"],
});
const drawioJs = drawioTransformed.code;
const pdfCss = await readFile(join(pdfRoot, "web/pdf_viewer.css"), "utf8");
const pdfRuntimePayload = JSON.stringify({
  js: pdfBundle.outputFiles[0].text,
  css: pdfCss,
  binaryAssets,
});
await mkdir(runtimeAssetsDir, { recursive: true });
await Promise.all([
  writeFile(
    join(runtimeAssetsDir, "pdf.cgz"),
    gzipDeterministic(pdfRuntimePayload),
  ),
  writeFile(
    join(runtimeAssetsDir, "model-viewer.cgz"),
    gzipDeterministic(modelJs),
  ),
  writeFile(
    join(runtimeAssetsDir, "drawio.cgz"),
    gzipDeterministic(drawioJs),
  ),
  writeFile(
    output,
    [
      `export const MOBILE_PDF_VERSION = ${JSON.stringify(pdfVersion)};`,
      `export const MOBILE_MODEL_VERSION = ${JSON.stringify(modelVersion)};`,
      "",
    ].join("\n"),
  ),
]);
console.log(
  `Generated offline PDF ${pdfVersion}, model-viewer ${modelVersion}, and draw.io compressed runtime assets.`,
);
