import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const debuggingPort = process.env.CHROME_DEBUG_PORT ?? "9222";
const appOrigin = process.env.SCIDITIZER_ORIGIN ?? "http://127.0.0.1:8000";
const appUrl = process.env.SCIDITIZER_URL ?? `${appOrigin}/?workspace=image`;
const expectedComputeMode = appUrl.startsWith("file:") ? "synchronous" : "worker";
const target = await fetch(
  `http://127.0.0.1:${debuggingPort}/json/new?${encodeURIComponent(appUrl)}`,
  { method: "PUT" },
).then((response) => response.json());
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let messageId = 0;
const pending = new Map();
const consoleErrors = [];
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.method === "Runtime.exceptionThrown") {
    consoleErrors.push(message.params.exceptionDetails.text);
  }
  if (!message.id || !pending.has(message.id)) return;
  const { resolve, reject } = pending.get(message.id);
  pending.delete(message.id);
  if (message.error) reject(new Error(message.error.message));
  else resolve(message.result);
});

function command(method, params = {}) {
  const id = ++messageId;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function evaluate(expression) {
  const response = await command("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
  return response.result.value;
}

async function waitFor(expression, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(expression)) return;
    } catch (error) {
      // DevTools can briefly reject Runtime.evaluate while a deliberate page
      // navigation replaces the execution context. Retry until the new page
      // becomes available; application exceptions are collected separately.
      if (!/Uncaught|execution context|navigated|closed/i.test(error.message)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for: ${expression}`);
}

async function waitForComputeIdle(timeoutMs = 20_000) {
  await waitFor("document.documentElement.dataset.computeBusy === 'idle'", timeoutMs);
}

function downloadText(selector) {
  return evaluate(`(async () => {
    let blob;
    const create=URL.createObjectURL, revoke=URL.revokeObjectURL, click=HTMLAnchorElement.prototype.click;
    URL.createObjectURL=value=>{blob=value;return 'blob:smoke-download';};
    URL.revokeObjectURL=()=>{}; HTMLAnchorElement.prototype.click=()=>{};
    try {document.querySelector(${JSON.stringify(selector)}).click();return blob ? await blob.text() : null;}
    finally {URL.createObjectURL=create;URL.revokeObjectURL=revoke;HTMLAnchorElement.prototype.click=click;}
  })()`);
}

function untranslatedVisibleEnglish() {
  return evaluate(`document.body.innerText
    .split('\\n')
    .map((line) => line.trim())
    .filter((line) => line && /\\p{Script=Han}/u.test(line) && line !== '中文' && !line.includes('瞿崇兵'))`);
}

function clickAtNaturalPoint(buttonSelector, x, y) {
  return evaluate(`(() => {
    document.querySelector(${JSON.stringify(buttonSelector)}).click();
    const canvas = document.querySelector('#plot-canvas');
    const bounds = canvas.getBoundingClientRect();
    const event = new PointerEvent('pointerup', {
      bubbles: true,
      clientX: bounds.left + ${x} / canvas.width * bounds.width,
      clientY: bounds.top + ${y} / canvas.height * bounds.height,
    });
    canvas.dispatchEvent(event);
  })()`);
}

function clickNaturalPoint(x, y) {
  return evaluate(`(() => {
    const canvas = document.querySelector('#plot-canvas');
    const bounds = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true,
      button: 0,
      clientX: bounds.left + ${x} / canvas.width * bounds.width,
      clientY: bounds.top + ${y} / canvas.height * bounds.height,
    }));
  })()`);
}

async function clientPoint(x, y) {
  return evaluate(`(() => {
    const canvas = document.querySelector('#plot-canvas');
    const bounds = canvas.getBoundingClientRect();
    return {
      x: bounds.left + ${x} / canvas.width * bounds.width,
      y: bounds.top + ${y} / canvas.height * bounds.height,
    };
  })()`);
}

async function dragNaturalPoint(fromX, fromY, toX, toY) {
  const from = await clientPoint(fromX, fromY);
  const to = await clientPoint(toX, toY);
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...from });
  await command("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 });
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...to, button: "left", buttons: 1 });
  await command("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", buttons: 0, clickCount: 1 });
}

async function paintNaturalRoute(route) {
  const from = await clientPoint(...route[0]);
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...from });
  await command("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 });
  for (const point of route.slice(1)) {
    await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...await clientPoint(...point), button: "left", buttons: 1 });
  }
  await command("Input.dispatchMouseEvent", { type: "mouseReleased", ...await clientPoint(...route.at(-1)), button: "left", buttons: 0, clickCount: 1 });
}

async function paintGreenPeakCorridor() {
  // This workflow test paints over the already-verified green result. A
  // straight chord over just one side of the peak excludes the other side
  // (and its guide), so it is not a valid successful-retrace fixture.
  const route = await evaluate(`[...document.querySelectorAll('.data-point-row')].map(row => {
    const match = row.title.match(/pixel \\(([-+\\d.]+), ([-+\\d.]+)\\)/);
    return [Number(match[1]), Number(match[2])];
  })`);
  const from = await clientPoint(...route[0]);
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...from });
  await command("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 });
  for (const point of route.slice(1)) {
    await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...await clientPoint(...point), button: "left", buttons: 1 });
  }
  await command("Input.dispatchMouseEvent", { type: "mouseReleased", ...await clientPoint(...route.at(-1)), button: "left", buttons: 0, clickCount: 1 });
}

async function rightClickNaturalPoint(x, y) {
  const point = await clientPoint(x, y);
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await command("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "right", buttons: 2, clickCount: 1 });
  await command("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "right", buttons: 0, clickCount: 1 });
}

async function pressArrow(key, { shift = false } = {}) {
  const code = key;
  const keyCode = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }[key];
  await command("Input.dispatchKeyEvent", {
    type: "keyDown",
    key,
    code,
    modifiers: shift ? 8 : 0,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
  });
  await command("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code,
    modifiers: shift ? 8 : 0,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
  });
}

await command("Runtime.enable");
// A fresh Chrome profile can attach DevTools before the requested navigation
// leaves about:blank, where localStorage is unavailable. Wait for this exact
// app URL before touching storage rather than relying on browser startup speed.
await waitFor(`location.href === ${JSON.stringify(new URL(appUrl).href)}
  && document.readyState !== 'loading'
  && document.querySelector('#source-meta') !== null`);
// Keep the smoke run deterministic even when the shared test browser was used
// manually or by a screenshot helper before this run.
await evaluate("localStorage.removeItem('scidigitizer:language:v1')");
await command("Page.navigate", { url: appUrl });
await command("Emulation.setDeviceMetricsOverride", {
  width: 1440,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false,
});
await waitFor("document.querySelector('#source-meta').textContent.includes('578 × 450')");
// One click, then a partial strict Pen that does not include that click.
// A seed alone is not a successful curve and must not destroy the previous
// result or reduce the requested sampling density for the next retry.
await evaluate(`(() => {
  document.querySelector('#x-value-1').value='0'; document.querySelector('#x-value-2').value='8';
  document.querySelector('#y-value-1').value='7'; document.querySelector('#y-value-2').value='1';
  document.querySelector('#calibration-snap').checked=false;
  const scope=document.querySelector('#trace-corridor-mode'); scope.value='strict'; scope.dispatchEvent(new Event('change'));
})()`);
await clickAtNaturalPoint('#pick-x-1',75,324);
await clickAtNaturalPoint('#pick-x-2',546,324);
await clickAtNaturalPoint('#pick-y-1',75,31);
await clickAtNaturalPoint('#pick-y-2',75,324);
await clickAtNaturalPoint('#pick-seed',134,132);
await waitForComputeIdle();
const beforeBluePen = JSON.parse(await downloadText('#export-project')).activeCurve;
await evaluate(`(() => {
  document.querySelector('#trace-assist-tools').open=true;
  document.querySelector('#draw-trace-corridor').click();
})()`);
await paintNaturalRoute([[240,193],[276,211],[310,229],[340,247]]);
await waitForComputeIdle();
const afterPartialBluePen = JSON.parse(await downloadText('#export-project')).activeCurve;
console.log('Blue partial strict Pen retry:',JSON.stringify({
  stale:afterPartialBluePen.traceStale,points:afterPartialBluePen.path.length,
  requested:await evaluate("document.querySelector('#trace-point-count').value"),
  error:await evaluate("document.querySelector('#trace-error-message').textContent"),
}));
assert.equal(afterPartialBluePen.traceStale,true,'a lone outside seed was accepted as a curve');
assert.deepEqual(afterPartialBluePen.path,beforeBluePen.path,'failed Pen retrace replaced the previous result');
assert.equal(await evaluate("document.querySelector('#trace-point-count').value"),'100');
assert.match(await evaluate("document.querySelector('#trace-error-message').textContent"),/outside the Pen.*Local assistance/i);
assert.equal(await evaluate("document.querySelector('#use-local-pen').hidden"),false);
await evaluate("document.querySelector('#use-local-pen').click()");
await waitForComputeIdle();
const localRecovery = JSON.parse(await downloadText('#export-project')).activeCurve;
assert.equal(localRecovery.parameters.corridorMode,'local');
assert.equal(localRecovery.traceStale,false);
assert.equal(localRecovery.path.length,100);
assert.deepEqual(localRecovery.anchors,beforeBluePen.anchors,'scope recovery moved the target click');
assert.equal(await evaluate("document.querySelector('#use-local-pen').hidden"),true);
// Explicit strict choice still requires the complete route.
await evaluate("document.querySelector('#trace-corridor-mode').value='strict'; document.querySelector('#trace-corridor-mode').dispatchEvent(new Event('change'))");
await waitForComputeIdle();
// Finish painting the same route, without touching the original guide/count.
await paintNaturalRoute([[78,110],[100,115],[134,132],[180,160],[240,193],[276,211],
  [310,229],[340,247],[370,259],[430,282],[500,301],[548,313]]);
await waitForComputeIdle();
const recoveredBluePen = JSON.parse(await downloadText('#export-project')).activeCurve;
assert.equal(recoveredBluePen.traceStale,false);
assert.equal(recoveredBluePen.path.length,100,'retry inherited an accidental 1–2 point density');
assert.ok(recoveredBluePen.rawPath.at(-1).x>=540);
console.log('Blue full Pen recovered:',JSON.stringify({points:recoveredBluePen.path.length,
  end:recoveredBluePen.rawPath.at(-1).x,stale:recoveredBluePen.traceStale}));
// Reported partial-repair workflow: the left target click is deliberately NOT
// painted. The default must repair only the hidden right tail, not reject A1
// or follow the exposed dashed branch. Real Canvas brushes have round caps.
const lateBluePenResults = [];
for (const penWidth of [12,24,40]) {
  await command('Page.navigate',{url:appUrl});
  await waitFor("document.querySelector('#source-meta')?.textContent.includes('578 × 450')");
  assert.equal(await evaluate("document.querySelector('#trace-corridor-mode').value"),'local');
  await evaluate(`(() => {
    document.querySelector('#x-value-1').value='0'; document.querySelector('#x-value-2').value='8';
    document.querySelector('#y-value-1').value='7'; document.querySelector('#y-value-2').value='1';
    document.querySelector('#calibration-snap').checked=false;
  })()`);
  await clickAtNaturalPoint('#pick-x-1',75,324);
  await clickAtNaturalPoint('#pick-x-2',546,324);
  await clickAtNaturalPoint('#pick-y-1',75,31);
  await clickAtNaturalPoint('#pick-y-2',75,324);
  await clickAtNaturalPoint('#pick-seed',134,132);
  await waitForComputeIdle();
  const before = JSON.parse(await downloadText('#export-project')).activeCurve;
  await evaluate(`(() => {
    document.querySelector('#trace-assist-tools').open=true;
    const brush=document.querySelector('#trace-corridor-width'); brush.value=${penWidth}; brush.dispatchEvent(new Event('input'));
    document.querySelector('#draw-trace-corridor').click();
  })()`);
  await paintNaturalRoute([[380,268],[420,282],[470,299],[510,310],[548,313]]);
  await waitForComputeIdle();
  const curve = JSON.parse(await downloadText('#export-project')).activeCurve;
  const diagnostic = {penWidth,scope:curve.parameters.corridorMode,stale:curve.traceStale,
    points:curve.path.length,end:curve.rawPath.at(-1)?.x,
    error:await evaluate("document.querySelector('#trace-error-message').textContent")};
  console.log('Late blue Pen repair:',JSON.stringify(diagnostic));
  assert.equal(curve.traceStale,false,JSON.stringify(diagnostic));
  assert.equal(curve.parameters.corridorMode,'local');
  assert.equal(curve.path.length,100);
  assert.deepEqual(curve.anchors,before.anchors);
  assert.ok(curve.rawPath.at(-1).x>=540,JSON.stringify(diagnostic));
  for (const [x,y] of [[100,115],[180,160],[276,211],[340,243],[430,285.5],[530,311.5]]) {
    const nearest=curve.rawPath.reduce((a,b)=>Math.abs(a.x-x)<Math.abs(b.x-x)?a:b);
    assert.ok(Math.abs(nearest.y-y)<=3,`late blue ${penWidth}px at ${x}: ${nearest.y}`);
    if(x>400) assert.ok(nearest.penInferred && !nearest.observed,'hidden paint must not be labelled observed');
  }
  assert.equal(await evaluate("document.querySelector('#export-csv').disabled"),false);
  lateBluePenResults.push(diagnostic);
}
// Too narrow and offset to reach the ink: do not present the surviving left
// prefix as a successful repair or erase its previous points. Repainting with
// overlap must recover using the same click and output budget.
await command('Page.navigate',{url:appUrl});
await waitFor("document.querySelector('#source-meta')?.textContent.includes('578 × 450')");
await clickAtNaturalPoint('#pick-seed',134,132);
await waitForComputeIdle();
const beforeMissedPen = JSON.parse(await downloadText('#export-project')).activeCurve;
await evaluate(`(() => {
  document.querySelector('#trace-assist-tools').open=true;
  const brush=document.querySelector('#trace-corridor-width'); brush.value=12; brush.dispatchEvent(new Event('input'));
  document.querySelector('#draw-trace-corridor').click();
})()`);
await paintNaturalRoute([[380,276],[420,290],[470,307],[510,318],[548,321]]);
await waitForComputeIdle();
const missedPen = JSON.parse(await downloadText('#export-project')).activeCurve;
assert.equal(missedPen.traceStale,true,'a missed painted section was silently ignored');
assert.deepEqual(missedPen.path,beforeMissedPen.path);
assert.deepEqual(missedPen.anchors,beforeMissedPen.anchors);
assert.equal(await evaluate("document.querySelector('#trace-point-count').value"),'100');
assert.match(await evaluate("document.querySelector('#trace-error-message').textContent"),/could not reach the painted section/i);
await evaluate("document.querySelector('#clear-trace-corridor').click()");
await waitForComputeIdle();
await evaluate("if(!document.querySelector('#draw-trace-corridor').classList.contains('active')) document.querySelector('#draw-trace-corridor').click()");
await paintNaturalRoute([[360,253],[380,268],[420,282],[470,299],[510,310],[548,313]]);
await waitForComputeIdle();
const correctedMissedPen = JSON.parse(await downloadText('#export-project')).activeCurve;
assert.equal(correctedMissedPen.traceStale,false);
assert.equal(correctedMissedPen.path.length,100);
assert.deepEqual(correctedMissedPen.anchors,beforeMissedPen.anchors);
assert.ok(correctedMissedPen.rawPath.at(-1).x>=540);
console.log('Missed local Pen: rejected, previous data retained, overlapping repaint recovered');
const bluePenResults = [];
const bluePenFixtures = [
  { name:'solid', seed:[134,132],
    route:[[78,110],[100,115],[134,132],[180,160],[240,193],[276,211],
      [310,229],[340,247],[370,259],[430,282],[500,301],[548,313]],
    checks:[[100,115],[180,160],[276,211],[340,243],[430,282],[530,309]],
  },
  { name:'dashed', seed:[140,153.5],
    route:[[78,140],[95,147],[130,151],[160,166],[200,185],[240,209],
      [260,225],[280,238],[320,265],[354,284],[430,321],[500,343],[548,354]],
    checks:[[100,143],[170,169],[240,209],[280,238],[340,277],[430,321],[530,352]],
  },
];
// No manual line-type override or endpoint guides. Exercise painting before
// and after the first target pick, both scopes and actual Canvas brush widths.
for (const fixture of bluePenFixtures) for (const scope of ['strict','local']) for (const penWidth of [12,24]) {
  await command('Page.navigate',{url:appUrl});
  await waitFor("document.querySelector('#source-meta')?.textContent.includes('578 × 450')");
  await evaluate(`(() => {
    document.querySelector('#x-value-1').value='0'; document.querySelector('#x-value-2').value='8';
    document.querySelector('#y-value-1').value='7'; document.querySelector('#y-value-2').value='1';
    document.querySelector('#calibration-snap').checked=false;
  })()`);
  await clickAtNaturalPoint('#pick-x-1',75,324);
  await clickAtNaturalPoint('#pick-x-2',546,324);
  await clickAtNaturalPoint('#pick-y-1',75,31);
  await clickAtNaturalPoint('#pick-y-2',75,324);
  const paintFirst=penWidth===12;
  if (!paintFirst) { await clickAtNaturalPoint('#pick-seed',...fixture.seed); await waitForComputeIdle(); }
  await evaluate(`(() => {
    const section=document.querySelector('[data-panel-step="trace"]');
    if(section.classList.contains('is-collapsed')) section.querySelector('.section-heading').click();
    document.querySelector('#trace-assist-tools').open=true;
    const scope=document.querySelector('#trace-corridor-mode'); scope.value=${JSON.stringify(scope)}; scope.dispatchEvent(new Event('change'));
    const brush=document.querySelector('#trace-corridor-width'); brush.value=${penWidth}; brush.dispatchEvent(new Event('input'));
    document.querySelector('#draw-trace-corridor').click();
  })()`);
  await paintNaturalRoute(fixture.route);
  if (paintFirst) await clickAtNaturalPoint('#pick-seed',...fixture.seed);
  await waitForComputeIdle();
  const curve=JSON.parse(await downloadText('#export-project')).activeCurve;
  const span=curve.rawPath.length ? Math.max(...curve.rawPath.map(p=>p.x))-Math.min(...curve.rawPath.map(p=>p.x)) : 0;
  const diagnostic={name:fixture.name,scope,penWidth,paintFirst,points:curve.path.length,span,
    stale:curve.traceStale,error:await evaluate("document.querySelector('#trace-error-message').textContent")};
  console.log('Blue Pen mouse workflow:',JSON.stringify(diagnostic));
  assert.equal(curve.traceStale,false,JSON.stringify(diagnostic));
  assert.equal(curve.anchors.length,1);
  assert.equal(curve.path.length,100);
  assert.ok(span>=450,JSON.stringify(diagnostic));
  for (const [x,y] of fixture.checks) {
    const nearest=curve.rawPath.reduce((a,b)=>Math.abs(a.x-x)<Math.abs(b.x-x)?a:b);
    assert.ok(Math.abs(nearest.y-y)<=3,`blue ${fixture.name}/${scope}/${penWidth}px branch error at ${x}: ${nearest.y}`);
  }
  assert.equal(await evaluate("document.querySelector('#export-csv').disabled"),false);
  bluePenResults.push(diagnostic);
}
// Reported workflow: select the red solid curve, THEN paint the complete
// corridor without adding endpoint guides. Use real Canvas mouse strokes.
const fullRedPenResults = [];
for (const scope of ['strict', 'local']) for (const penWidth of [12, 24, 40]) {
  await command("Page.navigate", { url: appUrl });
  await waitFor("document.querySelector('#source-meta')?.textContent.includes('578 × 450')");
  await evaluate(`(() => {
    document.querySelector('#x-value-1').value='0'; document.querySelector('#x-value-2').value='8';
    document.querySelector('#y-value-1').value='7'; document.querySelector('#y-value-2').value='1';
    document.querySelector('#calibration-snap').checked=false;
  })()`);
  await clickAtNaturalPoint('#pick-x-1',75,324);
  await clickAtNaturalPoint('#pick-x-2',546,324);
  await clickAtNaturalPoint('#pick-y-1',75,31);
  await clickAtNaturalPoint('#pick-y-2',75,324);
  await clickAtNaturalPoint('#pick-seed',170,204);
  await waitForComputeIdle();
  await evaluate(`(() => {
    const section=document.querySelector('[data-panel-step="trace"]');
    if(section.classList.contains('is-collapsed')) section.querySelector('.section-heading').click();
    document.querySelector('#trace-assist-tools').open=true;
    const scope=document.querySelector('#trace-corridor-mode'); scope.value=${JSON.stringify(scope)}; scope.dispatchEvent(new Event('change'));
    const brush=document.querySelector('#trace-corridor-width'); brush.value=${penWidth}; brush.dispatchEvent(new Event('input'));
    document.querySelector('#draw-trace-corridor').click();
  })()`);
  await paintNaturalRoute([[78,203],[100,203],[150,205],[170,204],[209,199],[250,197],
    [280,208],[310,222],[340,239],[370,253],[430,275],[500,300],[548,313]]);
  await waitForComputeIdle();
  const project = JSON.parse(await downloadText('#export-project'));
  const curve=project.activeCurve;
  const span=curve.rawPath.length ? Math.max(...curve.rawPath.map(p=>p.x))-Math.min(...curve.rawPath.map(p=>p.x)) : 0;
  const diagnostic={scope,penWidth,span,points:curve.path.length,stale:curve.traceStale,
    error:await evaluate("document.querySelector('#trace-error-message').textContent")};
  console.log('Full red Pen mouse workflow:',JSON.stringify(diagnostic));
  assert.equal(curve.traceStale,false,JSON.stringify(diagnostic));
  assert.equal(curve.anchors.length,1);
  assert.equal(curve.path.length,100);
  assert.ok(span>=450,`one-guide full Pen stopped at the occlusion: ${JSON.stringify(diagnostic)}`);
  for (const [x,y] of [[100,203],[170,204],[250,197],[310,222],[340,239],[430,275],[540,312]]) {
    const nearest=curve.rawPath.reduce((a,b)=>Math.abs(a.x-x)<Math.abs(b.x-x)?a:b);
    assert.ok(Math.abs(nearest.y-y)<=3,`red Pen ${scope}/${penWidth}px switched branches at x=${x}: ${nearest.y}`);
  }
  assert.ok(curve.path.some(p=>p.penInferred && !p.observed && p.x>400),
    'the hidden red tail must be an estimate, not a measured pixel');
  assert.equal(await evaluate("document.querySelector('#export-csv').disabled"),false);
  fullRedPenResults.push(diagnostic);
}
await command("Page.navigate", { url: appUrl });
await waitFor("document.querySelector('#source-meta').textContent.includes('578 × 450')");
const canvasLayers = await evaluate(`(() => {
  const imageCanvas = document.querySelector('#plot-image-canvas');
  const overlayCanvas = document.querySelector('#plot-canvas');
  const surface = document.querySelector('#plot-surface');
  return {
    sameDimensions: imageCanvas.width === overlayCanvas.width
      && imageCanvas.height === overlayCanvas.height,
    overlayPosition: getComputedStyle(overlayCanvas).position,
    imagePointerEvents: getComputedStyle(imageCanvas).pointerEvents,
    surfaceContainsBoth: surface.contains(imageCanvas) && surface.contains(overlayCanvas),
  };
})()`);
assert.equal(canvasLayers.sameDimensions, true);
assert.equal(canvasLayers.overlayPosition, "absolute");
assert.equal(canvasLayers.imagePointerEvents, "none");
assert.equal(canvasLayers.surfaceContainsBoth, true);
const interactiveRenderAudit = await evaluate(`new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const imageCanvas = document.querySelector('#plot-image-canvas');
    const overlayCanvas = document.querySelector('#plot-canvas');
    const imageContext = imageCanvas.getContext('2d');
    const overlayContext = overlayCanvas.getContext('2d');
    const originalImageDraw = imageContext.drawImage;
    const originalOverlayDraw = overlayContext.drawImage;
    const originalOverlayClear = overlayContext.clearRect;
    let imageDraws = 0;
    let overlayImageDraws = 0;
    let overlayClears = 0;
    imageContext.drawImage = function (...args) {
      imageDraws += 1;
      return originalImageDraw.apply(this, args);
    };
    overlayContext.drawImage = function (...args) {
      overlayImageDraws += 1;
      return originalOverlayDraw.apply(this, args);
    };
    overlayContext.clearRect = function (...args) {
      overlayClears += 1;
      return originalOverlayClear.apply(this, args);
    };
    const bounds = overlayCanvas.getBoundingClientRect();
    for (let index = 0; index < 40; index += 1) {
      overlayCanvas.dispatchEvent(new PointerEvent('pointermove', {
        bubbles: true,
        clientX: bounds.left + 30 + index,
        clientY: bounds.top + 80,
      }));
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      imageContext.drawImage = originalImageDraw;
      overlayContext.drawImage = originalOverlayDraw;
      overlayContext.clearRect = originalOverlayClear;
      resolve({ imageDraws, overlayImageDraws, overlayClears });
    }));
  }));
})`);
assert.equal(interactiveRenderAudit.imageDraws, 0, "pointer movement must not redraw the source image");
assert.equal(interactiveRenderAudit.overlayImageDraws, 0, "the overlay must remain transparent over the stable image layer");
assert.equal(interactiveRenderAudit.overlayClears, 1, "pointer movement should be coalesced into one animation-frame draw");
assert.equal(await evaluate("document.querySelectorAll('[data-language]').length"), 2);
const localPdf = await evaluate("location.protocol !== 'file:' && !!document.querySelector('[data-local-pdf]')");
if (!localPdf) {
  assert.equal(await evaluate("document.getElementById('experimental-pdf-view')"), null);
}
const importHeading = localPdf ? ["Import files","导入文件"] : ["Choose image","选择图像"];
await waitFor(`document.documentElement.lang === 'en' && document.querySelector('.panel-section h2').textContent === ${JSON.stringify(importHeading[0])}`);
assert.equal(await evaluate("document.querySelector('[data-language=\"en\"]').getAttribute('aria-pressed')"), "true");
assert.equal(await evaluate("document.querySelector('.privacy-pill').textContent.trim()"), "Local processing · images never leave your device");
assert.equal(await evaluate("document.querySelector('.creator-credit').textContent.trim()"), "Created by Chongbing Qu（瞿崇兵）");
assert.equal(await evaluate("document.querySelector('#pick-seed').textContent"), "Pick target curve");
assert.equal(await evaluate("document.querySelector('#restart-session').textContent"), "Start fresh");
assert.equal(
  await evaluate("document.querySelector('.image-import-hint').textContent"),
  localPdf ? "Drop a PDF or image here, or paste a screenshot." : "You can also drop a PNG, JPEG, or WebP anywhere, or paste a screenshot",
);
assert.equal(await evaluate("document.querySelector('#trace-refinement-tools').hidden"), true);
assert.equal(await evaluate("document.querySelector('#trace-output-options').hidden"), true);
assert.equal(await evaluate("document.querySelector('#save-series').hidden"), true);
assert.equal(await evaluate("localStorage.getItem('scidigitizer:language:v1')"), null);
assert.deepEqual(await evaluate(`[...document.querySelectorAll('.panel-collapsible.is-expanded')]
  .map((section) => section.dataset.panelStep)`), ["image"]);
assert.equal(await evaluate("document.querySelector('[data-panel-step=\"plot\"] .section-compact-status').textContent.length > 0"), true);
await evaluate("document.querySelector('[data-panel-step=\"plot\"] > .section-heading').click()");
assert.deepEqual(await evaluate(`[...document.querySelectorAll('.panel-collapsible.is-expanded')]
  .map((section) => section.dataset.panelStep)`), ["plot"]);
assert.equal(await evaluate("document.querySelector('[data-panel-step=\"image\"] > .section-heading').getAttribute('aria-expanded')"), "false");
await evaluate("document.querySelector('[data-panel-step=\"plot\"] > .section-heading').click()");
assert.equal(await evaluate("document.querySelectorAll('.panel-collapsible.is-expanded').length"), 0);
await evaluate(`(() => {
  const heading = document.querySelector('[data-panel-step="calibration"] > .section-heading');
  heading.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
})()`);
assert.deepEqual(await evaluate(`[...document.querySelectorAll('.panel-collapsible.is-expanded')]
  .map((section) => section.dataset.panelStep)`), ["calibration"]);
await evaluate("document.querySelector('[data-panel-step=\"image\"] > .section-heading').click()");
const untranslatedEnglish = await untranslatedVisibleEnglish();
assert.deepEqual(untranslatedEnglish, [], `untranslated visible English UI: ${untranslatedEnglish.join(' | ')}`);
if (process.env.ENGLISH_SCREENSHOT_PATH) {
  const screenshot = await command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync(process.env.ENGLISH_SCREENSHOT_PATH, Buffer.from(screenshot.data, "base64"));
}
await evaluate("document.querySelector('[data-language=\"zh\"]').click()");
await waitFor(`document.documentElement.lang === 'zh-CN' && document.querySelector('.panel-section h2').textContent === ${JSON.stringify(importHeading[1])}`);
assert.equal(await evaluate("localStorage.getItem('scidigitizer:language:v1')"), "zh");
await command("Page.navigate", { url: appUrl });
await waitFor("document.documentElement.lang === 'zh-CN' && document.querySelector('#source-meta')?.textContent.includes('578 × 450')");
await waitFor(`document.querySelector('.panel-section h2').textContent === ${JSON.stringify(importHeading[1])}`);
assert.equal(await evaluate("document.querySelector('.creator-credit').textContent.trim()"), "作者 Chongbing Qu（瞿崇兵）");
assert.equal(await evaluate("document.querySelector('#trace-point-count').value"), "100");
assert.equal(await evaluate("document.querySelector('#export-density').value"), "curve");
assert.equal(await evaluate("document.querySelector('#sampling-mode').value"), "geometry");
assert.equal(await evaluate("document.querySelector('#target-style').value"), "auto");
assert.equal(await evaluate("document.querySelector('#trace-orientation').value"), "auto");
assert.equal(await evaluate("document.querySelector('#path-refinement').value"), "full");
assert.equal(await evaluate("document.querySelector('#trace-assist-tools').open"), false);
assert.equal(await evaluate("document.querySelector('#color-threshold').closest('details').open"), false);
assert.equal(await evaluate("document.querySelector('#rotation-range').step"), "0.01");
assert.equal(await evaluate("document.querySelector('#rotation-fine').step"), "0.01");
await evaluate("(() => { document.querySelector('#rotation-details').open = true; const input = document.querySelector('#rotation-fine'); input.focus(); input.select(); })()");
for (const key of [
  { key: "1", code: "Digit1", keyCode: 49 },
  { key: ".", code: "Period", keyCode: 190 },
  { key: "2", code: "Digit2", keyCode: 50 },
  { key: "5", code: "Digit5", keyCode: 53 },
]) {
  await command("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: key.key,
    code: key.code,
    text: key.key,
    unmodifiedText: key.key,
    windowsVirtualKeyCode: key.keyCode,
    nativeVirtualKeyCode: key.keyCode,
  });
  await command("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    nativeVirtualKeyCode: key.keyCode,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
}
await waitFor("document.querySelector('#rotation-angle-output').value === '1.25°' && document.querySelector('#rotation-range').value === '1.25'");
assert.equal(await evaluate("document.querySelector('#rotation-fine').value"), "1.25");
assert.equal(await evaluate("document.querySelector('#rotation-apply').disabled"), false);
await evaluate("document.querySelector('#rotation-fine').select()");
await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
assert.equal(await evaluate("document.querySelector('#rotation-fine').value"), "");
await evaluate("document.querySelector('#rotation-fine').blur()");
assert.equal(await evaluate("document.querySelector('#rotation-fine').value"), "1.25");
assert.equal(await evaluate("document.querySelector('#rotation-angle-output').value"), "1.25°");
const angleInputLayout = await evaluate("(() => { const range = document.querySelector('#rotation-range').getBoundingClientRect(); const field = document.querySelector('.rotation-number-field').getBoundingClientRect(); const input = document.querySelector('#rotation-fine').getBoundingClientRect(); return { besideRange: field.left > range.right, inputVisible: input.width >= 50 && input.height >= 24 }; })()");
assert.equal(angleInputLayout.besideRange, true);
assert.equal(angleInputLayout.inputVisible, true);
await evaluate("document.querySelector('#rotation-cancel').click()");
await waitFor("!document.querySelector('#rotation-details').classList.contains('preview-active')");
assert.equal(await evaluate("document.querySelector('#rotation-angle-output').value"), "0°");
await evaluate("document.querySelector('#rotation-align-horizontal').click()");
await waitFor("document.querySelector('#rotation-details').classList.contains('preview-active') && document.querySelector('#rotation-align-horizontal').getAttribute('aria-pressed') === 'true'");
assert.equal(await evaluate("document.querySelector('#rotation-apply').disabled"), true);
const alignmentCursor = await clientPoint(110, 90);
await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...alignmentCursor });
const alignmentReticle = await evaluate("(() => { const canvas = document.querySelector('#magnifier-canvas'); const context = canvas.getContext('2d'); const center = canvas.width / 2; return { center: [...context.getImageData(center, center, 1, 1).data], cross: [...context.getImageData(center, center - 28, 1, 1).data] }; })()");
assert.ok(
  alignmentReticle.center[0] > 220
    && alignmentReticle.center[1] < 110
    && alignmentReticle.center[2] < 140,
  "alignment center marker is not high contrast",
);
assert.ok(
  alignmentReticle.cross[0] > alignmentReticle.cross[1] * 1.8
    && alignmentReticle.cross[0] > alignmentReticle.cross[2] * 1.3,
  "alignment crosshair is not visible",
);
assert.match(await evaluate("document.querySelector('#magnifier-coordinate').textContent"), /校直预览中/);
await clickNaturalPoint(110, 90);
assert.match(await evaluate("document.querySelector('#rotation-status').textContent"), /R1 已选/);
assert.match(await evaluate("document.querySelector('#magnifier-hint').textContent"), /R1 已选/);
await clickNaturalPoint(120, 95);
assert.match(await evaluate("document.querySelector('#rotation-status').textContent"), /R1 已选/);
assert.equal(await evaluate("document.querySelector('#rotation-apply').disabled"), true);
await clickNaturalPoint(310, 100);
await waitFor("document.querySelector('#rotation-align-horizontal').getAttribute('aria-pressed') === 'false' && !document.querySelector('#rotation-apply').disabled");
assert.notEqual(await evaluate("document.querySelector('#rotation-angle-output').value"), "0°");
await evaluate("document.querySelector('#rotation-cancel').click()");
await waitFor("!document.querySelector('#rotation-details').classList.contains('preview-active')");
assert.equal(await evaluate("document.querySelector('#plot-canvas').classList.contains('mode-active')"), false);
assert.equal(await evaluate("document.querySelector('#rotation-align-horizontal').getAttribute('aria-pressed')"), "false");
await evaluate("document.querySelector('#rotation-right').click()");
await waitFor("document.querySelector('#rotation-details').classList.contains('preview-active') && !document.querySelector('#rotation-apply').disabled && document.querySelector('#plot-canvas').width === 450");
assert.match(await evaluate("document.querySelector('#rotation-status').textContent"), /预览/);
assert.equal(await evaluate("document.querySelector('#plot-canvas').width"), 450);
await evaluate("document.querySelector('#rotation-cancel').click()");
await waitFor("!document.querySelector('#rotation-details').classList.contains('preview-active')");
assert.equal(await evaluate("document.querySelector('#plot-canvas').width"), 578);
assert.equal(await evaluate("document.querySelector('#rotation-angle-output').value"), '0°');
assert.equal(await evaluate("document.querySelector('#peak-sampling-options').hidden"), true);
await evaluate(`(() => {
  const select = document.querySelector('#target-style');
  select.value = 'markers';
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
assert.equal(await evaluate("document.querySelector('#trace-point-count').disabled"), false);
assert.equal(await evaluate("document.querySelector('#path-refinement').disabled"), true);
assert.match(await evaluate("document.querySelector('#trace-point-count-hint').textContent"), /数量由图像决定/);
await evaluate(`(() => {
  const select = document.querySelector('#target-style');
  select.value = 'dashed';
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
assert.equal(await evaluate("document.querySelector('#trace-point-count').disabled"), false);
assert.equal(await evaluate("document.querySelector('#path-refinement').disabled"), false);
assert.equal(await evaluate("document.querySelector('#exclude-trace').textContent"), "框选遮挡 / 图例");
assert.match(await evaluate("document.querySelector('#target-style-hint').textContent"), /划线长度和间隔/);
await evaluate(`(() => {
  const select = document.querySelector('#target-style');
  select.value = 'noisy';
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
assert.equal(await evaluate("document.querySelector('#sampling-mode').value"), "noise");
assert.equal(await evaluate("document.querySelector('#noise-sampling-options').hidden"), false);
await evaluate(`(() => {
  const select = document.querySelector('#target-style');
  select.value = 'auto';
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
await evaluate(`(() => {
  const select = document.querySelector('#sampling-mode');
  select.value = 'peak';
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
assert.equal(await evaluate("document.querySelector('#peak-sampling-options').hidden"), false);
await evaluate(`(() => {
  const select = document.querySelector('#sampling-mode');
  select.value = 'uniform';
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
if (!await evaluate("document.querySelector('#plot-status').textContent.includes('73–548')")) {
  await evaluate("document.querySelector('#auto-plot').click()");
}
await waitFor("document.querySelector('#plot-status').textContent.includes('73–548')");
await waitFor("!document.querySelector('#suggest-exclusions').dataset.scanning");
assert.equal(await evaluate("document.querySelector('#exclusion-suggestion-review').hidden"), true,
  "opening an image must not display unsolicited legend/text suggestion boxes");
await waitFor("!document.querySelector('#color-suggestions').hidden");
assert.equal(await evaluate("document.documentElement.dataset.computeMode"), expectedComputeMode);
const discoveredColorState = await evaluate(`({
  count: document.querySelectorAll('.color-suggestion-chip').length,
  colors: [...document.querySelectorAll('.color-suggestion-chip span')]
    .map((swatch) => getComputedStyle(swatch).backgroundColor),
  labels: [...document.querySelectorAll('.color-suggestion-chip')]
    .map((button) => button.getAttribute('aria-label')),
})`);
assert.ok(discoveredColorState.count >= 3, JSON.stringify(discoveredColorState));
assert.ok(discoveredColorState.colors.every((color) => {
  const channels = color.match(/\d+/g).slice(0, 3).map(Number);
  return Math.max(...channels) - Math.min(...channels) >= 30;
}), JSON.stringify(discoveredColorState));
assert.ok(discoveredColorState.labels.every((label) => /彩色曲线/.test(label)));
await evaluate("document.querySelector('.color-suggestion-chip').click()");
await waitFor("document.querySelectorAll('.data-point-row').length > 20");
assert.equal(await evaluate("document.querySelector('#color-suggestions').hidden"), true);
assert.match(await evaluate("document.querySelector('#seed-status').textContent"), /RGB\(/);
await evaluate("document.querySelector('#clear-curve').click()");
await waitFor("document.querySelector('#seed-status').textContent === '尚未选择曲线' && !document.querySelector('#color-suggestions').hidden");
await evaluate("document.querySelector('#suggest-exclusions').click()");
await waitFor("!document.querySelector('#suggest-exclusions').dataset.scanning");
assert.equal(await evaluate("document.querySelector('#exclusion-suggestion-review').hidden"), false);
assert.match(await evaluate("document.querySelector('#exclusion-suggestion-status').textContent"), /可信度/);
assert.match(await evaluate("document.querySelector('#plot-status').textContent"), /待复核干扰建议/);
if (process.env.INTERFERENCE_SCREENSHOT_PATH) {
  await evaluate("document.querySelector('[data-panel-step=\"plot\"] > .section-heading').click()");
  await waitFor("document.querySelector('[data-panel-step=\"plot\"]').classList.contains('is-expanded')");
  const screenshot = await command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync(process.env.INTERFERENCE_SCREENSHOT_PATH, Buffer.from(screenshot.data, "base64"));
}
await evaluate("document.querySelector('#accept-exclusion-suggestion').click()");
assert.match(await evaluate("document.querySelector('#plot-status').textContent"), /屏蔽区 1/);
assert.equal(await evaluate("document.querySelector('#undo-exclusion').disabled"), false);
await evaluate("document.querySelector('#undo-exclusion').click()");
assert.match(await evaluate("document.querySelector('#plot-status').textContent"), /屏蔽区 0/);
assert.deepEqual(await evaluate(`[
  document.querySelector('#x-value-1').value,
  document.querySelector('#x-value-2').value,
  document.querySelector('#x-value-3').value,
  document.querySelector('#y-value-1').value,
  document.querySelector('#y-value-2').value,
  document.querySelector('#y-value-3').value,
]`), ["", "", "", "", "", ""]);
assert.equal(await evaluate("document.querySelector('#pick-x-1').textContent"), "点击刻度 1");
assert.equal(await evaluate("document.querySelector('#pick-x-2').textContent"), "点击刻度 2");
assert.equal(await evaluate("document.querySelector('#pick-y-1').textContent"), "点击刻度 1");
assert.equal(await evaluate("document.querySelector('#pick-y-2').textContent"), "点击刻度 2");
assert.equal(await evaluate("document.querySelector('#export-csv').disabled"), true);
assert.equal(await evaluate("document.querySelector('#calibration-snap').checked"), true);
assert.equal(await evaluate("document.querySelector('#x-reference-row-3').hidden"), true);
await evaluate("document.querySelector('#add-x-reference').click()");
assert.equal(await evaluate("document.querySelector('#x-reference-row-3').hidden"), false);
assert.match(await evaluate("document.querySelector('#x-reference-count').textContent"), /3 个参考点/);
await evaluate("document.querySelector('#remove-x-reference').click()");
assert.equal(await evaluate("document.querySelector('#x-reference-row-3').hidden"), true);
if (process.env.CALIBRATION_SCREENSHOT_PATH) {
  await evaluate("document.querySelector('[data-panel-step=\"calibration\"] > .section-heading').click()");
  await waitFor("document.querySelector('[data-panel-step=\"calibration\"]').classList.contains('is-expanded')");
  const screenshot = await command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync(process.env.CALIBRATION_SCREENSHOT_PATH, Buffer.from(screenshot.data, "base64"));
}

await evaluate(`(() => {
  document.querySelector('#x-label').value = 'k [1/angstrom]';
  document.querySelector('#y-label').value = 'W(k)';
  document.querySelector('#series-label').value = 'Ti = 0.4 eV';
  document.querySelector('#x-value-1').value = '0';
  document.querySelector('#x-value-2').value = '8';
  document.querySelector('#y-value-1').value = '7';
  document.querySelector('#y-value-2').value = '1';
})()`);

await clickAtNaturalPoint("#pick-x-1", 75, 324);
await clickAtNaturalPoint("#pick-x-2", 546, 324);
await clickAtNaturalPoint("#pick-y-1", 75, 31);
await clickAtNaturalPoint("#pick-y-2", 75, 324);
assert.match(await evaluate("document.querySelector('#pick-x-1').textContent"), /px/);
assert.match(await evaluate("document.querySelector('#pick-x-2').textContent"), /px/);
assert.match(await evaluate("document.querySelector('#pick-y-1').textContent"), /px/);
assert.match(await evaluate("document.querySelector('#pick-y-2').textContent"), /px/);
assert.match(await evaluate("document.querySelector('#calibration-status').textContent"), /标定完成/);
assert.equal(await evaluate("document.querySelector('#calibration-quality').classList.contains('good')"), true);
assert.match(await evaluate("document.querySelector('#x-calibration-quality').textContent"), /1 px/);
assert.equal(await evaluate("document.querySelector('#calibration-refine').hidden"), false);
assert.equal(await evaluate("document.querySelector('#calibration-refine-title').textContent"), "微调 y₂");
const calibratedY2 = await evaluate("Number(document.querySelector('#calibration-pixel-position').value)");
assert.ok(Number.isFinite(calibratedY2));
await evaluate("document.querySelector('[data-calibration-nudge=\"0.1\"]').click()");
assert.ok(Math.abs(await evaluate("Number(document.querySelector('#calibration-pixel-position').value)") - (calibratedY2 + 0.1)) < 1e-8);
await evaluate("document.querySelector('[data-calibration-nudge=\"-0.1\"]').click()");
assert.ok(Math.abs(await evaluate("Number(document.querySelector('#calibration-pixel-position').value)") - calibratedY2) < 1e-8);
await pressArrow("ArrowUp");
assert.ok(Math.abs(await evaluate("Number(document.querySelector('#calibration-pixel-position').value)") - (calibratedY2 - 1)) < 1e-8);
await pressArrow("ArrowDown");
await pressArrow("ArrowUp", { shift: true });
assert.ok(Math.abs(await evaluate("Number(document.querySelector('#calibration-pixel-position').value)") - (calibratedY2 - 0.1)) < 1e-8);
await pressArrow("ArrowDown", { shift: true });
assert.ok(Math.abs(await evaluate("Number(document.querySelector('#calibration-pixel-position').value)") - calibratedY2) < 1e-8);
// Exercise the same ordinary one-click flow from the steep left branch. At
// browser scale this visually valid click can land a few natural pixels off
// the stroke center; it must still recover the complete green curve. Also
// emulate a stale advanced direction restored from an earlier attempt: a new
// target pick must start in automatic mode.
await evaluate("document.querySelector('#trace-orientation').value = 'vertical'");
await clickAtNaturalPoint("#pick-seed", 254, 147);
await waitForComputeIdle();
await waitFor("document.querySelectorAll('.data-point-row').length > 20");
assert.equal(await evaluate("document.querySelector('#trace-orientation').value"), "auto");
const firstTracePixelRange = await evaluate(`(() => {
  const titles = [...document.querySelectorAll('.data-point-row')].map((row) => row.title);
  const pixels = titles.map((title) => {
    const match = title.match(/pixel \\(([-+\\d.]+), ([-+\\d.]+)\\)/);
    return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
  }).filter(Boolean);
  return {
    minimumX: Math.min(...pixels.map((point) => point.x)),
    maximumX: Math.max(...pixels.map((point) => point.x)),
  };
})()`);
assert.ok(firstTracePixelRange.minimumX <= 82, `green trace starts too late: ${JSON.stringify(firstTracePixelRange)}`);
assert.ok(firstTracePixelRange.maximumX >= 540, `green trace is truncated: ${JSON.stringify(firstTracePixelRange)}`);
assert.equal(await evaluate("document.querySelector('#add-guide').disabled"), false);
assert.equal(await evaluate("document.querySelector('#trace-refinement-tools').hidden"), false);
assert.equal(await evaluate("document.querySelector('#trace-output-options').hidden"), false);
assert.equal(await evaluate("document.querySelector('#save-series').hidden"), false);
assert.equal(await evaluate("document.querySelector('#exclude-trace').disabled"), false);
assert.equal(await evaluate("document.querySelector('#strict-guide').disabled"), false);
assert.match(await evaluate("document.querySelector('#seed-status').textContent"), /1 个引导基准点/);
await clickAtNaturalPoint("#add-guide", 320, 150);
await waitForComputeIdle();
assert.match(await evaluate("document.querySelector('#seed-status').textContent"), /2 个引导基准点/);
assert.equal(await evaluate("document.querySelector('#undo-guide').disabled"), false);
await rightClickNaturalPoint(320, 150);
await waitForComputeIdle();
assert.match(await evaluate("document.querySelector('#seed-status').textContent"), /1 个引导基准点/);
await clickAtNaturalPoint("#add-guide", 320, 150);
await waitForComputeIdle();
assert.match(await evaluate("document.querySelector('#seed-status').textContent"), /2 个引导基准点/);
await evaluate("document.querySelector('#undo-guide').click()");
await waitForComputeIdle();
assert.match(await evaluate("document.querySelector('#seed-status').textContent"), /1 个引导基准点/);
await clickAtNaturalPoint("#add-guide", 320, 215);
const guideClient = await clientPoint(320, 215);
await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...guideClient });
assert.equal(await evaluate("document.querySelector('#plot-canvas').classList.contains('guide-hover')"), true);
const magnifierGuideInk = await evaluate(`(() => {
  const canvas = document.querySelector('#magnifier-canvas');
  // The reticle deliberately covers the exact center, and CSS-to-canvas
  // rounding can shift the guide by a few pixels. Verify the hovered guide's
  // red ink within its expected neighborhood instead of one brittle pixel.
  const radius = 15;
  const pixels = canvas.getContext('2d').getImageData(
    canvas.width / 2 - radius,
    canvas.height / 2 - radius,
    radius * 2,
    radius * 2,
  ).data;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index] > 220 && pixels[index + 1] < 110 && pixels[index + 2] < 140) {
      return [...pixels.slice(index, index + 4)];
    }
  }
  return null;
})()`);
assert.ok(
  magnifierGuideInk,
  "guide is not visible near the magnifier center",
);
await dragNaturalPoint(320, 215, 324, 226);
assert.equal(await evaluate("document.querySelector('#plot-canvas').classList.contains('guide-dragging')"), false);
await evaluate(`(() => {
  const toggle = document.querySelector('#strict-guide');
  toggle.checked = true;
  toggle.dispatchEvent(new Event('change', { bubbles: true }));
  toggle.checked = false;
  toggle.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
await evaluate("document.querySelector('#trace-curve').click()");
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelectorAll('.data-point-row.guide-point').length"), 2);
assert.equal(await evaluate("document.querySelector('#review-assistant').classList.contains('waiting')"), false);
const initialReviewRegionCount = await evaluate("Number.parseInt(document.querySelector('#review-region-count').textContent, 10)");
if (initialReviewRegionCount > 0) {
  assert.equal(await evaluate("document.querySelector('#review-resolve').disabled"), false);
  await evaluate("document.querySelector('#review-resolve').click()");
  assert.equal(await evaluate("document.querySelector('#add-guide').classList.contains('button-accent')"), true);
  assert.equal(await evaluate("document.querySelectorAll('.data-point-row.selected').length"), 1);
  assert.match(await evaluate("document.querySelector('#magnifier-coordinate').textContent"), /pixel:\s*\d+/);
  await evaluate("document.querySelector('#add-guide').click()");
}
const draggedGuideTitle = await evaluate("document.querySelectorAll('.data-point-row.guide-point')[1]?.title");
assert.ok(Math.abs(Number(draggedGuideTitle.match(/pixel \(([-+\d.]+)/)?.[1]) - 324) < 0.001,
  `guide drag must retain its subpixel coordinate: ${draggedGuideTitle}`);
const originalTraceCoordinates = await evaluate(`[...document.querySelectorAll('.data-point-row')].map((row) => [
  Number(row.querySelector('[data-coordinate="x"]').value),
  Number(row.querySelector('[data-coordinate="y"]').value),
])`);

await evaluate(`(() => {
  const input = document.querySelector('#trace-point-count');
  input.value = '37';
  input.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
assert.equal(await evaluate("document.querySelector('#metric-points').textContent"), "37");
await evaluate(`(() => {
  const input = document.querySelector('#trace-point-count');
  input.value = '100';
  input.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
const restoredTraceCoordinates = await evaluate(`[...document.querySelectorAll('.data-point-row')].map((row) => [
  Number(row.querySelector('[data-coordinate="x"]').value),
  Number(row.querySelector('[data-coordinate="y"]').value),
])`);
assert.deepEqual(restoredTraceCoordinates, originalTraceCoordinates);

assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 100);
const coordinateNudgeSteps = await evaluate(`[...document.querySelectorAll('.data-point-row')[0].querySelectorAll('.point-coordinate-input')]
  .map((input) => Number(input.step))`);
assert.ok(coordinateNudgeSteps.every((step) => step > 0 && step < 0.003),
  `coordinate nudge should be about 0.1 px: ${coordinateNudgeSteps}`);
await evaluate("document.querySelector('.data-point-row:not(.guide-point)').click()");
const selectedPointPixel = () => evaluate(`(() => {
  const title = document.querySelector('.data-point-row.selected')?.title ?? '';
  const match = title.match(/pixel \\(([-+\\d.]+), ([-+\\d.]+)\\)/);
  return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
})()`);
const pointBeforeArrow = await selectedPointPixel();
await pressArrow("ArrowRight");
const pointAfterPixelArrow = await selectedPointPixel();
assert.ok(Math.abs(pointAfterPixelArrow.x - pointBeforeArrow.x - 1) < 1e-8);
await pressArrow("ArrowUp", { shift: true });
const pointAfterFineArrow = await selectedPointPixel();
assert.ok(Math.abs(pointAfterFineArrow.y - pointBeforeArrow.y + 0.1) < 1e-8);
await pressArrow("ArrowLeft");
await pressArrow("ArrowDown", { shift: true });

assert.equal(await evaluate("document.querySelector('#trace-corridor-mode').value"),'local');
await evaluate("document.querySelector('#trace-corridor-mode').value='local'; document.querySelector('#trace-corridor-mode').dispatchEvent(new Event('change'))");
await waitForComputeIdle();
await evaluate("document.querySelector('#draw-trace-corridor').click()");
assert.equal(await evaluate("document.querySelector('#plot-canvas').classList.contains('corridor-mode')"), true);
await paintGreenPeakCorridor();
await waitForComputeIdle();
assert.match(await evaluate("document.querySelector('#trace-corridor-status').textContent"), /涂画区段内约束/);
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"), true,
  "painting a corridor that covers the curve must successfully retrace through the Worker");
assert.equal(await evaluate("document.querySelector('#clear-trace-corridor').disabled"), false);
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 100);
await evaluate("document.querySelector('#draw-trace-corridor').click()");
assert.equal(await evaluate("document.querySelector('#plot-canvas').classList.contains('corridor-mode')"), false);
await evaluate("document.querySelector('#erase-trace-corridor').click()");
const beforeInvalidPen = await evaluate(`[...document.querySelectorAll('.data-point-row')].map(row => row.title)`);
await evaluate(`(() => {
  const ctx = document.querySelector('#plot-canvas').getContext('2d');
  window.__staleRings = [];
  window.__originalPointArc = ctx.arc;
  ctx.arc = function(...args) {
    if (this.strokeStyle === '#7c8591' && this.globalAlpha < 1 && this.getLineDash().length) {
      window.__staleRings.push(args.slice(0, 2));
    }
    return window.__originalPointArc.apply(this, args);
  };
})()`);
await dragNaturalPoint(298, 146, 302, 158);
await waitForComputeIdle();
assert.match(await evaluate("document.querySelector('#trace-corridor-status').textContent"), /涂画区段内约束/);
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"), false);
assert.equal(await evaluate("document.querySelector('#export-csv').disabled"), true);
assert.deepEqual(await evaluate(`[...document.querySelectorAll('.data-point-row')].map(row => row.title)`), beforeInvalidPen,
  "a failed Pen retrace must not partially replace the previous output");
assert.equal(await evaluate("document.querySelector('#point-list').inert"), true);
assert.equal(await evaluate("document.querySelector('#point-list-stale').hidden"), false);
assert.equal(await evaluate("document.querySelector('#trace-error').parentElement.classList.contains('workspace')"), true);
assert.equal(await evaluate("document.documentElement.dataset.traceState"), 'stale');
assert.ok(await evaluate("window.__staleRings.length >= 100"),
  'a failed retrace must still draw the previous points as grey dashed reference rings');
assert.match(await evaluate("document.querySelector('#trace-error-history').textContent"), /灰色虚线圆点/);
assert.equal(await evaluate("document.querySelector('#export-overlay').disabled"), true);
assert.equal(await evaluate(`(() => {
  const warning = document.querySelector('#trace-error').getBoundingClientRect();
  const plot = document.querySelector('#canvas-scroller').getBoundingClientRect();
  return warning.top >= 0 && warning.bottom <= plot.top + 1;
})()`), true, 'failed tracing must be visible above the canvas, not below collapsed sidebar controls');
await evaluate("document.querySelector('#undo-action').click()");
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"), true);
assert.equal(await evaluate("document.querySelector('#point-list').inert"), false);
await evaluate("document.querySelector('#plot-canvas').getContext('2d').arc = window.__originalPointArc; delete window.__originalPointArc; delete window.__staleRings");
await evaluate("if (document.querySelector('#erase-trace-corridor').classList.contains('active')) document.querySelector('#erase-trace-corridor').click()");
const exportedCsv = await evaluate(`(async () => {
  let exportedBlob = null;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  URL.createObjectURL = (blob) => {
    exportedBlob = blob;
    return 'blob:sciditizer-smoke';
  };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = () => {};
  try {
    document.querySelector('#export-csv').click();
    return exportedBlob ? await exportedBlob.text() : null;
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    HTMLAnchorElement.prototype.click = originalAnchorClick;
  }
})()`);
const [curveNameHeader, coordinateHeader, firstDataRow] = exportedCsv.trimEnd().split("\n");
assert.equal(curveNameHeader, "Ti = 0.4 eV,");
assert.equal(coordinateHeader, "k [1/angstrom],W(k)");
assert.equal(firstDataRow.split(",").length, 2);
assert.doesNotMatch(exportedCsv, /pixel_x|confidence|candidate_count|^series,/m);
const exportedOverlay = await evaluate(`new Promise((resolve, reject) => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  const timeout = setTimeout(() => reject(new Error('Overlay PNG export timed out')), 5000);
  URL.createObjectURL = (blob) => {
    (async () => {
      try {
        const bitmap = await createImageBitmap(blob);
        const sampleCanvas = document.createElement('canvas');
        sampleCanvas.width = bitmap.width;
        sampleCanvas.height = bitmap.height;
        const sampleContext = sampleCanvas.getContext('2d');
        sampleContext.drawImage(bitmap, 0, 0);
        const corner = [...sampleContext.getImageData(10, 10, 1, 1).data];
        clearTimeout(timeout);
        resolve({ type: blob.type, size: blob.size, width: bitmap.width, height: bitmap.height, corner });
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      } finally {
        URL.createObjectURL = originalCreateObjectURL;
        URL.revokeObjectURL = originalRevokeObjectURL;
        HTMLAnchorElement.prototype.click = originalAnchorClick;
      }
    })();
    return 'blob:scidigitizer-overlay-smoke';
  };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = () => {};
  document.querySelector('#export-overlay').click();
})`);
assert.equal(exportedOverlay.type, "image/png");
assert.equal(exportedOverlay.width, 578);
assert.equal(exportedOverlay.height, 450);
assert.equal(exportedOverlay.corner[3], 255, "overlay export must include the opaque source image");
assert.ok(exportedOverlay.size > 10_000, `overlay PNG is unexpectedly small: ${exportedOverlay.size}`);
const exportedProject = await evaluate(`(async () => {
  let exportedBlob = null;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  URL.createObjectURL = (blob) => {
    exportedBlob = blob;
    return 'blob:sciditizer-project-smoke';
  };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = () => {};
  try {
    document.querySelector('#export-project').click();
    return exportedBlob ? await exportedBlob.text() : null;
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    HTMLAnchorElement.prototype.click = originalAnchorClick;
  }
})()`);
const parsedProject = JSON.parse(exportedProject);
assert.equal(parsedProject.schemaVersion, 8);
assert.equal(parsedProject.extractor.version, JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version);
assert.equal("calibrationSuggestion" in parsedProject, false);
assert.deepEqual(parsedProject.calibrationReferenceCounts, { x: 2, y: 2 });
assert.equal(parsedProject.calibrationSnapEnabled, true);
assert.equal(parsedProject.activeCurve.calibration.version, 2);
assert.match(parsedProject.extractor.engine, /^parametric-orientation-adaptive-bilingual-occlusion-pattern-gap-ensemble-risk-ranked-review-/);
assert.equal(parsedProject.activeCurve.parameters.orientationMode, "auto");
assert.equal(parsedProject.activeCurve.parameters.resolvedOrientation, "horizontal");
assert.equal(parsedProject.calibrationAudit.x.valid, true);
assert.equal(parsedProject.calibrationAudit.y.valid, true);
assert.equal(parsedProject.activeCurve.calibration.y.value1, 7);
assert.equal(parsedProject.activeCurve.calibration.y.value2, 1);
assert.ok(Array.isArray(parsedProject.qualityReport[0].reviewRegions));
assert.ok("perspective" in parsedProject.preprocessing);
assert.ok(parsedProject.activeCurve.traceCorridorOperations.length > 0);
assert.equal(parsedProject.activeCurve.traceCorridorOperations.some((operation) => operation.mode === "erase"), false,
  "undoing the failed erasure must also restore the persisted Pen operations");
await clickAtNaturalPoint("#pick-seed", 276, 85);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#trace-assist-tools').open"), false);
assert.match(await evaluate("document.querySelector('#trace-corridor-status').textContent"), /未绘制/);
assert.equal(await evaluate("document.querySelector('#clear-trace-corridor').disabled"), true);
await clickNaturalPoint(360, 280);
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 101);
await dragNaturalPoint(360, 280, 370, 270);
const movedPoint = await evaluate("document.querySelector('.data-point-row.selected')?.title");
assert.match(movedPoint, /370/);
const movedClient = await clientPoint(370, 270);
await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...movedClient });
assert.equal(await evaluate("document.querySelector('#plot-canvas').classList.contains('point-hover')"), true);
const hoveredPointPixel = await evaluate(`(() => {
  const pixel = document.querySelector('#plot-canvas').getContext('2d').getImageData(370, 270, 1, 1).data;
  return [...pixel];
})()`);
assert.ok(
  hoveredPointPixel[0] > 220 && hoveredPointPixel[1] < 110 && hoveredPointPixel[2] < 140,
  `hovered point is not high contrast: ${hoveredPointPixel}`,
);
const magnifierCoordinate = await evaluate("document.querySelector('#magnifier-coordinate').textContent");
assert.match(magnifierCoordinate, /pixel:\s*370/);
assert.match(magnifierCoordinate, /data:\s*\S+/);
assert.doesNotMatch(magnifierCoordinate, /未标定/);
await evaluate("document.querySelector('.data-point-row .point-coordinate-input').focus()");
assert.equal(await evaluate("document.querySelectorAll('.data-point-row.selected').length"), 1);
const editedCoordinate = await evaluate(`(() => {
  const input = document.querySelector('.data-point-row.selected [data-coordinate="x"]');
  const requested = Number(input.value) + 0.05;
  input.value = String(requested);
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return {
    requested,
    displayed: Number(document.querySelector('.data-point-row.selected [data-coordinate="x"]').value),
  };
})()`);
assert.ok(Math.abs(editedCoordinate.requested - editedCoordinate.displayed) < 1e-8);
const inspectorLayout = await evaluate(`(() => {
  const magnifier = document.querySelector('#magnifier-window').getBoundingClientRect();
  const table = document.querySelector('.data-point-window').getBoundingClientRect();
  const scroller = document.querySelector('#canvas-scroller').getBoundingClientRect();
  const inspector = document.querySelector('.inspector-stack').getBoundingClientRect();
  return {
    tableBelowMagnifier: table.top > magnifier.bottom,
    tableRight: table.right === magnifier.right,
    tableWidth: table.width,
    inspectorBesideCanvas: inspector.left >= scroller.right,
  };
})()`);
assert.equal(inspectorLayout.tableBelowMagnifier, true);
assert.equal(inspectorLayout.tableRight, true);
assert.equal(inspectorLayout.inspectorBesideCanvas, true);
assert.ok(inspectorLayout.tableWidth <= 260, `coordinate table is too wide: ${inspectorLayout.tableWidth}px`);
if (process.env.SCREENSHOT_PATH) {
  await evaluate(`(() => {
    const refinement = document.querySelector('#path-refinement');
    refinement.closest('details').open = true;
    refinement.scrollIntoView({ block: 'center' });
  })()`);
  const screenshot = await command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync(process.env.SCREENSHOT_PATH, Buffer.from(screenshot.data, "base64"));
}
await rightClickNaturalPoint(382, 282);
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 100);
await rightClickNaturalPoint(382, 282);
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 99);
await evaluate("document.querySelector('.data-point-row .point-delete-button').click()");
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 98);
await clickNaturalPoint(360, 280);
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 99);
await clickNaturalPoint(350, 280);
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 100);

const beforeSave = await evaluate(`({
  points: document.querySelector('#metric-points').textContent,
  coverage: document.querySelector('#metric-coverage').textContent,
  calibration: document.querySelector('#calibration-status').textContent,
  csvDisabled: document.querySelector('#export-csv').disabled,
  txtDisabled: document.querySelector('#export-txt').disabled,
  dataPoints: document.querySelectorAll('.data-point-row').length,
  magnifierVisible: getComputedStyle(document.querySelector('#magnifier-window')).display !== 'none',
  seedColor: getComputedStyle(document.querySelector('#seed-swatch')).backgroundColor,
})`);
assert.equal(beforeSave.points, "100");
assert.ok(Number.parseFloat(beforeSave.coverage) >= 95, `unexpected observed coverage: ${beforeSave.coverage}`);
assert.match(beforeSave.calibration, /标定完成/);
assert.equal(beforeSave.csvDisabled, false);
assert.equal(beforeSave.txtDisabled, false);
assert.equal(beforeSave.dataPoints, 100);
assert.equal(beforeSave.magnifierVisible, true);

await evaluate("document.querySelector('[data-language=\"en\"]').click()");
await waitFor("document.documentElement.lang === 'en'");
const untranslatedTraceEnglish = await untranslatedVisibleEnglish();
assert.deepEqual(untranslatedTraceEnglish, [], `untranslated traced English UI: ${untranslatedTraceEnglish.join(' | ')}`);
if (process.env.ENGLISH_TRACE_SCREENSHOT_PATH) {
  const screenshot = await command("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  writeFileSync(process.env.ENGLISH_TRACE_SCREENSHOT_PATH, Buffer.from(screenshot.data, "base64"));
}
await evaluate("document.querySelector('[data-language=\"zh\"]').click()");
await waitFor("document.documentElement.lang === 'zh-CN'");

await evaluate("document.querySelector('#trace-corridor-mode').value='local'; document.querySelector('#trace-corridor-mode').dispatchEvent(new Event('change'))");
await waitForComputeIdle();
await evaluate("document.querySelector('#draw-trace-corridor').click()");
assert.equal(await evaluate("document.querySelector('#plot-canvas').classList.contains('corridor-mode')"), true);
await paintGreenPeakCorridor();
await waitForComputeIdle();
assert.match(await evaluate("document.querySelector('#trace-corridor-status').textContent"), /涂画区段内约束/);
await evaluate(`(() => {
  const select = document.querySelector('#target-style');
  select.value = 'dashed';
  delete select.dataset.autoDetected;
  delete select.dataset.autoConfidence;
  delete select.dataset.autoFallback;
})()`);
await evaluate("document.querySelector('#save-series').click()");
const afterSave = await evaluate(`({
  saved: document.querySelector('#metric-series').textContent,
  label: document.querySelector('.series-copy strong')?.textContent,
  details: document.querySelector('.series-copy span')?.textContent,
  csvDisabled: document.querySelector('#export-csv').disabled,
  txtDisabled: document.querySelector('#export-txt').disabled,
  activePoints: document.querySelectorAll('.data-point-row').length,
  emptyMessage: document.querySelector('.point-list-empty')?.textContent,
  clearDisabled: document.querySelector('#clear-all-points').disabled,
  saveDisabled: document.querySelector('#save-series').disabled,
  saveLabel: document.querySelector('#save-series').textContent,
  visibilityAction: document.querySelector('[data-action="visibility"]')?.textContent,
  seriesColor: getComputedStyle(document.querySelector('.series-color')).backgroundColor,
  corridorStatus: document.querySelector('#trace-corridor-status').textContent,
  corridorMode: document.querySelector('#plot-canvas').classList.contains('corridor-mode'),
})`);
assert.equal(afterSave.saved, "1");
assert.equal(afterSave.label, "Ti = 0.4 eV");
assert.match(afterSave.details, /100 数据点/);
assert.equal(afterSave.csvDisabled, false);
assert.equal(afterSave.txtDisabled, false);
assert.equal(afterSave.activePoints, 0);
assert.match(afterSave.emptyMessage, /“编辑”载入坐标/);
assert.equal(afterSave.clearDisabled, true);
assert.equal(afterSave.saveDisabled, false);
assert.equal(afterSave.saveLabel, "开始下一条曲线");
assert.equal(afterSave.visibilityAction, "显示");
assert.equal(afterSave.seriesColor, beforeSave.seedColor);
assert.match(afterSave.corridorStatus, /未绘制/);
assert.equal(afterSave.corridorMode, false);
assert.equal(await evaluate("document.querySelector('#target-style').value"), "auto");
assert.equal(await evaluate("document.querySelector('#trace-assist-tools').open"), false);
assert.equal(await evaluate("document.querySelector('#color-suggestions').hidden"), false);
assert.equal(await evaluate(`[...document.querySelectorAll('.color-suggestion-chip span')]
  .some((swatch) => getComputedStyle(swatch).backgroundColor
    === getComputedStyle(document.querySelector('.series-color')).backgroundColor)`), false);

const savedCalibrationCsv = await evaluate(`(async () => {
  let exportedBlob = null;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  URL.createObjectURL = (blob) => {
    exportedBlob = blob;
    return 'blob:sciditizer-saved-calibration';
  };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = () => {};
  try {
    document.querySelector('#export-csv').click();
    return exportedBlob ? await exportedBlob.text() : null;
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    HTMLAnchorElement.prototype.click = originalAnchorClick;
  }
})()`);
await evaluate(`(() => {
  document.querySelector('#y-value-1').value = '17';
  document.querySelector('#y-value-2').value = '11';
  document.querySelector('#y-value-2').dispatchEvent(new Event('input', { bubbles: true }));
})()`);
assert.equal(await evaluate("document.querySelector('#export-csv').disabled"), false);
const savedCsvAfterNewYCalibration = await evaluate(`(async () => {
  let exportedBlob = null;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  URL.createObjectURL = (blob) => {
    exportedBlob = blob;
    return 'blob:sciditizer-new-y-calibration';
  };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = () => {};
  try {
    document.querySelector('#export-csv').click();
    return exportedBlob ? await exportedBlob.text() : null;
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    HTMLAnchorElement.prototype.click = originalAnchorClick;
  }
})()`);
assert.equal(savedCsvAfterNewYCalibration, savedCalibrationCsv,
  "changing the workspace Y calibration must not change a saved curve export");

await evaluate("document.querySelector('[data-language=\"en\"]').click()");
await waitFor("document.documentElement.lang === 'en'");
const untranslatedSavedEnglish = await untranslatedVisibleEnglish();
assert.deepEqual(untranslatedSavedEnglish, [], `untranslated saved English UI: ${untranslatedSavedEnglish.join(' | ')}`);
await evaluate("document.querySelector('[data-language=\"zh\"]').click()");
await waitFor("document.documentElement.lang === 'zh-CN'");

await evaluate("document.querySelector('[data-action=\"visibility\"]').click()");
assert.equal(await evaluate("document.querySelector('[data-action=\"visibility\"]').textContent"), "隐藏");
assert.equal(await evaluate("document.querySelector('[data-action=\"visibility\"]').getAttribute('aria-pressed')"), "true");
await evaluate("document.querySelector('[data-action=\"visibility\"]').click()");
assert.equal(await evaluate("document.querySelector('[data-action=\"visibility\"]').textContent"), "显示");
assert.equal(await evaluate("document.querySelectorAll('.legend-line').length"), 0);

await evaluate("document.querySelector('[data-action=\"edit\"]').click()");
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 100);
assert.match(await evaluate("document.querySelector('#trace-corridor-status').textContent"), /涂画区段内约束/);
assert.deepEqual(await evaluate(`[
  document.querySelector('#y-value-1').value,
  document.querySelector('#y-value-2').value,
]`), ["7", "1"]);
assert.equal(await evaluate("document.querySelector('[data-action=\"edit\"]').textContent"), "取消");
assert.equal(await evaluate("document.querySelector('#clear-all-points').disabled"), false);
await evaluate("document.querySelector('#clear-all-points').click()");
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 0);
assert.equal(await evaluate("document.querySelector('#clear-all-points').disabled"), true);
assert.match(await evaluate("document.querySelector('.point-list-empty').textContent"), /重置当前曲线恢复已存版本/);
assert.equal(await evaluate("document.querySelector('#export-csv').disabled"), true);
assert.equal(await evaluate("document.querySelector('#metric-series').textContent"), "1");
await evaluate("document.querySelector('[data-action=\"edit\"]').click()");
assert.equal(await evaluate("document.querySelector('[data-action=\"edit\"]').textContent"), "编辑");
assert.deepEqual(await evaluate(`[
  document.querySelector('#y-value-1').value,
  document.querySelector('#y-value-2').value,
]`), ["17", "11"]);
assert.equal(await evaluate("document.querySelector('#export-csv').disabled"), false);
await evaluate("document.querySelector('#save-series').click()");
assert.match(await evaluate("document.querySelector('#mode-hint').textContent"), /点击目标曲线/);
assert.equal(await evaluate("document.querySelector('#pick-seed').classList.contains('button-accent')"), true);
await evaluate("document.querySelector('[data-language=\"en\"]').click()");
await waitFor("document.documentElement.lang === 'en'");
const untranslatedNextCurveEnglish = await untranslatedVisibleEnglish();
assert.deepEqual(untranslatedNextCurveEnglish, [], `untranslated next-curve English UI: ${untranslatedNextCurveEnglish.join(' | ')}`);
await evaluate("document.querySelector('[data-language=\"zh\"]').click()");
await waitFor("document.documentElement.lang === 'zh-CN'");
const remoteSourceProject = JSON.stringify({
  ...parsedProject,
  source: { ...parsedProject.source, samplePath: "https://example.invalid/should-not-load.png" },
});
await evaluate(`(() => {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File([${JSON.stringify(remoteSourceProject)}], 'remote-project.json', { type: 'application/json' }));
  const input = document.querySelector('#project-upload');
  input.files = dataTransfer.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
await waitFor("document.querySelector('#toast').textContent.includes('示例图片路径不受支持')");
assert.equal(await evaluate("document.querySelector('#project-upload').value"), "");
const unsafeSeriesProject = structuredClone(parsedProject);
unsafeSeriesProject.series = [{
  ...structuredClone(parsedProject.activeCurve),
  id: '\"><img id="series-injection" src=x onerror="document.body.dataset.injected=1">',
  visible: true,
}];
await evaluate(`(() => {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File([${JSON.stringify(JSON.stringify(unsafeSeriesProject))}], 'fig1-project.json', { type: 'application/json' }));
  const input = document.querySelector('#project-upload');
  input.files = dataTransfer.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
await waitFor("document.querySelector('#trace-corridor-status').textContent.includes('涂画区段内约束') && document.querySelectorAll('.data-point-row').length === 100");
assert.match(await evaluate("document.querySelector('#trace-corridor-status').textContent"), /涂画区段内约束/);
assert.equal(await evaluate("document.querySelector('#series-injection') === null"), true);
assert.equal(await evaluate("document.body.dataset.injected ?? null"), null);
assert.match(await evaluate("document.querySelector('.series-item').dataset.seriesId"), /^series-restored-/);
assert.equal(await evaluate("document.querySelector('#project-upload').value"), "");
// Refreshing the ordinary URL is fresh by default, including on repeat visits.
// Automatic image/frame initialization must not replace the previous draft.
await waitFor("['草稿已保存', 'Draft saved'].includes(document.querySelector('#autosave-status').textContent)");
const previousSampleDraft = await evaluate(`(() => {
  const key = Object.keys(localStorage).find(key => key.startsWith('scidigitizer:draft:v1:578x450-'));
  return { key, value: localStorage.getItem(key) };
})()`);
assert.ok(previousSampleDraft.value);
for (let refresh = 0; refresh < 2; refresh += 1) {
  const previousTimeOrigin = await evaluate("performance.timeOrigin");
  await command("Page.reload");
  await waitFor(`performance.timeOrigin !== ${previousTimeOrigin} && document.querySelector('#restore-draft')?.hidden === false`);
  await waitFor("document.querySelector('#source-meta').textContent.includes('578 × 450')");
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.deepEqual(await evaluate(`({
    rows: document.querySelectorAll('.data-point-row').length,
    guides: document.querySelectorAll('.guide-point').length,
    series: document.querySelector('#metric-series').textContent,
    values: ['#x-value-1','#x-value-2','#y-value-1','#y-value-2','#x-label','#y-label','#series-label'].map(s=>document.querySelector(s).value),
    pointCount: document.querySelector('#trace-point-count').value,
    exportDisabled: document.querySelector('#export-csv').disabled,
    undoDisabled: document.querySelector('#undo-action').disabled,
  })`), { rows: 0, guides: 0, series: '0', values: ['', '', '', '', '', '', ''], pointCount: '100', exportDisabled: true, undoDisabled: true });
  assert.equal(await evaluate(`localStorage.getItem(${JSON.stringify(previousSampleDraft.key)})`), previousSampleDraft.value);
}
assert.equal(await evaluate("document.querySelector('#restore-draft').textContent"), '恢复上次草稿');
await evaluate("document.querySelector('#restore-draft').click()");
await waitFor("document.querySelectorAll('.data-point-row').length === 100");
assert.equal(await evaluate("document.querySelector('#restore-draft').hidden"), true);
assert.equal(await evaluate("document.querySelector('#autosave-status').textContent"), '已恢复草稿');
// Even an immediate refresh after editing must flush the pending save, but
// must still open clean. Recovery now refers to the newly edited draft.
const beforePendingRefresh = await evaluate("performance.timeOrigin");
await evaluate(`(() => {
  const input = document.querySelector('#x-label');
  input.value = 'pending-refresh-label';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  window.location.reload();
})()`);
await waitFor(`performance.timeOrigin !== ${beforePendingRefresh} && document.querySelector('#restore-draft')?.hidden === false`);
assert.equal(await evaluate("document.querySelector('#x-label').value"), '');
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 0);
await evaluate("document.querySelector('#restore-draft').click()");
await waitFor("document.querySelectorAll('.data-point-row').length === 100");
assert.equal(await evaluate("document.querySelector('#x-label').value"), 'pending-refresh-label');
await evaluate("document.querySelector('#restart-session').click()");
assert.equal(await evaluate("document.querySelector('#clear-draft-confirm').open"), true);
await evaluate("document.querySelector('#clear-draft-cancel').click()");
assert.equal(await evaluate("document.querySelector('#clear-draft-confirm').open"), false);
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 100);
await evaluate("document.querySelector('#restart-session').click()");
const beforeFreshRestartTimeOrigin = await evaluate("performance.timeOrigin");
const beforeFreshRestartSource = await evaluate("document.querySelector('#source-meta').textContent");
await evaluate("document.querySelector('#clear-draft-apply').click()");
await waitFor("document.querySelector('#metric-series').textContent === '0' && document.querySelectorAll('.data-point-row').length === 0");
assert.equal(await evaluate("performance.timeOrigin"), beforeFreshRestartTimeOrigin);
assert.equal(await evaluate("document.querySelector('#source-meta').textContent"), beforeFreshRestartSource);
assert.equal(await evaluate("document.querySelector('#workspace-title').textContent"), "fig1.png");
assert.equal(await evaluate("location.search"), new URL(appUrl).search);
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 0);
assert.equal(await evaluate("document.querySelector('#trace-refinement-tools').hidden"), true);
assert.notEqual(await evaluate("document.querySelector('#autosave-status').textContent"), "已恢复草稿");

