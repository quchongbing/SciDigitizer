import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { extractArchive, hostPackageSuffixes, localPackageRoot } from "./desktop-platform.mjs";
import { verifyPackageContents } from "./verify-release.mjs";
import { projectFixturePdf } from "../experiments/pdf-vector/fixture-pdf.mjs";
import { testNativeWorkbench } from "./native-workbench-probe.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const packages = process.argv[2] ?? localPackageRoot(root);
const metadata = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const suffix = process.platform === "linux" && process.arch === "arm64"
  ? "linux-arm64.zip"
  : hostPackageSuffixes().find((name) => name.endsWith(`${process.arch}.zip`));
const scratch = await mkdtemp(join(tmpdir(), "scidigitizer-native-smoke-"));
const extracted = join(scratch, "unpacked");
const foreignCwd = join(scratch, "foreign cwd 测试");
await mkdir(foreignCwd);
const imagePath = join(scratch, "native-image.csv");
const pdfPath = join(scratch, "native-pdf.csv");
const callback = "/__native_smoke_" + randomBytes(16).toString("hex");
let child;
let timeout;
let settle;
let lastState;
let nativeErrors = "";
const requests = [];
const result = new Promise((resolve) => { settle = resolve; });

function probeScript() {
  return `<script>void(${testNativeWorkbench})(${JSON.stringify({ callback, imagePath, pdfPath })});</script>`;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

const appPortReservation = createServer();
let origin;
async function loadEmbeddedResource(path) {
  // The headless WebView can request many modules at startup. Retry only
  // transport errors on this test proxy, not missing resources or app errors.
  let failure;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(origin + path, { signal: AbortSignal.timeout(8000) });
      return {
        status: response.status,
        type: response.headers.get("content-type") ?? "application/octet-stream",
        bytes: Buffer.from(await response.arrayBuffer()),
      };
    } catch (error) {
      failure = error;
      if (attempt < 2) await wait(200 * (attempt + 1));
    }
  }
  throw new Error(`Native resource ${path} could not be read: ${failure.cause?.code ?? failure.message}`);
}
const harness = createServer(async (request, response) => {
  try {
    if ([callback, callback + "/state"].includes(request.url) && request.method === "POST") {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 4096) throw new Error("Invalid native smoke callback.");
      }
      if (request.url.endsWith("/state")) lastState = JSON.parse(body);
      else settle(JSON.parse(body));
      response.end("ok");
      return;
    }
    if (request.method !== "GET" || !request.url.startsWith("/")) {
      response.writeHead(400).end();
      return;
    }
    if (request.url === callback + "/fixture") {
      response.writeHead(200, {"content-type": "application/pdf"}).end(projectFixturePdf());
      return;
    }
    if (requests.length < 80) requests.push(new URL(request.url, "http://localhost").pathname);
    const { status, type, bytes } = await loadEmbeddedResource(request.url);
    const port=new URL(origin).port;
    response.writeHead(status, { "content-type": type, "content-security-policy": [
      "default-src 'self' blob: data:", "style-src 'self' 'unsafe-inline'",
      "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:",
      `connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}`,
      "worker-src 'self' blob:",
    ].join("; ") });
    response.end(request.url === "/" && type.includes("text/html")
      ? bytes.toString("utf8").replace("</head>", probeScript() + "</head>") : bytes);
  } catch (error) {
    settle({ error: error.message });
    response.writeHead(500).end("Native smoke proxy failed");
  }
});

try {
  await listen(appPortReservation);
  const appPort = appPortReservation.address().port;
  await new Promise((resolve) => appPortReservation.close(resolve));
  origin = `http://127.0.0.1:${appPort}`;
  await extractArchive(join(packages, `SciDigitizer-${metadata.version}-${suffix}`), extracted);
  await verifyPackageContents(extracted, suffix);
  const executable = process.platform === "darwin"
    ? join(extracted, "SciDigitizer.app", "Contents", "MacOS", "SciDigitizer")
    : join(extracted, process.platform === "win32" ? "SciDigitizer.exe" : "SciDigitizer");
  await listen(harness);
  child = spawn(executable, [
    `--port=${appPort}`, `--url=http://127.0.0.1:${harness.address().port}/`,
    "--window-hidden=false", "--window-use-saved-state=false",
  ], { cwd: foreignCwd, stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.on("data", (data) => { nativeErrors = (nativeErrors + data.toString()).slice(-3000); });
  child.once("error", (error) => settle({ error: error.message }));
  child.once("exit", (code, signal) => settle({ error: `Native app exited before readiness: ${signal ?? code}` }));
  timeout = setTimeout(() => settle({ error: "Native WebView did not complete the packaged image and PDF export checks." }), 60000);
  const report = await result;
  if (!report.ok) throw new Error(`${report.error ?? "Native smoke failed."}\nPDF status: ${report.status ?? "—"}\nImage state: ${JSON.stringify(report.image)}\nLast WebView state: ${JSON.stringify(lastState)}\nResource requests: ${requests.join(", ")}\n${nativeErrors}`);
  for (const [file,label,headers,count] of [[imagePath,"Native image,","k,W",2],[pdfPath,"Native PDF,","x,y",3]]) {
    const rows=(await readFile(file,"utf8")).replace(/^\uFEFF/,"").trimEnd().split(/\r?\n/);
    if (rows[0]!==label || rows[1]!==headers || rows.length!==count+2 ||
        rows.slice(2).some(row=>row.split(",").length!==2 || row.split(",").some(value=>!value || !Number.isFinite(Number(value))))) {
      throw new Error(`Invalid native CSV (${label}): ${JSON.stringify(rows)}`);
    }
  }
  console.log(`Native ${process.platform}/${process.arch}: image and PDF import, workspace switching, calibrated CSV and native file writing passed.`);
} finally {
  clearTimeout(timeout);
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000).unref())]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  harness.closeAllConnections();
  await new Promise((resolve) => harness.close(resolve));
  if (appPortReservation.listening) await new Promise((resolve) => appPortReservation.close(resolve));
  await rm(scratch, { recursive: true, force: true });
}
