import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pdf = "experiments/pdf-vector";
export async function buildStaticWorkbench(out, { desktop = false } = {}) {
  out = resolve(out);
  const runtime = join(root, pdf, "node_modules/pdfjs-dist");
  const installed = JSON.parse(await readFile(join(runtime, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(join(root, pdf, "package-lock.json"), "utf8"));
  if (installed.version !== lock.packages["node_modules/pdfjs-dist"].version) {
    throw new Error("Install the pinned PDF.js with npm ci --prefix experiments/pdf-vector.");
}
const files = [
  "LICENSE", "styles.css", "images/fig1.png", "src",
  ...(desktop ? [] : ["dist/app-file.js"]),
  ...["app.mjs", "file-import.mjs", "geometry.mjs", "markers.mjs", "outline.mjs",
    "project.mjs", "tick-snap.mjs", "workbench.mjs", "styles.css", "workbench.css"].map(name => pdf + "/" + name),
];
const within = relative(root, out);
if (!within || within.split(/[\\/]/).includes(".git")) throw new Error("Use a separate site output directory.");
await mkdir(out, { recursive: true });
if ((await readdir(out)).length) throw new Error("Site output directory is not empty.");
for (const name of files) {
  await cp(join(root, name), join(out, name), { recursive: true, errorOnExist: true, force: false });
}
const marker = /<script data-scidigitizer-loader(?: data-local-pdf)?>/;
const html = await readFile(join(root, "index.html"), "utf8");
if (!marker.test(html)) throw new Error("Cannot enable the PDF workbench.");
await writeFile(join(out, "index.html"), html.replace(marker, "<script data-scidigitizer-loader data-local-pdf>"));
const frame = await readFile(join(root, pdf, "index.html"), "utf8");
const frameMarker = /<html lang="zh-CN"(?: data-static-pdf)?>/;
if (!frameMarker.test(frame)) throw new Error("Cannot locate the PDF frame entry.");
// The frame itself is lazy. Request its modules concurrently once a PDF is picked.
const preload = '  <link rel="modulepreload" href="./pdf-runtime/legacy/build/pdf.min.mjs">\n'
  + '  <link rel="modulepreload" href="./pdf-runtime/legacy/build/pdf.worker.min.mjs">\n';
const moduleEntry = '  <script type="module" src="app.mjs"></script>';
const frameHtml = frame.replace(frameMarker, '<html lang="zh-CN" data-static-pdf>');
if (!frameHtml.includes(moduleEntry)) throw new Error("Cannot locate the PDF frame module.");
await writeFile(join(out, pdf, "index.html"), frameHtml.includes(preload)
  ? frameHtml : frameHtml.replace(moduleEntry, preload + moduleEntry));
for (const name of ["LICENSE", "cmaps", "standard_fonts", "iccs", "wasm",
  "legacy/build/pdf.min.mjs", "legacy/build/pdf.worker.min.mjs", "legacy/build/pdf.renderer.min.mjs"]) {
  const dst = join(out, pdf, "pdf-runtime", name);
  await mkdir(dirname(dst), { recursive: true });
  await cp(join(runtime, name), dst, { recursive: true, dereference: true, errorOnExist: true, force: false });
}
if (!desktop) await writeFile(join(out, ".nojekyll"), "");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2] ? resolve(process.argv[2]) : resolve(root, "build/pages");
  await buildStaticWorkbench(out);
  console.log("Prepared static image and PDF workbench at " + out);
}