const nonImagePaste = await evaluate(`(() => {
  const transfer = new DataTransfer();
  transfer.items.add('not an image', 'text/plain');
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: transfer });
  document.dispatchEvent(event);
  return { prevented: event.defaultPrevented, title: document.querySelector('#workspace-title').textContent };
})()`);
assert.equal(nonImagePaste.prevented, false);
assert.equal(nonImagePaste.title, "fig1.png");

assert.equal(await evaluate(`(async () => {
  const pastedCanvas = document.createElement('canvas');
  pastedCanvas.width = 120;
  pastedCanvas.height = 90;
  const pastedContext = pastedCanvas.getContext('2d');
  pastedContext.fillStyle = '#fff';
  pastedContext.fillRect(0, 0, pastedCanvas.width, pastedCanvas.height);
  pastedContext.strokeStyle = '#111';
  pastedContext.lineWidth = 2;
  pastedContext.strokeRect(10, 10, 100, 70);
  const blob = await new Promise((resolve) => pastedCanvas.toBlob(resolve, 'image/png'));
  const transfer = new DataTransfer();
  transfer.items.add(new File([blob], 'clipboard-source.png', { type: 'image/png' }));
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: transfer });
  document.dispatchEvent(event);
  return event.defaultPrevented;
})()`), true);
await waitFor("document.querySelector('#workspace-title').textContent === 'pasted-image.png'");
await waitFor("document.querySelector('#plot-status').textContent.includes('px')");

await evaluate(`(async () => {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('scidigitizer:draft:v1:')) localStorage.removeItem(key);
  }
  const markerCanvas = document.createElement('canvas');
  markerCanvas.width = 260;
  markerCanvas.height = 180;
  const markerContext = markerCanvas.getContext('2d');
  markerContext.fillStyle = '#fff';
  markerContext.fillRect(0, 0, markerCanvas.width, markerCanvas.height);
  markerContext.strokeStyle = '#111';
  markerContext.lineWidth = 2;
  markerContext.strokeRect(20, 15, 220, 145);
  markerContext.strokeStyle = '#309a45';
  markerContext.beginPath();
  markerContext.moveTo(30, 140);
  markerContext.lineTo(230, 150);
  markerContext.stroke();
  markerContext.fillStyle = '#080808';
  for (let index = 0; index < 11; index += 1) {
    const x = 35 + index * 18;
    const y = 125 - index * 5 + Math.round(3 * Math.sin(index));
    markerContext.beginPath();
    markerContext.arc(x, y, 4, 0, Math.PI * 2);
    markerContext.fill();
  }
  const blob = await new Promise((resolve) => markerCanvas.toBlob(resolve, 'image/png'));
  const transfer = new DataTransfer();
  transfer.items.add(new File([blob], 'marker-smoke.png', { type: 'image/png' }));
  const enter = new Event('dragenter', { bubbles: true, cancelable: true });
  Object.defineProperty(enter, 'dataTransfer', { value: transfer });
  document.dispatchEvent(enter);
  const dropOverlay=document.querySelector('.experimental-pdf-drop') ?? document.querySelector('#image-drop-overlay');
  if (dropOverlay.hidden) throw new Error('drop overlay did not open');
  const drop = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: transfer });
  document.dispatchEvent(drop);
  if (!drop.defaultPrevented) throw new Error('image drop was not accepted');
  if (!dropOverlay.hidden) throw new Error('drop overlay did not close');
})()`);
await waitFor("document.querySelector('#workspace-title').textContent === 'marker-smoke.png'");
await waitFor("document.querySelector('#plot-status').textContent.includes('px')");
await evaluate(`(() => {
  const select = document.querySelector('#target-style');
  select.value = 'auto';
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
await clickAtNaturalPoint("#pick-seed", 89, 110);
await waitForComputeIdle();
await new Promise((resolve) => setTimeout(resolve, 750));
const automaticMarkerState = await evaluate(`({
  style: document.querySelector('#target-style').value,
  autoDetected: document.querySelector('#target-style').dataset.autoDetected ?? null,
  points: document.querySelectorAll('.data-point-row').length,
  seed: document.querySelector('#seed-status').textContent,
  plot: document.querySelector('#plot-status').textContent,
  toast: document.querySelector('#toast').textContent,
})`);
assert.equal(automaticMarkerState.style, "markers", JSON.stringify(automaticMarkerState));
assert.equal(automaticMarkerState.points, 11, JSON.stringify(automaticMarkerState));
assert.equal(await evaluate("document.querySelector('#target-style').dataset.autoDetected"), "markers");
assert.equal(await evaluate("document.querySelector('#trace-curve').disabled"), false);
assert.match(await evaluate("document.querySelector('#target-style-hint').textContent"), /一次点击识别重复 marker/);
// Replacing an automatically classified target must classify the NEW target,
// without asking the user to reset the dropdown to Auto between clicks.
await clickAtNaturalPoint("#pick-seed", 90, 143);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#target-style').value"), "line");
assert.equal(await evaluate("document.querySelector('#target-style').dataset.autoDetected"), "line");
await clickAtNaturalPoint("#pick-seed", 89, 110);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#target-style').value"), "markers");
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 11);
// An actual user choice remains authoritative on the next pick.
await evaluate("document.querySelector('#target-style').value = 'line'; document.querySelector('#target-style').dispatchEvent(new Event('change'))");
await waitForComputeIdle();
await clickAtNaturalPoint("#pick-seed", 90, 143);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#target-style').value"), "line");
assert.equal(await evaluate("document.querySelector('#target-style').dataset.autoDetected ?? null"), null);
await evaluate("document.querySelector('#target-style').value = 'auto'; document.querySelector('#target-style').dispatchEvent(new Event('change'))");
await waitForComputeIdle();
await clickAtNaturalPoint("#pick-seed", 89, 110);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#target-style').value"), "markers");
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 11);
const markerProject = JSON.parse(await evaluate(`(async () => {
  let exportedBlob = null;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  URL.createObjectURL = (blob) => {
    exportedBlob = blob;
    return 'blob:scidigitizer-marker-project';
  };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = () => {};
  try {
    document.querySelector('#export-project').click();
    return exportedBlob ? await exportedBlob.text() : null;
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    HTMLAnchorElement.prototype.click = originalAnchorClick;
  }
})()`));
assert.equal(markerProject.activeCurve.parameters.automaticMarkerSeries, true);
assert.ok(markerProject.activeCurve.parameters.automaticMarkerConfidence >= 0.78);
assert.equal(markerProject.activeCurve.anchors.length, 1);
await evaluate("document.querySelector('[data-language=\"en\"]').click()");
await waitFor("document.documentElement.lang === 'en'");
assert.match(await evaluate("document.querySelector('#target-style-hint').textContent"), /recognized from one click/);
const untranslatedMarkerEnglish = await untranslatedVisibleEnglish();
assert.deepEqual(untranslatedMarkerEnglish, [], `untranslated marker English UI: ${untranslatedMarkerEnglish.join(' | ')}`);

// Disconnected marker dabs must remain disconnected on restoration. Reducing
// their count may select existing measurements, but cannot discard guides.
await evaluate(`(() => {
  document.querySelector('#x-scale').value='linear'; document.querySelector('#y-scale').value='linear';
  document.querySelector('#x-value-1').value='0'; document.querySelector('#x-value-2').value='1';
  document.querySelector('#y-value-1').value='0'; document.querySelector('#y-value-2').value='1';
  document.querySelector('#calibration-snap').checked=false;
})()`);
for (const [selector,x,y] of [['#pick-x-1',20,160],['#pick-x-2',240,160],['#pick-y-1',20,160],['#pick-y-2',20,15]]) {
  await clickAtNaturalPoint(selector,x,y);
}
for (const point of [[125,97],[179,88]]) {
  await clickAtNaturalPoint('#add-guide',...point);
  await waitForComputeIdle();
}
await evaluate(`(() => {
  const section=document.querySelector('[data-panel-step="trace"]');
  if(section.classList.contains('is-collapsed'))section.querySelector('.section-heading').click();
  document.querySelector('#trace-assist-tools').open=true;
  document.querySelector('#trace-corridor-width').value=12;
  document.querySelector('#trace-corridor-width').dispatchEvent(new Event('input'));
  document.querySelector('#draw-trace-corridor').click();
})()`);
for(let i=0;i<11;i++) {
  const x=35+i*18, y=125-i*5+Math.round(3*Math.sin(i));
  await dragNaturalPoint(x,y,x,y);
  await waitForComputeIdle();
}
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),true);
const allMarkers = JSON.parse(await downloadText('#export-project')).activeCurve;
assert.equal(allMarkers.path.length,11);
const markerGuides = allMarkers.path.filter(point=>point.anchor);
assert.equal(markerGuides.length,3);
await evaluate("document.querySelector('#trace-point-count').value=2;document.querySelector('#trace-point-count').dispatchEvent(new Event('change'))");
const reducedMarkers = JSON.parse(await downloadText('#export-project')).activeCurve;
assert.equal(reducedMarkers.path.length,3,"guide count takes precedence over a smaller requested point count");
assert.equal(await evaluate("document.querySelector('#trace-point-count').value"),'3');
for(const guide of markerGuides) assert.ok(reducedMarkers.path.some(p=>p.anchorId===guide.anchorId&&p.x===guide.x&&p.y===guide.y));
for(const selector of ['#export-csv','#export-txt']) {
  const content=await downloadText(selector);
  assert.ok(content,`${selector} must not fail after reducing a guided marker series`);
  assert.equal(content.trim().split('\n').length,5,"do not interpolate new measurements for marker export density");
}
await evaluate("document.querySelector('#save-series').click();document.querySelector('[data-action=\"edit\"]').click()");
await waitFor("document.querySelector('#autosave-status').textContent==='Draft saved'");
await evaluate(`(async()=>{
  const key=Object.keys(localStorage).find(k=>k.startsWith('scidigitizer:draft:v1:')
    && JSON.parse(localStorage.getItem(k)).snapshot.sourceFingerprint.startsWith('260x180-'));
  const stored=JSON.parse(localStorage.getItem(key));
  delete stored.snapshot.geometry.traceStale; delete stored.snapshot.geometry.traceError;
  localStorage.setItem(key,JSON.stringify(stored));
  const blob=await new Promise(resolve=>document.querySelector('#plot-image-canvas').toBlob(resolve,'image/png'));
  const transfer=new DataTransfer();transfer.items.add(new File([blob],'marker-smoke.png',{type:'image/png'}));
  const drop=new Event('drop',{bubbles:true,cancelable:true});Object.defineProperty(drop,'dataTransfer',{value:transfer});
  document.dispatchEvent(drop);
})()`);
await waitFor("document.querySelector('#restore-draft').hidden===false");
await evaluate("document.querySelector('#restore-draft').click()");
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),true,
  "legacy marker dabs must not be validated as connected line segments");
const restoredMarkerProject=JSON.parse(await downloadText('#export-project'));
assert.equal(restoredMarkerProject.activeCurve.path.length,3);
assert.equal(restoredMarkerProject.series[0].traceStale,false,"saved marker curves need the same restore contract");
assert.ok(await downloadText('#export-csv'));

// A separate vertical fixture exercises the UI, Worker, output validation and
// export together. Repeated X coordinates are essential, not duplicate guides.
await evaluate(`(async () => {
  const c = document.createElement('canvas'); c.width = 300; c.height = 300;
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0,0,300,300);
  ctx.strokeStyle = '#111'; ctx.lineWidth = 2;
  ctx.strokeRect(10,10,280,280);
  ctx.beginPath(); ctx.moveTo(140,30); ctx.lineTo(140,270); ctx.stroke();
  const blob = await new Promise(resolve => c.toBlob(resolve, 'image/png'));
  const transfer = new DataTransfer();
  transfer.items.add(new File([blob], 'vertical-pen-smoke.png', {type:'image/png'}));
  const drop = new Event('drop', {bubbles:true,cancelable:true});
  Object.defineProperty(drop, 'dataTransfer', {value:transfer}); document.dispatchEvent(drop);
})()`);
await waitFor("document.querySelector('#workspace-title').textContent === 'vertical-pen-smoke.png'");
await waitForComputeIdle();
await evaluate(`(() => {
  document.querySelector('#x-value-1').value='0'; document.querySelector('#x-value-2').value='1';
  document.querySelector('#y-value-1').value='0'; document.querySelector('#y-value-2').value='1';
  document.querySelector('#calibration-snap').checked=false;
  document.querySelector('#x-scale').value='linear'; document.querySelector('#y-scale').value='linear';
})()`);
await clickAtNaturalPoint('#pick-x-1',10,290);
await clickAtNaturalPoint('#pick-x-2',290,290);
await clickAtNaturalPoint('#pick-y-1',10,290);
await clickAtNaturalPoint('#pick-y-2',10,10);
// Paint first, THEN select a target. This is a supported initial workflow,
// unlike replacing an existing target, which deliberately clears old aids.
assert.equal(await evaluate("document.querySelector('#trace-assist-tools').hidden"),false);
await evaluate(`(() => {
  const section=document.querySelector('[data-panel-step="trace"]');
  if (section.classList.contains('is-collapsed')) section.querySelector('.section-heading').click();
})()`);
await evaluate("document.querySelector('#trace-assist-tools').open=true");
assert.equal(await evaluate("document.querySelector('#draw-trace-corridor').checkVisibility()"),true,
  "Pen must be visibly accessible before the first target pick");
await evaluate("document.querySelector('#draw-trace-corridor').click()");
await dragNaturalPoint(140,30,140,270);
assert.equal(await evaluate("document.querySelector('#clear-trace-corridor').disabled"),false);
await clickAtNaturalPoint('#pick-seed',140,50);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#clear-trace-corridor').disabled"),false,
  "the first target pick must preserve a deliberately prepared Pen corridor");
assert.equal(await evaluate("document.querySelector('#trace-corridor-status').textContent"),'Painted sections constrained · extension at stroke ends');
await clickAtNaturalPoint('#add-guide',140,180);
await waitForComputeIdle();
await clickAtNaturalPoint('#add-guide',140,240);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelectorAll('.guide-point').length"),3);
await evaluate("document.querySelector('#draw-trace-corridor').click()");
await dragNaturalPoint(140,30,140,270);
await waitForComputeIdle();
await evaluate(`(() => {
  const s=document.querySelector('#trace-corridor-mode'); s.value='strict'; s.dispatchEvent(new Event('change'));
})()`);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),true);
assert.equal(await evaluate("document.querySelector('#export-csv').disabled"),false);
const verticalGuideRows = await evaluate(`[...document.querySelectorAll('.guide-point')].map(row => [...row.querySelectorAll('input')].map(input=>Number(input.value)))`);
await evaluate(`(() => {
  const input=document.querySelector('#trace-point-count'); input.value='150'; input.dispatchEvent(new Event('change'));
})()`);
assert.deepEqual(await evaluate(`[...document.querySelectorAll('.guide-point')].map(row => [...row.querySelectorAll('input')].map(input=>Number(input.value)))`), verticalGuideRows);
await evaluate("document.querySelector('#export-density').value='200'");
const verticalCsv = await evaluate(`(async () => {
  let blob; const oldURL=URL.createObjectURL, oldClick=HTMLAnchorElement.prototype.click;
  URL.createObjectURL=b=>{blob=b; return 'blob:vertical-test';}; HTMLAnchorElement.prototype.click=()=>{};
  try { document.querySelector('#export-csv').click(); return blob ? await blob.text() : null; }
  finally { URL.createObjectURL=oldURL; HTMLAnchorElement.prototype.click=oldClick; }
})()`);
assert.ok(verticalCsv, "vertical export should produce a file");
const verticalExportRows = verticalCsv.trim().split('\n').slice(2).map(line=>line.split(',').map(Number));
assert.equal(verticalExportRows.length,200);
for (const guide of verticalGuideRows) assert.ok(verticalExportRows.some(p => Math.hypot(p[0]-guide[0],p[1]-guide[1])<1e-7),
  `CSV density resampling dropped vertical guide ${guide}`);
assert.ok(verticalExportRows.every(p => Math.abs(p[0]-(140-10)/280)<0.005));
await evaluate("document.querySelector('#save-series').click(); document.querySelector('[data-action=\"edit\"]').click()");
assert.equal(await evaluate("document.querySelector('#trace-corridor-mode').value"),'strict');
assert.deepEqual(await evaluate(`[...document.querySelectorAll('.guide-point')].map(row => [...row.querySelectorAll('input')].map(input=>Number(input.value)))`), verticalGuideRows);

// Both legacy and newer drafts must be revalidated with current Pen rules.
// An old traceStale:false flag is not proof that a path is still valid.
for (const legacy of [true, false]) {
await waitFor("document.querySelector('#autosave-status').textContent === 'Draft saved'");
await evaluate(`(async () => {
  const key=Object.keys(localStorage).find(key => key.startsWith('scidigitizer:draft:v1:')
    && JSON.parse(localStorage.getItem(key)).snapshot.sourceFingerprint.startsWith('300x300-'));
  if (!key) throw new Error('vertical draft is missing');
  const stored=JSON.parse(localStorage.getItem(key));
  if (${legacy}) {
    delete stored.snapshot.geometry.traceStale; delete stored.snapshot.geometry.traceError;
    delete stored.snapshot.controls['#trace-corridor-mode'];
  } else {stored.snapshot.geometry.traceStale=false;stored.snapshot.geometry.traceError=null;}
  stored.snapshot.geometry.traceOrientation='parametric';
  stored.snapshot.geometry.series=[]; stored.snapshot.geometry.editingSeriesId=null;
  stored.snapshot.geometry.path.find(p=>!p.anchor).x=260;
  localStorage.setItem(key,JSON.stringify(stored));
  window.verticalDraftBeforeOpen = {key, value:localStorage.getItem(key)};
  const blob=await new Promise(resolve=>document.querySelector('#plot-image-canvas').toBlob(resolve,'image/png'));
  const transfer=new DataTransfer(); transfer.items.add(new File([blob],'vertical-pen-smoke.png',{type:'image/png'}));
  const drop=new Event('drop',{bubbles:true,cancelable:true});
  Object.defineProperty(drop,'dataTransfer',{value:transfer}); document.dispatchEvent(drop);
})()`);
await waitFor("document.querySelector('#restore-draft').hidden === false");
await new Promise(resolve => setTimeout(resolve, 650));
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"), 0);
assert.equal(await evaluate("document.querySelectorAll('.guide-point').length"), 0);
assert.equal(await evaluate("document.querySelector('#metric-series').textContent"), '0');
assert.equal(await evaluate("document.querySelector('#x-value-1').value"), '');
assert.equal(await evaluate("document.querySelector('#trace-point-count').value"), '100');
assert.equal(await evaluate("document.querySelector('#restore-draft').textContent"), 'Restore draft');
assert.equal(await evaluate("localStorage.getItem(window.verticalDraftBeforeOpen.key) === window.verticalDraftBeforeOpen.value"), true);
await evaluate("document.querySelector('#restore-draft').click()");
await waitFor("document.querySelector('#trace-error').hidden === false");
assert.equal(await evaluate("document.querySelector('#trace-corridor-mode').value"),'strict');
assert.equal(await evaluate("document.querySelector('#export-csv').disabled"),true);
assert.equal(await evaluate("document.querySelectorAll('.data-point-row').length"),150);
assert.equal(await evaluate("[...document.querySelectorAll('.data-point-row')].some(row=>row.title.includes('pixel (260,'))"),true);
await evaluate("document.querySelector('#retry-trace').click()");
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),true);
assert.deepEqual(await evaluate(`[...document.querySelectorAll('.guide-point')].map(row => [...row.querySelectorAll('input')].map(input=>Number(input.value)))`), verticalGuideRows);
}

// A cut across the entire local corridor must not reopen as a blank gap
// between two separate strokes. Repainting the cut restores the route.
await evaluate("document.querySelector('#trace-corridor-mode').value='local'; document.querySelector('#trace-corridor-mode').dispatchEvent(new Event('change'))");
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),true,
  `the intact local corridor must trace before erasing: ${await evaluate("document.querySelector('#trace-error-message').textContent")}`);
const beforeErasedCut = await evaluate(`[...document.querySelectorAll('.data-point-row')].map(row => row.title)`);
await evaluate("document.querySelector('#erase-trace-corridor').click()");
await dragNaturalPoint(140,105,140,115);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),false,
  "a full-width eraser cut must not be traversed by local Pen extension");
assert.equal(await evaluate("document.querySelector('#export-csv').disabled"),true);
assert.deepEqual(await evaluate(`[...document.querySelectorAll('.data-point-row')].map(row => row.title)`),beforeErasedCut);
await evaluate("document.querySelector('#draw-trace-corridor').click()");
await dragNaturalPoint(140,105,140,115);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),true,
  `repainting an erased cut must restore the trace: ${await evaluate("document.querySelector('#trace-error').textContent")}`);
assert.equal(await evaluate("document.querySelector('#export-csv').disabled"),false);

// The actual Canvas raster (including antialiased round caps) once sent local
// dashed tracing to the solid-blue branch at 12 px and rejected it at 24 px.
// Exercise the mouse workflow in both Worker and file-bundle modes, not merely
// an idealized binary brush mask. Only the two ambiguous sections are painted.
const { prepareInclusionMask, inclusionMaskAllows, inclusionPathViolation } = await import("../src/core.js");
const localPenResults = [];
for (const penWidth of [12, 24]) {
  await command("Page.navigate", { url: appUrl });
  await waitFor("document.querySelector('#source-meta')?.textContent.includes('578 × 450')");
  await evaluate(`(() => {
    document.querySelector('#x-value-1').value='0'; document.querySelector('#x-value-2').value='8';
    document.querySelector('#y-value-1').value='7'; document.querySelector('#y-value-2').value='1';
    document.querySelector('#calibration-snap').checked=false;
  })()`);
  await clickAtNaturalPoint('#pick-x-1',75,324);
  await clickAtNaturalPoint('#pick-x-2',546,324);
  await clickAtNaturalPoint('#pick-y-1',75,31);
  await clickAtNaturalPoint('#pick-y-2',75,324);
  await evaluate(`(() => {
    const section=document.querySelector('[data-panel-step="trace"]');
    if(section.classList.contains('is-collapsed')) section.querySelector('.section-heading').click();
    document.querySelector('#trace-assist-tools').open=true;
    const scope=document.querySelector('#trace-corridor-mode'); scope.value='local'; scope.dispatchEvent(new Event('change'));
    document.querySelector('#target-style').value='dashed';
    const brush=document.querySelector('#trace-corridor-width'); brush.value=${penWidth}; brush.dispatchEvent(new Event('input'));
    document.querySelector('#draw-trace-corridor').click();
  })()`);
  await paintNaturalRoute([[95,147],[130,151],[160,166]]);
  await paintNaturalRoute([[211,197],[240,209],[260,225],[280,238],[320,265],[354,284]]);
  await clickAtNaturalPoint('#pick-seed',140,153.5);
  await waitForComputeIdle();
  for (const guide of [[240,209],[260,225]]) {
    await clickAtNaturalPoint('#add-guide',...guide);
    await waitForComputeIdle();
  }
  assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),true,
    `local Pen ${penWidth}px: ${await evaluate("document.querySelector('#trace-error-message').textContent")}`);
  assert.equal(await evaluate("document.querySelector('#export-csv').disabled"),false);
  const project = await evaluate(`(async () => {
    let blob; const oldCreate=URL.createObjectURL, oldRevoke=URL.revokeObjectURL, oldClick=HTMLAnchorElement.prototype.click;
    URL.createObjectURL=b=>{blob=b;return 'blob:local-pen-project';}; URL.revokeObjectURL=()=>{};
    HTMLAnchorElement.prototype.click=()=>{};
    try { document.querySelector('#export-project').click(); return blob ? JSON.parse(await blob.text()) : null; }
    finally { URL.createObjectURL=oldCreate; URL.revokeObjectURL=oldRevoke; HTMLAnchorElement.prototype.click=oldClick; }
  })()`);
  assert.ok(project);
  const curve = project.activeCurve;
  assert.equal(curve.traceStale,false);
  assert.equal(curve.path.length,100);
  assert.equal(curve.anchors.length,3);
  const span = Math.max(...curve.rawPath.map(p=>p.x))-Math.min(...curve.rawPath.map(p=>p.x));
  assert.ok(span>=450, `local Pen ${penWidth}px stopped prematurely: ${span}px`);
  const errors = [[90,141.5],[130,150],[170,168.5],[200,185],[240,209],[280,238],[340,277]].map(([x,y]) => {
    const nearest=curve.rawPath.reduce((a,b)=>Math.abs(a.x-x)<Math.abs(b.x-x)?a:b);
    return Math.abs(nearest.y-y);
  });
  assert.ok(Math.max(...errors)<=3, `local Pen ${penWidth}px switched blue branches: ${errors}`);
  for (const guide of curve.anchors) {
    assert.ok(curve.path.some(p=>p.anchorId===guide.anchorId && Math.hypot(p.x-guide.x,p.y-guide.y)<1e-7));
  }
  const paintedPixels = await evaluate(`(() => {
    const operations=${JSON.stringify(curve.traceCorridorOperations)};
    const canvas=document.createElement('canvas'); canvas.width=578; canvas.height=450;
    const ctx=canvas.getContext('2d'); ctx.strokeStyle=ctx.fillStyle='#fff'; ctx.lineCap=ctx.lineJoin='round';
    for (const op of operations) {
      ctx.globalCompositeOperation=op.mode==='erase'?'destination-out':'source-over'; ctx.lineWidth=op.width;
      ctx.beginPath();
      if(op.points.length===1) {ctx.arc(op.points[0].x,op.points[0].y,op.width/2,0,Math.PI*2);ctx.fill();}
      else {ctx.moveTo(op.points[0].x,op.points[0].y);for(const p of op.points.slice(1))ctx.lineTo(p.x,p.y);ctx.stroke();}
    }
    const rgba=ctx.getImageData(0,0,578,450).data;
    const indices=[];for(let i=0;i<578*450;i++)if(rgba[i*4+3]>=32)indices.push(i);
    return indices;
  })()`);
  const data = new Uint8Array(578*450);
  for (const index of paintedPixels) data[index]=1;
  const inclusionMask=prepareInclusionMask(data,578,450,'local');
  assert.ok(curve.path.every(p=>p.anchor||p.userGuided||inclusionMaskAllows(inclusionMask,578,p.x,p.y)));
  assert.equal(inclusionPathViolation(curve.rawPath, {
    inclusionMask, width:578, height:450, rect:project.plotRect,
  }),null, "the dense underlying route must obey Pen independently of display density");
  localPenResults.push({penWidth,span,maxReferenceError:Math.max(...errors),points:curve.path.length});
}
// Exercise automatic competitive guidance through actual UI actions with the
// manual constraint left off. Both endpoint guides are on visible target ink,
// so hidden-guide handling cannot accidentally mask a broken automatic rule.
await evaluate(`(async () => {
  const c=document.createElement('canvas');c.width=240;c.height=100;
  const ctx=c.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,240,100);
  ctx.strokeStyle='#111';ctx.lineWidth=1;ctx.strokeRect(5.5,5.5,229,89);
  ctx.fillStyle='rgb(220 30 40)';
  for(let x=6;x<234;x++) {
    if(x<112||x>188)ctx.fillRect(x,50,1,1);
    if(x>=60&&x<=200&&x%12<7)ctx.fillRect(x,65,1,1);
  }
  const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));
  const transfer=new DataTransfer();transfer.items.add(new File([blob],'same-color-guidance-smoke.png',{type:'image/png'}));
  const drop=new Event('drop',{bubbles:true,cancelable:true});Object.defineProperty(drop,'dataTransfer',{value:transfer});
  document.dispatchEvent(drop);
})()`);
await waitFor("document.querySelector('#workspace-title').textContent==='same-color-guidance-smoke.png'");
// The filename is set on decode; automatic plot detection runs in the next frame.
await waitFor("document.querySelector('#plot-status').textContent.includes('px')");
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#strict-guide').checked"),false);
await evaluate(`(() => {
  document.querySelector('#target-style').value='line';
  document.querySelector('#target-style').dispatchEvent(new Event('change'));
})()`);
await clickAtNaturalPoint('#pick-seed',50,50);
await waitForComputeIdle();
for(const x of [10,210]) {
  await clickAtNaturalPoint('#add-guide',x,50);
  await waitForComputeIdle();
}
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),true);
const automaticGuidanceProject=JSON.parse(await downloadText('#export-project'));
const automaticCurve=automaticGuidanceProject.activeCurve;
assert.equal(automaticCurve.traceStale,false);
assert.equal(automaticCurve.path.length,100);
assert.equal(automaticCurve.parameters.strictGuidance,false);
assert.ok(automaticCurve.anchors.every(guide=>!guide.occlusionGuide));
assert.ok(automaticCurve.rawPath.some(p=>p.automaticGuidance));
assert.ok(automaticCurve.path.some(p=>p.automaticGuidance));
assert.ok(automaticCurve.rawPath.every(p=>Math.abs(p.y-50)<0.35));
assert.ok(automaticCurve.rawPath.filter(p=>p.x>112&&p.x<188).every(p=>!p.observed));
for(const guide of automaticCurve.anchors) assert.ok(automaticCurve.path.some(p=>p.anchorId===guide.anchorId&&p.x===guide.x&&p.y===guide.y));
await evaluate("document.querySelector('[data-language=\"en\"]').click()");
assert.match(await evaluate("document.querySelector('#seed-status').textContent"),/same-color guidance strengthened locally/);
await evaluate("document.querySelector('[data-language=\"zh\"]').click()");
assert.match(await evaluate("document.querySelector('#seed-status').textContent"),/同色竞争已自动局部增强/);
assert.equal(await evaluate("document.querySelector('#strict-guide').checked"),false);
assert.deepEqual(consoleErrors, []);

// Actual point-cloud workflow: guides on the top row must not silently remove
// the other three measured y values at every x. Exercise Worker/file fallback,
// calibration and the real CSV/TXT handlers, not only the core extractor.
await evaluate(`(async () => {
  const c=document.createElement('canvas'); c.width=260; c.height=230;
  const ctx=c.getContext('2d'); ctx.fillStyle='#fff'; ctx.fillRect(0,0,260,230);
  ctx.strokeStyle='#111'; ctx.lineWidth=2; ctx.strokeRect(20,15,220,200);
  ctx.fillStyle='#1f77b4';
  for(let row=0;row<4;row++) for(let col=0;col<8;col++) {
    ctx.beginPath(); ctx.arc(35+col*26,45+row*46,3,0,Math.PI*2); ctx.fill();
  }
  const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));
  const transfer=new DataTransfer();transfer.items.add(new File([blob],'scatter-cloud-smoke.png',{type:'image/png'}));
  const drop=new Event('drop',{bubbles:true,cancelable:true});Object.defineProperty(drop,'dataTransfer',{value:transfer});
  document.dispatchEvent(drop);
})()`);
await waitFor("document.querySelector('#workspace-title').textContent==='scatter-cloud-smoke.png'");
await waitForComputeIdle();
await evaluate(`(() => {
  document.querySelector('#target-style').value='markers';
  document.querySelector('#target-style').dispatchEvent(new Event('change'));
  document.querySelector('#x-scale').value='linear';document.querySelector('#y-scale').value='linear';
  document.querySelector('#x-value-1').value='0';document.querySelector('#x-value-2').value='1';
  document.querySelector('#y-value-1').value='0';document.querySelector('#y-value-2').value='1';
  document.querySelector('#calibration-snap').checked=false;
})()`);
for(const [selector,x,y] of [['#pick-x-1',20,215],['#pick-x-2',240,215],['#pick-y-1',20,215],['#pick-y-2',20,15]]) {
  await clickAtNaturalPoint(selector,x,y);
}
await clickAtNaturalPoint('#pick-seed',35,45);
await waitForComputeIdle();
assert.equal(JSON.parse(await downloadText('#export-project')).activeCurve.path.length,32,
  "an explicit scatter choice needs one colour pick, not mandatory curve guides");
await clickAtNaturalPoint('#add-guide',217,45);
await waitForComputeIdle();
assert.equal(await evaluate("document.querySelector('#trace-error').hidden"),true);
const scatterProject=JSON.parse(await downloadText('#export-project'));
const scatterCurve=scatterProject.activeCurve;
assert.equal(scatterCurve.path.length,32,"scatter guides must not become an implicit narrow curve corridor");
assert.equal(scatterCurve.traceCorridorOperations.length,0);
assert.equal(scatterCurve.parameters.strictGuidance,false);
assert.ok(scatterCurve.path.every(point=>point.observed && point.marker));
await evaluate("document.querySelector('#trace-point-count').value=1000;document.querySelector('#trace-point-count').dispatchEvent(new Event('change'))");
assert.equal(JSON.parse(await downloadText('#export-project')).activeCurve.path.length,32,"do not invent 1000 scatter measurements");
for(const selector of ['#export-csv','#export-txt']) {
  const content=await downloadText(selector);
  assert.equal(content.trim().split('\n').length,34,`${selector}: preserve all measured rows`);
}
const scatterRows=(await downloadText('#export-csv')).trim().split('\n').slice(2).map(line=>line.split(',').map(Number));
assert.ok(scatterRows.every(row=>row.length===2 && row.every(Number.isFinite)));
const scatterColumns=new Map();
for(const [x,y] of scatterRows) {
  if(!scatterColumns.has(x))scatterColumns.set(x,new Set());
  scatterColumns.get(x).add(y);
}
assert.equal(scatterColumns.size,8);
assert.ok([...scatterColumns.values()].every(values=>values.size===4),"CSV must retain multiple y observations at the same x");
assert.deepEqual(consoleErrors, []);

// Recalibration must operate on the original pixel points, not on previously
// converted data. Saved curves remain independent until explicitly selected.
async function setCalibrationFields(fields, eventType = 'change') {
  await evaluate(`(() => {
    const fields=${JSON.stringify(fields)};
    for(const [selector,value] of Object.entries(fields)) document.querySelector(selector).value=value;
    document.querySelector(Object.keys(fields).at(-1)).dispatchEvent(new Event(${JSON.stringify(eventType)},{bubbles:true}));
  })()`);
}
async function calibrationCsvRows() {
  return (await downloadText('#export-csv')).trim().split('\n').slice(2).map(line=>line.split(',').map(Number));
}
function assertCoordinates(rows, expected, label) {
  assert.equal(rows.length, expected.length, label);
  rows.forEach((row,i)=>{
    assert.equal(row.length,expected[i].length,label);
    row.forEach((value,j)=>assert.ok(Math.abs(value-expected[i][j])<1e-8,
      `${label}: row ${i}, col ${j}: ${value} != ${expected[i][j]}`));
  });
}
const calibrationProject = async () => JSON.parse(await downloadText('#export-project'));
const calibrationPixelPath = (await calibrationProject()).activeCurve.path;
const shiftedRows = (offset) => scatterRows.map(([x,y])=>[10**(2*x), y+offset]);
await setCalibrationFields({'#y-value-1':10,'#y-value-2':11}, 'input');
assertCoordinates(await calibrationCsvRows(),scatterRows.map(([x,y])=>[x,y+10]),'live Y correction');
await setCalibrationFields({'#x-value-1':1,'#x-value-2':100,'#x-scale':'log'});
assertCoordinates(await calibrationCsvRows(),shiftedRows(10),'live log X correction');
assertCoordinates(await evaluate(`[...document.querySelectorAll('.data-point-row')].map(row=>[
  Number(row.querySelector('[data-coordinate="x"]').value),Number(row.querySelector('[data-coordinate="y"]').value)])`),
  shiftedRows(10),'coordinate table follows the corrected axes');
await clickAtNaturalPoint('#pick-y-2',20,25);
assertCoordinates(await calibrationCsvRows(),scatterRows.map(([x,y])=>[10**(2*x),10+y*200/190]),'reference pixel correction');
assert.deepEqual((await calibrationProject()).activeCurve.path,calibrationPixelPath,'recalibration never moves measured pixels');
await evaluate("document.querySelector('#undo-action').click()");
assertCoordinates(await calibrationCsvRows(),shiftedRows(10),'undo reference pixel correction');

await evaluate("document.querySelector('#save-series').click()");
const firstCalibratedSeries = (await calibrationProject()).series[0];
assert.equal(await evaluate("document.querySelector('#saved-calibration-panel').hidden"),false);
await setCalibrationFields({'#y-value-1':20,'#y-value-2':21});
assertCoordinates(await calibrationCsvRows(),shiftedRows(10),'new workspace calibration leaves saved data alone');
await evaluate("document.querySelector('#target-style').value='markers';document.querySelector('#target-style').dispatchEvent(new Event('change'))");
await clickAtNaturalPoint('#pick-seed',35,45);
await waitForComputeIdle();
await evaluate("document.querySelector('#save-series').click()");
const beforeCorrection = await calibrationProject();
assert.equal(beforeCorrection.series.length,2);
assert.equal(beforeCorrection.series[1].path.length,32);
await setCalibrationFields({'#y-value-1':30,'#y-value-2':31});
const combineRows = (firstOffset,secondOffset) => shiftedRows(firstOffset).map((row,i)=>[...row,...shiftedRows(secondOffset)[i]]);
assertCoordinates(await calibrationCsvRows(),combineRows(10,20),'saved overlay curves retain independent calibration');
await evaluate(`document.querySelector('#calibration-series-target').value=${JSON.stringify(`series:${firstCalibratedSeries.id}`)};
  document.querySelector('#apply-saved-calibration').click()`);
assertCoordinates(await calibrationCsvRows(),combineRows(30,20),'apply only to selected saved curve');
const afterCorrection = await calibrationProject();
assert.deepEqual(afterCorrection.series[1],beforeCorrection.series[1],'unselected series must be untouched');
const withoutCalibration = ({calibration,...rest}) => rest;
assert.deepEqual(withoutCalibration(afterCorrection.series[0]),withoutCalibration(beforeCorrection.series[0]),
  'only calibration changes: preserve points, guides, Pen, labels and tracing parameters');
await evaluate("document.querySelector('#undo-action').click()");
assertCoordinates(await calibrationCsvRows(),combineRows(10,20),'undo saved correction');
await evaluate("document.querySelector('#redo-action').click()");
assertCoordinates(await calibrationCsvRows(),combineRows(30,20),'redo saved correction');

// Editing and then correcting a saved curve must also use the live axes in
// exports before Save. Applying calibration is explicit and survives Cancel.
await evaluate("document.querySelector('[data-action=\"edit\"]').click()");
assert.equal(await evaluate("document.querySelector('#calibration-series-target').value"),`series:${firstCalibratedSeries.id}`);
await setCalibrationFields({'#y-value-1':40,'#y-value-2':41});
assertCoordinates(await calibrationCsvRows(),combineRows(40,20),'live saved-curve edit correction');
await evaluate("document.querySelector('#apply-saved-calibration').click();document.querySelector('[data-action=\"edit\"]').click()");
assertCoordinates(await calibrationCsvRows(),combineRows(40,20),'explicit saved correction survives leaving edit mode');
assert.equal(await evaluate("document.querySelector('#y-value-1').value"),'30','restore the independent workspace calibration');

await setCalibrationFields({'#y-value-2':30});
assert.equal(await evaluate("document.querySelector('#apply-saved-calibration').disabled"),true,'reject equal calibration endpoints');
await evaluate("document.querySelector('#apply-saved-calibration').click()");
assertCoordinates(await calibrationCsvRows(),combineRows(40,20),'invalid correction cannot corrupt saved coordinates');
await setCalibrationFields({'#y-value-2':31});
await evaluate("document.querySelector('#calibration-series-target').value='all';document.querySelector('#apply-saved-calibration').click()");
assertCoordinates(await calibrationCsvRows(),combineRows(30,30),'explicit apply to all saved curves');
await evaluate("document.querySelector('#undo-action').click()");
assertCoordinates(await calibrationCsvRows(),combineRows(40,20),'undo all preserves the previous independent axes');
await evaluate("document.querySelector('#redo-action').click()");
assertCoordinates(await calibrationCsvRows(),combineRows(30,30),'redo all');
const correctedProject = await calibrationProject();
await setCalibrationFields({'#y-value-1':0,'#y-value-2':1});
await evaluate(`(() => {
  const transfer=new DataTransfer();
  transfer.items.add(new File([${JSON.stringify(JSON.stringify(correctedProject))}],'recalibrated.json',{type:'application/json'}));
  const input=document.querySelector('#project-upload');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
})()`);
await waitFor("document.querySelector('#y-value-1').value==='30'");
assertCoordinates(await calibrationCsvRows(),combineRows(30,30),'project round-trip retains recalibrated exports');
assert.deepEqual((await calibrationProject()).series.map(series=>series.calibration),correctedProject.series.map(series=>series.calibration));
await evaluate("document.querySelector('[data-language=\"en\"]').click()");
assert.equal(await evaluate("document.querySelector('#calibration-series-target option[value=\"all\"]').textContent"),'All saved curves');
assert.equal(await evaluate("document.querySelector('#apply-saved-calibration').textContent"),'Apply current calibration');
await evaluate("document.querySelector('[data-language=\"zh\"]').click()");
assert.equal(await evaluate("document.querySelector('#calibration-series-target option[value=\"all\"]').textContent"),'全部已存曲线');
assert.deepEqual(consoleErrors, []);

// Manual picking uses the same editor/exports, but has neither a sampled
// colour nor a seed. Start from a calibrated project on the current raster.
async function loadPickProject(project) {
  await evaluate(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(JSON.stringify(project))}], "picks.json", {type:"application/json"}));
    const input = document.querySelector("#project-upload");
    input.files = transfer.files; input.dispatchEvent(new Event("change", {bubbles:true}));
  })()`);
}
const setPicking = mode => evaluate(`(() => {
  const select = document.querySelector("#extraction-mode");
  if (select.disabled) throw Error("Extraction mode is locked");
  select.value = ${JSON.stringify(mode)}; select.dispatchEvent(new Event("change"));
})()`);
await loadPickProject({...scatterProject, activeCurve:null, series:[], exportSettings:{csvDensity:"500"}});
await waitFor("document.querySelectorAll('.series-item').length === 0 && !document.querySelector('#extraction-mode').disabled");
assert.equal(await evaluate("document.querySelector('#extraction-mode').value"), "auto");
await evaluate("document.querySelector('#pick-seed').click()"); // armed, but no seed yet
await setPicking("manual");
assert.equal(await evaluate("document.querySelector('#trace-primary-action').hidden && document.querySelector('#trace-assist-tools').hidden"), true);
await clickNaturalPoint(5, 5); // outside ROI
const clicks = [[155,80],[85,95],[85,125]];
for (const point of clicks) await clickNaturalPoint(...point);
await waitForComputeIdle();
const picked = (await calibrationProject()).activeCurve;
assert.equal(picked.parameters.extractionMode, "manual");
assert.equal(picked.seedColor, null);
assert.equal(picked.seed, null);
assert.deepEqual(picked.anchors, []);
assert.deepEqual(picked.rawPath, []);
assert.ok(picked.path.every(p => p.origin === "manual" && !p.anchor));
assertCoordinates(picked.path.map(p=>[p.x,p.y]), clicks, "manual click order including repeated X");
for (const selector of ["#export-csv", "#export-txt"]) {
  const rows = (await downloadText(selector)).trim().split("\n").slice(2)
    .map(line => line.split(selector.endsWith("csv") ? "," : "\t").map(Number));
  assertCoordinates(rows, clicks.map(([x,y])=>[(x-20)/220,(215-y)/200]), selector);
}
await pressArrow("ArrowRight", {shift:true});
assert.ok(Math.abs((await calibrationProject()).activeCurve.path[2].x - 85.1) < 1e-8);
await evaluate("document.querySelector('.data-point-row .point-delete-button').click()");
assert.equal((await calibrationProject()).activeCurve.path.length,2);
await evaluate("document.querySelector('#undo-action').click()");
const beforeSavePicks = (await calibrationProject()).activeCurve.path;
assert.equal(beforeSavePicks.length,3);
await evaluate("document.querySelector('#save-series').click()");
await setPicking("auto");
const mixedProject = await calibrationProject();
assert.equal(mixedProject.series[0].parameters.extractionMode,"manual");
assert.deepEqual(mixedProject.series[0].path, beforeSavePicks);
// Make a second curve automatically on the same raster. The density control
// applies to that series, never to the manual series next to it in the file.
await evaluate("document.querySelector('#target-style').value='markers'; document.querySelector('#target-style').dispatchEvent(new Event('change'))");
await clickAtNaturalPoint("#pick-seed",35,45);
await waitForComputeIdle();
const combined = (await downloadText("#export-csv")).trimEnd().split("\n").slice(2).map(row=>row.split(","));
assert.equal(combined.length,32);
assert.ok(combined.slice(0,3).every(row => row.length === 4 && row.every(cell => cell !== "")));
assert.ok(combined.slice(3).every(row => row[0] === "" && row[1] === "" && row[2] !== "" && row[3] !== ""));
await evaluate("document.querySelector('#clear-curve').click()");
await evaluate("document.querySelector('[data-action=edit]').click()");
assert.equal(await evaluate("document.querySelector('#extraction-mode').value"),"manual");
assert.equal((await calibrationProject()).activeCurve.seed,null);
const edited = await calibrationProject();
await evaluate("document.querySelector('[data-action=edit]').click()");
await loadPickProject(edited);
await waitFor("document.querySelectorAll('.data-point-row').length === 3");
assert.equal(await evaluate("document.querySelector('#extraction-mode').value"),"manual");
assert.deepEqual((await calibrationProject()).activeCurve.path, beforeSavePicks);
assert.equal((await calibrationCsvRows()).length,3);
console.log("Manual picking passed: one click per point, editing, calibration, CSV/TXT and project round-trip.");

// Optional reproduction against the reported XRD screenshot. The image stays
// local and is not a repository asset. Default CI covers the geometry in the
// deterministic compute tests; local runs can also exercise real UI guides.
let xrdResult = null;
if (process.env.SCIDIGITIZER_XRD_IMAGE) {
  const encodedImage = readFileSync(process.env.SCIDIGITIZER_XRD_IMAGE).toString('base64');
  await evaluate(`(() => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(encodedImage)}), c => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'reported-xrd.png', { type: 'image/png' }));
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: transfer });
    document.dispatchEvent(drop);
  })()`);
  await waitFor("document.querySelector('#workspace-title').textContent === 'reported-xrd.png'");
  await waitForComputeIdle();
  assert.equal(await evaluate("document.querySelector('#plot-canvas').width"), 1858);
  assert.equal(await evaluate("document.querySelector('#plot-canvas').height"), 1477);
  await evaluate("document.querySelector('#target-style').value = 'line'; document.querySelector('#target-style').dispatchEvent(new Event('change'))");
  await clickAtNaturalPoint('#pick-seed', 620, 1087);
  await waitForComputeIdle();
  for (const guide of [[440,1219], [713,607], [738,353], [1030,878], [1720,742]]) {
    await clickAtNaturalPoint('#add-guide', ...guide);
    await waitForComputeIdle();
    assert.equal(await evaluate("document.querySelector('#trace-error').hidden"), true,
      `XRD guide ${guide}: ${await evaluate("document.querySelector('#trace-error-message').textContent")}`);
  }
  const project = JSON.parse(await downloadText('#export-project'));
  const curve = project.activeCurve;
  assert.equal(curve.traceStale, false);
  assert.equal(curve.parameters.resolvedOrientation, 'horizontal');
  assert.equal(curve.traceCorridorOperations.length, 0);
  assert.equal(curve.path.length, 100);
  assert.equal(curve.anchors.length, 6);
  assert.ok(Math.max(...curve.rawPath.map(p => p.x)) - Math.min(...curve.rawPath.map(p => p.x)) >= 1400);
  for (const guide of curve.anchors) assert.ok(curve.path.some(p => p.anchorId === guide.anchorId
    && p.x === guide.x && p.y === guide.y));
  xrdResult = { points: curve.path.length, guides: curve.anchors.length, orientation: curve.parameters.resolvedOrientation,
    rawPoints: curve.rawPath.length, penStrokes: curve.traceCorridorOperations.length };
  assert.deepEqual(consoleErrors, []);
}

// Optional original screenshot; no third-party pixels are bundled or uploaded.
if (process.env.SCIDIGITIZER_STEEP_WELL_IMAGE) {
  const encoded = readFileSync(process.env.SCIDIGITIZER_STEEP_WELL_IMAGE).toString("base64");
  await evaluate(`(() => {
    const bytes=Uint8Array.from(atob(${JSON.stringify(encoded)}), c=>c.charCodeAt(0));
    const transfer=new DataTransfer(); transfer.items.add(new File([bytes],"steep-well.png",{type:"image/png"}));
    const drop=new Event("drop",{bubbles:true,cancelable:true});
    Object.defineProperty(drop,"dataTransfer",{value:transfer}); document.dispatchEvent(drop);
  })()`);
  await waitFor("document.querySelector('#workspace-title').textContent === 'steep-well.png'");
  await waitForComputeIdle();
  for (const click of [[355,130],[366,779],[470,366],[700,402]]) {
    await clickAtNaturalPoint("#pick-seed", ...click);
    await waitForComputeIdle();
    const project = JSON.parse(await downloadText("#export-project"));
    const curve = project.activeCurve;
    assert.ok(project.plotRect.top < 30 && project.plotRect.bottom >= 798);
    assert.equal(curve.traceStale,false);
    assert.equal(curve.path.length,100);
    assert.equal(curve.anchors.length,1);
    assert.equal(curve.traceCorridorOperations.length,0);
    assert.equal(curve.parameters.resolvedOrientation,"parametric");
    assert.ok(curve.path.some(p=>p.x<362 && p.y<=35));
    assert.ok(curve.path.some(p=>p.x<374 && p.y>=777));
    assert.ok(curve.path.some(p=>p.x>=1138 && Math.abs(p.y-407)<3));
    assert.ok(!curve.path.some(p=>p.x>550 && p.y<300), "must not trace the legend");
    // Check both sides at the same Y, not merely the path's bounding box.
    // These are visible raster landmarks, not the author's numerical data.
    for (const [x, y] of [[355,100],[359,600],[383,600],[405,435],[470,366],[700,402],[1080,407]]) {
      const distances = curve.path.slice(1).map((b, i) => {
        const a = curve.path[i], dx = b.x - a.x, dy = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((x-a.x)*dx+(y-a.y)*dy)/(dx*dx+dy*dy || 1)));
        return Math.hypot(x-a.x-t*dx, y-a.y-t*dy);
      });
      assert.ok(Math.min(...distances) < 4, `lost visible stroke near ${x},${y} after click ${click}`);
    }
    const hidden = curve.rawPath.filter(p => p.x < 430 && p.y >= 409 && p.y <= 414);
    assert.ok(hidden.length && hidden.every(p => !p.observed), "covered pixels are not observations");
  }
  assert.deepEqual(consoleErrors, []);
  console.log("Steep-well screenshot: four single clicks retained the wall, minimum and tail.");
}

process.stdout.write(`${JSON.stringify({ beforeSave, afterSave, localPenResults, bluePenResults, lateBluePenResults, fullRedPenResults, automaticGuidance: {
  points: automaticCurve.path.length, guides: automaticCurve.anchors.length,
  enhancedRawPoints: automaticCurve.rawPath.filter(p=>p.automaticGuidance).length,
  manualConstraint: automaticCurve.parameters.strictGuidance,
}, scatter: { points: scatterCurve.path.length, columns: scatterColumns.size, perColumn: 4 },
recalibration: { savedCurves: correctedProject.series.length, pointsPerCurve: 32,
  active: true, selected: true, all: true, undoRedo: true, projectRoundTrip: true }, xrdResult, consoleErrors }, null, 2)}\n`);
socket.close();
