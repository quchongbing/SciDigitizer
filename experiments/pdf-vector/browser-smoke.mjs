import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { circleCenters, holes, mainCrop, regressionPdf, projectFixturePdf, vectorLegendBox } from "./fixture-pdf.mjs";

const fig9 = process.argv.includes("--fig9");
const fig10 = process.argv.includes("--fig10");
const beth = process.argv.includes("--beth");
const generated = process.argv.includes("--generated");
const args = process.argv.slice(2).filter(arg=>!["--fig9","--fig10","--beth","--generated"].includes(arg));
let [input] = args;
const screenshot=generated ? args[0] : args[1];
if (!generated && !input) throw new Error("Usage: npm run test:browser -- --generated [screenshot.png] or [--fig9 | --fig10 | --beth] /path/to/paper.pdf [screenshot.png]");
// Exercise the same local entry as the user.
// An explicit loopback URL also lets us check the actual npm run serve process.
async function localWorkbench() {
  if (process.env.SCIDIGITIZER_TEST_URL) {
    const url=new URL(process.env.SCIDIGITIZER_TEST_URL);
    const local=url.protocol==="http:" && ["localhost","127.0.0.1"].includes(url.hostname);
    const published=url.origin==="https://quchongbing.github.io" && url.pathname==="/SciDigitizer/";
    if (!local && !published) throw new Error("Use a loopback address or the official SciDigitizer Pages URL.");
    return {url:url.href,close:()=>{}};
  }
  const child=spawn(process.env.PYTHON || (process.platform==="win32" ? "python" : "python3"),
    [fileURLToPath(new URL("../../tools/serve.py",import.meta.url))], {
      env:{...process.env,SCIDIGITIZER_PORT:"0",SCIDIGITIZER_HOST:"127.0.0.1",PYTHONIOENCODING:"utf-8"},
      stdio:["ignore","pipe","pipe"],
    });
  let why="";
  child.stderr.on("data",chunk=>{why=(why+chunk).slice(-2000);});
  const close=()=>child.kill();
  try {
    const url=await new Promise((ok,fail)=>{
      const lines=createInterface({input:child.stdout});
      lines.on("line",line=>{const match=line.match(/http:\/\/localhost:(\d+)\//); if(match) ok("http://127.0.0.1:"+match[1]+"/");});
      child.once("error",fail); child.once("exit",()=>fail(new Error("Local server stopped: "+why)));
    });
    return {url,close};
  } catch (error) { close(); throw error; }
}
const { close:closeServer, url } = await localWorkbench();
const profile = await mkdtemp(join(tmpdir(),"scidigitizer-pdf-smoke-"));
const downloads = join(profile,"downloads");
let chrome, closed, socket;
const failures = [], externalRequests = [], networkFailures = [];

async function until(get,label,timeout=12000) {
  const stop = Date.now()+timeout;
  while (Date.now()<stop) {
    const value = await get();
    if (value) return value;
    await wait(60);
  }
  throw new Error("Timed out: "+label);
}

function scannedPdf() {
  const stream = (data,kind="") => `<< /Length ${data.length} ${kind} >>\nstream\n${data}\nendstream`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>",
    stream("q 100 0 0 100 0 0 cm /Im0 Do Q"),
    stream("ffffffff000000ff>", "/Type /XObject /Subtype /Image /Width 2 /Height 2 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /ASCIIHexDecode")];
  let pdf = "%PDF-1.4\n";
  const pointers = objects.map((object,i) => {
    const length = pdf.length; pdf += `${i+1} 0 obj\n${object}\nendobj\n`; return length;
  });
  return pdf+`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`+
    pointers.map(p => String(p).padStart(10,"0")+" 00000 n \n").join("")+
    `trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

try {
  await mkdir(downloads);
  if (generated) {
    input=join(profile,"generated-regressions.pdf");
    await writeFile(input,regressionPdf(),{flag:"wx"});
  }
  chrome = spawn(process.env.CHROME_BIN ?? "google-chrome",[
    "--headless=new","--no-first-run","--no-default-browser-check","--disable-background-networking",
    "--disable-component-update","--disable-dev-shm-usage","--remote-debugging-port=0",
    "--window-size=1440,1000",`--user-data-dir=${profile}`,"about:blank",
  ],{stdio:["ignore","ignore","pipe"]});
  let stderr = "";
  chrome.stderr.on("data",part => { stderr = (stderr+part).slice(-4400); });
  closed = new Promise(done => chrome.once("close",done));
  const port = (await until(async () => {
    if (chrome.exitCode !== null) throw new Error(stderr);
    return readFile(join(profile,"DevToolsActivePort"),"utf8").catch(() => "");
  },"Chrome debugging port")).split("\n")[0];
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(pages.find(p => p.type === "page").webSocketDebuggerUrl);
  const pending = new Map();
  let sequence = 0, chooser;
  socket.addEventListener("message",event => {
    const data = JSON.parse(event.data);
    const task = pending.get(data.id);
    if (task) { pending.delete(data.id); task(data); }
    if (data.method === "Runtime.exceptionThrown") failures.push(data.params.exceptionDetails.text);
    if (data.method === "Network.loadingFailed") networkFailures.push(data.params.errorText);
    if (data.method === "Network.responseReceived" && data.params.response.status >= 400) networkFailures.push([
      data.params.response.status,data.params.response.url,
    ]);
    if (data.method === "Page.fileChooserOpened") chooser = data.params;
    if (data.method === "Network.requestWillBeSent") {
      const target = new URL(data.params.request.url);
      if (/^https?:$/.test(target.protocol) && target.origin !== new URL(url).origin) externalRequests.push(target.origin);
    }
  });
  await new Promise((done,fail) => {
    socket.addEventListener("open",done,{once:true});
    socket.addEventListener("error",fail,{once:true});
  });
  const send = (method,params={}) => Promise.race([
    new Promise((done,fail) => {
      const id = ++sequence; pending.set(id,r => r.error ? fail(new Error(r.error.message)) : done(r.result));
      socket.send(JSON.stringify({id,method,params}));
    }),
    wait(12000,null,{ref:false}).then(() => { throw new Error("DevTools timeout: "+method); }),
  ]);
  async function evaluate(expression) {
    const result = await send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  const inPdf = expression => evaluate(`(document => (${expression}))(document.querySelector("#experimental-pdf-view").contentDocument)`);
  const when = (expr,label) => until(() => inPdf(expr),label,new URL(url).protocol==="https:" ? 50000 : 12000);
  const $ = id => `document.getElementById(${JSON.stringify(id)})`;
  const click = id => inPdf(`${$(id)}.click()`);
  async function setLanguage(language) {
    await evaluate(`document.querySelector('[data-language="${language}"]').click()`);
    await when(`document.documentElement.lang === "${language === "zh" ? "zh-CN" : "en"}"`,"PDF language changed");
  }
  const lens = () => inPdf(`({
    page:${$("magnifier-position")}.textContent,
    values:Object.fromEntries([...document.querySelectorAll("#magnifier-data [data-coordinate]:not([hidden])")].map(row=>
      [row.dataset.coordinate,Number(row.querySelector("dd").textContent)])),
  })`);
  const inputValue = (id,value,event) => inPdf(
    `(() => { ${$(id)}.value=${JSON.stringify(value)}; ${$(id)}.dispatchEvent(new document.defaultView.Event(${JSON.stringify(event)},{bubbles:true})); })()`);
  const named = () => inPdf('[...document.querySelectorAll("#curve-names input")].map(e=>[e.dataset.nameColor,e.value])');
  async function setCurveNames(names) {
    await inPdf(`(() => {
      const names=${JSON.stringify(names)};
      for (const input of document.querySelectorAll("#curve-names input")) {
        input.value = names[input.dataset.nameColor];
        input.dispatchEvent(new document.defaultView.Event("input",{bubbles:true}));
      }
    })()`);
  }
  const mouse = (type,[x,y],buttons) => send("Input.dispatchMouseEvent",{type,x,y,buttons,
    ...(type !== "mouseMoved" ? {button:"left",clickCount:1} : {})});
  const tap = async (key,modifiers=0) => {
    for (const type of ["keyDown","keyUp"]) await send("Input.dispatchKeyEvent",{type,key,code:key,modifiers});
  };
  const markerPosition = selector => inPdf(`(() => {
    const node=document.querySelector(${JSON.stringify(selector)});
    const m=node?.transform.baseVal.getItem(0).matrix;
    return m ? [m.e,m.f] : null;
  })()`);
  function assertMoved(before,after,dx,dy) {
    assert.ok(Math.abs(after[0]-before[0]-dx)<.00001 && Math.abs(after[1]-before[1]-dy)<.00001,
      `Expected movement ${dx}, ${dy}, got ${before} -> ${after}`);
  }
  async function pagePoint(x,y) {
    return inPdf(`(() => {
      const el=${$("overlay")}, box=el.getBoundingClientRect(), view=el.viewBox.baseVal;
      const frame=document.defaultView.frameElement.getBoundingClientRect();
      return [frame.left+box.left+${x}*box.width/view.width,frame.top+box.top+${y}*box.height/view.height];
    })()`);
  }
  async function load(file,selector="#workbench-file") {
    const {root} = await send("DOM.getDocument");
    const {nodeId} = await send("DOM.querySelector",{nodeId:root.nodeId,selector});
    await send("DOM.setFileInputFiles",{nodeId,files:[resolve(file)]});
  }
  async function pickFile(buttonSelector,file,inFrame=false) {
    chooser=null;
    await send("Page.setInterceptFileChooserDialog",{enabled:true});
    try {
      const [x,y]=await evaluate(`(() => {
        const frame=${inFrame} ? document.querySelector("#experimental-pdf-view") : null;
        const b=(frame?.contentDocument ?? document).querySelector(${JSON.stringify(buttonSelector)});
        b.scrollIntoView({block:"nearest"});
        const r=b.getBoundingClientRect(), offset=frame?.getBoundingClientRect();
        return [(offset?.left ?? 0)+r.left+r.width/2,(offset?.top ?? 0)+r.top+r.height/2];
      })()`);
      await mouse("mousePressed",[x,y],1); await mouse("mouseReleased",[x,y],0);
      const dialog=await until(()=>chooser,"landing button opens the native picker");
      await send("DOM.setFileInputFiles",{backendNodeId:dialog.backendNodeId,files:[resolve(file)]});
    } finally { await send("Page.setInterceptFileChooserDialog",{enabled:false}); }
  }
  async function dropFile(file,{inFrame = false,expectPdf = true} = {}) {
    const x = 620, y = 230;
    const data = {items:[],files:[resolve(file)],dragOperationsMask:1};
    await send("Input.dispatchDragEvent",{type:"dragEnter",x,y,data});
    await send("Input.dispatchDragEvent",{type:"dragOver",x,y,data});
    const preview = '(!document.querySelector(".experimental-pdf-drop").hidden || !!document.querySelector("#image-drop-overlay:not([hidden])"))';
    await until(() => inFrame ? inPdf(preview) : evaluate(preview),"file drop hint");
    await send("Input.dispatchDragEvent",{type:"drop",x,y,data});
    if (expectPdf) {
      await until(() => evaluate('!document.querySelector("#experimental-pdf-view").hidden'),"PDF drop switched to the PDF workspace");
    }
  }
  const saved = async (extension,except=null,suffix=extension) => until(async () => {
    const files = (await readdir(downloads)).filter(name => extname(name) === extension && name.endsWith(suffix));
    for (const name of files) {
      const data = await readFile(join(downloads,name),"utf8");
      if (data !== except) return data;
    }
    return null;
  },"downloaded "+extension);

  await send("Page.enable"); await send("Runtime.enable"); await send("Network.enable");
  await send("Browser.setDownloadBehavior",{behavior:"allow",downloadPath:downloads});
  await send("Page.navigate",{url});
  await until(() => evaluate('!!document.getElementById("workbench-file")'),"workbench startup");
  if (generated) {
    await until(()=>evaluate('document.querySelector("#source-meta").textContent.includes("578 × 450")'),"sample decoded");
    const sampleSize=()=>evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const scroller=document.querySelector("#canvas-scroller"),canvas=document.querySelector("#plot-image-canvas");
      resolve({width:canvas.getBoundingClientRect().width,available:scroller.clientWidth,height:scroller.clientHeight,zoom:document.querySelector("#zoom-output").value});
    })))`);
    await evaluate('document.querySelector("#workbench-demo").click()');
    const revealed=await sampleSize();
    console.log("Visible sample:",revealed);
    const expected=Math.min(2,(revealed.available-70)/578,(revealed.height-70)/450);
    assert.ok(Math.abs(revealed.width/578-expected)<.011 && expected>1,"image fits the measured viewport on reveal");
    await evaluate('(()=>{const z=document.querySelector("#zoom-range");z.value=85;z.dispatchEvent(new Event("input"));})()');
    await evaluate('document.querySelector("#experimental-pdf-mode").click();document.querySelector("#workbench-demo").click()');
    assert.equal((await sampleSize()).zoom,"85%","manual zoom survives a workspace switch");
    await evaluate('document.querySelector("#zoom-fit").click();document.querySelector("#experimental-pdf-mode").click()');
  }
  const importLayout=await evaluate(`(() => {
    const more=document.querySelector(".experimental-import-more");
    const image=document.querySelector("#image-upload").closest("label");
    const open=document.querySelector(".experimental-import-primary button");
    return {onePicker:image.hidden && !!open,open:more.open,
      sampleInside:more.contains(document.querySelector("#sample-select")),
      projectInside:more.contains(document.querySelector("#project-upload"))};
  })()`);
  assert.deepEqual(importLayout,{onePicker:true,open:false,sampleInside:true,projectInside:true});
  assert.ok(await evaluate('document.querySelector("#pdf-home-import").getClientRects().length && document.querySelector("main.app-shell").hidden && document.querySelector(".experimental-mode-switch").hidden'));
  await evaluate(`document.querySelector('[data-language="${beth ? "en" : "zh"}"]').click()`);
  assert.equal(await evaluate('document.querySelector("#pdf-home-import").textContent'),beth ? "Open file" : "打开文件");
  if ((beth || generated) && screenshot) {
    const png = await send("Page.captureScreenshot",{format:"png"});
    await writeFile(screenshot.replace(/\.png$/i,"")+"-import.png",Buffer.from(png.data,"base64"),{flag:"wx"});
  }
  if (generated) {
    const png=join(profile,"local-import.png"), dropped=join(profile,"drop-first.png");
    const imageBytes=await readFile(new URL("../../images/fig1.png",import.meta.url));
    await Promise.all([png,dropped].map(path=>writeFile(path,imageBytes)));
    const fake=join(profile,"not-a-real.pdf"); await writeFile(fake,"ordinary text");
    await pickFile("#pdf-home-import",fake);
    await until(()=>evaluate('!document.querySelector(".workbench-import-error").hidden && !document.querySelector("#pdf-import-home").hidden'),"unsupported content does not leave landing");
    await dropFile(dropped,{expectPdf:false});
    await until(()=>evaluate('!document.querySelector("main.app-shell").hidden && document.querySelector("#workspace-title").textContent==="drop-first.png"'),"image drop on neutral home");
    const imagePoint = async (x,y) => {
      const position = await evaluate(`(() => {
        const el=document.querySelector("#plot-canvas"), r=el.getBoundingClientRect();
        return [r.left+${x}*r.width/el.width,r.top+${y}*r.height/el.height];
      })()`);
      await mouse("mousePressed",position,1); await mouse("mouseReleased",position,0);
    };
    await evaluate(`(() => {
      for (const [id,value] of [["x-value-1",0],["x-value-2",8],["y-value-1",7],["y-value-2",1],
        ["x-label","k"],["y-label","W"],["series-label","Image acceptance"]]) {
        const field=document.getElementById(id);
        field.value=value;
        field.dispatchEvent(new Event("input",{bubbles:true}));
      }
    })()`);
    for (const [id,x,y] of [["pick-x-1",75,324],["pick-x-2",546,324],["pick-y-1",75,31],["pick-y-2",75,324]]) {
      await evaluate(`document.getElementById("${id}").click()`);
      await imagePoint(x,y);
    }
    await evaluate(`(() => {
      const field=document.getElementById("extraction-mode");
      field.value="manual"; field.dispatchEvent(new Event("change",{bubbles:true}));
    })()`);
    await imagePoint(220,280);
    await imagePoint(340,200);
    assert.ok(await evaluate('!document.querySelector("#export-csv").disabled'),"image points can be exported");
    await evaluate('document.querySelector("#export-csv").click()');
    const imageCsv = await saved(".csv");
    const imageRows = imageCsv.replace(/^\uFEFF/,"").trimEnd().split(/\r?\n/);
    assert.deepEqual(imageRows.slice(0,2),["Image acceptance,","k,W"]);
    assert.equal(imageRows.length,4);
    assert.ok(imageRows.slice(2).every(row => row.split(",").length===2 && row.split(",").every(cell=>cell && Number.isFinite(Number(cell)))));
    const imageFile = (await readdir(downloads)).find(name => name.endsWith(".csv"));
    await unlink(join(downloads,imageFile));
    console.log("Chrome: downloaded and verified calibrated image CSV from the dropped PNG.");
    await evaluate('document.querySelector("#experimental-pdf-mode").click()');
    await pickFile("#pdf-home-import",png);
    await until(()=>evaluate('document.querySelector("#source-meta").textContent.includes("local-import.png") && document.querySelector("#plot-image-canvas").width===578'),"PNG loaded through the image picker");
    assert.ok(await evaluate('!document.querySelector("main.app-shell").hidden'));
    await evaluate('document.querySelector(".experimental-import-more > summary").click()');
    assert.ok(await evaluate('document.querySelector("#sample-select").getClientRects().length && document.querySelector("#project-upload").getClientRects().length'));
    await evaluate('document.querySelector(".experimental-import-more > summary").click()');
    await evaluate('document.querySelector("#experimental-pdf-mode").click()');
    assert.equal(await evaluate('performance.getEntriesByType("resource").some(r=>/pdfjs-dist|pdf-runtime/.test(r.name))'),false);
  }
  assert.equal(await evaluate('document.querySelector("#experimental-pdf-view").hasAttribute("src")'),false,
    "PDF workbench is not loaded by ordinary image mode");
  if (fig9 || fig10 || beth || generated) await pickFile("#pdf-home-import",input);
  else await dropFile(input);
  await until(() => evaluate('!!document.querySelector("#experimental-pdf-view").contentDocument?.getElementById("pick-x1")'),"PDF workspace startup");
  if (beth) {
    await when(`${$("status")}.textContent.includes("Page 1 loaded")`,"PDF starts in English");
    assert.equal(await inPdf(`${$("crop")}.textContent`),"Select subplot");
    await setLanguage("zh");
  }
  const firstPdfStart=Date.now();
  try { await when(`${$("status")}.textContent.includes("第 1 页已加载")`,"paper page 1"); }
  catch(error) {
    console.error("PDF page state:",await inPdf(`({status:${$("status")}.textContent,
      filename:${$("filename")}.textContent,language:document.documentElement.lang,url:document.URL})`));
    console.error({failures,networkFailures});
    throw error;
  }
  console.log("First PDF page ready after",Date.now()-firstPdfStart,"ms",await inPdf(`document.defaultView.performance.getEntriesByType("resource").map(r=>[r.name.split("/").at(-1),Math.round(r.duration),r.transferSize])`));
  if (generated) {
    await evaluate('document.querySelector("#experimental-image-mode").click()');
    assert.ok(await evaluate('document.querySelector("#source-meta").textContent.includes("local-import.png") && document.querySelector("#experimental-pdf-view").hidden'));
    await evaluate('document.querySelector("#experimental-pdf-mode").click()');
    assert.equal(await inPdf(`${$("filename")}.textContent`),"generated-regressions.pdf");
    const key=(color,origin)=>`#candidates input[data-color="${color}"][data-origin="${origin}"]`;
    const select=(color,origin)=>inPdf(`document.querySelector(${JSON.stringify(key(color,origin))}).click()`);
    const drawBox = async (r=mainCrop) => {
      await inPdf("new Promise(done => document.defaultView.requestAnimationFrame(() => document.defaultView.requestAnimationFrame(done)))");
      const a=await pagePoint(r.left,r.top), b=await pagePoint(r.right,r.bottom);
      await mouse("mouseMoved",a,0); await mouse("mousePressed",a,1);
      await mouse("mouseMoved",b,1); await mouse("mouseReleased",b,0);
    };
    const crop = async () => {
      await drawBox();
      await when(`${$("crop")}.getAttribute("aria-pressed")==="false"`,"generated plot crop applied");
    };
    const warning=() => inPdf(`!${$("vector-limit")}.hidden`);
    await crop();
    const recommended = await inPdf('[...document.querySelectorAll("#candidates input")].map(e=>e.dataset.color).sort()');
    assert.deepEqual(recommended,["#000000","#008ca6","#009900","#ff8000"]);
    await click("all-candidates");
    assert.ok(await inPdf(`!!document.querySelector(${JSON.stringify(key("#0000ff","outline"))})`));
    assert.ok(await inPdf(`document.querySelector(${JSON.stringify(key("#ff0000","stroke"))}).dataset.inset === "true"`));
    await select("#ff8000","outline");
    await select("#0000ff","outline");
    assert.equal(await inPdf('document.querySelectorAll("#candidates input:checked").length'),2);
    assert.ok(await inPdf(`!${$("csv")}.disabled && !${$("csv")}.closest("details") && ${$("svg")}.closest("details").open===false`),"CSV is available without opening any advanced options");
    await click("csv");
    const first=await saved(".csv");
    const orange=first.trimEnd().split("\n").slice(2).map(row=>row.split(",").slice(0,2));
    assert.ok(orange.some(([x,y])=>Number(x)>40 && Number(y)===139.5));
    assert.ok(orange.every(([x])=>!x || holes.every(([a,b])=>Number(x)<=a+1e-7 || Number(x)>=b-1e-7)));
    assert.equal(await warning(),false);
    if (screenshot) {
      const png=await send("Page.captureScreenshot",{format:"png"});
      await writeFile(screenshot,Buffer.from(png.data,"base64"),{flag:"wx"});
    }
    await inputValue("page",3,"input"); await click("jump-page");
    await when(`${$("status")}.textContent.includes("第 3 页已加载")`,"generated dense page ready");
    assert.equal(await warning(),true);
    await crop();
    assert.equal(await warning(),true,"crop/status updates must not hide the page warning");
    await select("#009900","stroke");
    await click("csv");
    const retained=await saved(".csv",first);
    assert.match(retained,/\n25,130\n220,85\n415,120\n$/);
    await setLanguage("en");
    assert.match(await inPdf(`${$("vector-limit")}.textContent`),/Vector results are incomplete/);
    if (screenshot) {
      const png=await send("Page.captureScreenshot",{format:"png"});
      await writeFile(screenshot.replace(/\.png$/i,"")+"-limit.png",Buffer.from(png.data,"base64"),{flag:"wx"});
    }
    await inPdf(`(() => {
      ${$("page")}.value=4; ${$("jump-page")}.click();
      ${$("page")}.value=1; ${$("jump-page")}.click();
    })()`);
    await when(`${$("status")}.textContent.includes("Page 1 loaded")`,"rapid navigation restores the right page");
    assert.equal(await warning(),false);
    assert.equal(await inPdf('document.querySelectorAll("#candidates input:checked").length'),2);
    await inputValue("page",5,"input"); await click("jump-page");
    await when(`${$("status")}.textContent.includes("Page 5 loaded")`,"generated marker page ready");
    await crop();
    assert.ok(await inPdf(`!!document.querySelector(${JSON.stringify(key("#0000ff","stroke"))})`),"line mode still offers the marked line");
    await inPdf(`${$("calibration")}.open=true`);
    const refs=[["x1",0,20,298],["x2",4,420,298],["y1",0,21,300],["y2",2.8,21,20]];
    for (const [k,v] of refs) await inputValue("value-"+k,v,"input");
    await click("start-calibration");
    for (const [,,x,y] of refs) {
      const p=await pagePoint(x,y);
      await mouse("mouseMoved",p,0); await mouse("mousePressed",p,1); await mouse("mouseReleased",p,0);
    }
    await inputValue("pdf-extract-kind","markers","change");
    assert.match(await inPdf(`${$("marker-hint")}.textContent`),/3 markers excluded/);
    assert.equal(await inPdf(`${$("svg")}.hidden`),true);
    assert.equal(await inPdf('document.querySelectorAll("#candidates input[data-origin=marker]").length'),4);
    await select("#0000ff","marker");
    assert.equal(await inPdf('document.querySelectorAll("#overlay .pdf-marker-center").length'),5);
    await click("auto-legend");
    assert.match(await inPdf(`${$("marker-hint")}.textContent`),/0 markers excluded/);
    assert.equal(await inPdf('document.querySelectorAll("#overlay .pdf-marker-center").length'),6);
    await click("auto-legend");
    assert.equal(await inPdf('document.querySelectorAll("#overlay .pdf-marker-center").length'),5);
    await click("exclude-legend");
    await drawBox(vectorLegendBox);
    await when(`${$("exclude-legend")}.getAttribute("aria-pressed")==="false"`,"manual legend box applied");
    assert.match(await inPdf(`${$("marker-hint")}.textContent`),/4 markers excluded/);
    assert.equal(await inPdf('document.querySelectorAll("#overlay .pdf-marker-center").length'),4);
    assert.equal(await inPdf(`${$("csv-mode")}.value`),"physical");
    await inputValue("value-y2",5.6,"input");
    await click("csv");
    const [,coordinates,...points]=(await saved(".csv",null,"-p5-markers.csv")).trimEnd().split("\n");
    assert.equal(coordinates,"x,y");
    assert.equal(points.length,circleCenters.length);
    for (const [i,row] of points.entries()) {
      const [x,y]=row.split(",").map(Number), [px,py]=circleCenters[i];
      assert.ok(Math.abs(x-(px-20)*.01)<.002 && Math.abs(y-(300-py)*.02)<.002,`calibrated marker ${i}: ${row}`);
    }
    if (screenshot) {
      await inPdf('document.querySelector("#calibration").open=false');
      const png=await send("Page.captureScreenshot",{format:"png"});
      await writeFile(screenshot.replace(/\.png$/i,"")+"-markers.png",Buffer.from(png.data,"base64"),{flag:"wx"});
    }
    await click("previous");
    await when(`${$("status")}.textContent.includes("Page 4 loaded")`,"leaving marker page");
    await click("next");
    await when(`${$("status")}.textContent.includes("Plot area, curve selection, and calibration restored")`,"restoring marker page");
    assert.equal(await inPdf(`${$("pdf-extract-kind")}.value`),"markers");
    assert.equal(await inPdf('document.querySelectorAll("#overlay .pdf-marker-center").length'),4);
    assert.equal(await inPdf(`${$("value-y2")}.value`),"5.6");
    await inputValue("page",8,"input"); await click("jump-page");
    await when(`${$("status")}.textContent.includes("Page 8 loaded")`,"marker encoding controls ready");
    await crop();
    await inputValue("pdf-extract-kind","markers","change");
    await click("select-recommended");
    assert.equal(await inPdf('document.querySelectorAll("#candidates input:checked").length'),3);
    assert.equal(await inPdf('document.querySelectorAll("#overlay .pdf-marker-center").length'),7);
    await inputValue("csv-mode","page","change");
    await click("csv");
    const [,head,...rows]=(await saved(".csv",null,"-p8-markers.csv")).trimEnd().split("\n");
    assert.equal(head.split(",").length,6);
    const pairs=[0,2,4].map(i=>rows.map(r=>r.split(",").slice(i,i+2)).filter(([x])=>x!=="")
      .map(pair=>pair.map(Number))).sort((a,b)=>a[0][0]-b[0][0]);
    assert.deepEqual(pairs,[[[50,230],[70,220]],[[85,214],[100,211],[160,189]],[[120,205],[140,195]]]);
    if (screenshot) {
      const png=await send("Page.captureScreenshot",{format:"png"});
      await writeFile(screenshot.replace(/\.png$/i,"")+"-marker-encodings.png",Buffer.from(png.data,"base64"),{flag:"wx"});
    }
    assert.deepEqual(failures,[]);
    assert.deepEqual(externalRequests,[]);
    const paper=join(profile,"four-panels.pdf");
    await writeFile(paper,projectFixturePdf());
    await load(paper);
    await when(`${$("status")}.textContent.includes("Page 1 loaded") && ${$("filename")}.textContent==="four-panels.pdf"`,"new project paper");
    async function addPanel(i) {
      const dx=i%2*210, dual=i%2===1;
      if (await inPdf(`${$("crop")}.getAttribute("aria-pressed")!=="true"`)) await click("crop");
      await drawBox({left:18+dx,right:192+dx,top:58,bottom:292});
      await when(`${$("crop")}.getAttribute("aria-pressed")==="false"`,"new independent subplot");
      await inputValue("subplot-name","Fig "+(i+1),"input");
      await select("#0000ff","stroke"); await setCurveNames({"#0000ff":"Series "+(i+1)});
      // Aggregate physical export must never silently use page coordinates.
      if (i===0) {
        await click("project-csv");
        await when(`${$("status")}.classList.contains("error") && ${$("status")}.textContent.includes("Fig 1")`,"identify uncalibrated panel");
      }
      await inPdf(`${$("calibration")}.open=true`);
      if (dual) await click("dual-y");
      if (await inPdf(`${$("snap-ticks")}.checked`)) await click("snap-ticks");
      const refs=[["x1",0,20+dx,285],["x2",17,190+dx,285],["y1",10*i,21+dx,290],["y2",10*i+23,21+dx,60]];
      if (dual) refs.push(["yr1",100+i,188+dx,290],["yr2",146+i,188+dx,60]);
      for (const [k,v] of refs) await inputValue("value-"+k,v,"input");
      await click("start-calibration");
      for (const [,,x,y] of refs) {
        const p=await pagePoint(x,y);
        await mouse("mouseMoved",p,0); await mouse("mousePressed",p,1); await mouse("mouseReleased",p,0);
      }
      if (dual) await inPdf(`(()=>{const s=document.querySelector("[data-y-axis-color]");s.value="yr";s.dispatchEvent(new document.defaultView.Event("change"));})()`);
    }
    await addPanel(0); await addPanel(1);
    await click("project-save");
    const projectText=await saved(".json",null,"four-panels-subplots.json");
    assert.equal(JSON.parse(projectText).panels.length,2);
    // Discard the whole browser document. Reopening the paper alone must NOT restore the project.
    await send("Page.navigate",{url:"about:blank"});
    await until(()=>evaluate("location.href==='about:blank'"),"old workbench closed");
    await send("Page.navigate",{url});
    await until(()=>evaluate('!!document.querySelector("#workbench-file")'),"fresh workbench");
    assert.ok(await evaluate('!document.querySelector("#pdf-import-home").hidden'));
    await dropFile(paper);
    await when(`${$("status")}?.textContent.includes("Page 1 loaded")`,"reopened original paper");
    assert.equal(await inPdf(`${$("subplot-tools")}.hidden`),true);
    async function restore(file) {
      const {result}=await send("Runtime.evaluate",{expression:'document.querySelector("#experimental-pdf-view").contentDocument.getElementById("project-file")'});
      await send("DOM.setFileInputFiles",{objectId:result.objectId,files:[file]});
    }
    const projectPath=join(downloads,"four-panels-subplots.json");
    const mismatched=JSON.parse(projectText); mismatched.source.sha256="0".repeat(64);
    const wrong=join(profile,"wrong.json"); await writeFile(wrong,JSON.stringify(mismatched)); await restore(wrong);
    await when(`${$("status")}.textContent.includes("PDF mismatch")`,"wrong fingerprint refused");
    assert.equal(await inPdf(`${$("subplot-tools")}.hidden`),true);
    await restore(projectPath);
    await when(`${$("status")}.textContent.includes("calibration restored")`,"restored project");
    assert.equal(await inPdf(`${$("subplot-name")}.value`),"Fig 2");
    assert.equal(await inPdf('document.querySelector("[data-y-axis-color]").value'),"yr");
    await inputValue("subplot-list","1","change");
    await when(`${$("subplot-name")}.value==="Fig 1" && ${$("value-y1")}.value==="0" && document.querySelector("[data-name-color]")?.value==="Series 1"`,"independent first panel");
    await click("next"); await when(`${$("status")}.textContent.includes("Page 2 loaded")`,"continue on another page");
    await addPanel(2); await addPanel(3);
    await click("project-csv");
    const [names,cols,...values]=(await saved(".csv",null,"four-panels-subplots.csv")).trimEnd().split("\n");
    assert.deepEqual(names.split(",").filter(Boolean),[1,2,3,4].map(i=>`p${Math.ceil(i/2)} / Fig ${i} / Series ${i}`));
    assert.equal(cols,"x,y,x,y_right,x,y,x,y_right");
    assert.equal(values.length,3);
    for (const [row,[x,y]] of [[2,3],[7.2,14],[13.6,8.5]].entries()) {
      const cells=values[row].split(",").map(Number);
      for (let i=0;i<4;i++) {
        assert.ok(Math.abs(cells[2*i]-x)<.08);
        assert.ok(Math.abs(cells[2*i+1]-(i%2 ? 100+i+2*y : 10*i+y))<.15);
      }
    }
    if (screenshot) {
      const png=await send("Page.captureScreenshot",{format:"png"});
      await writeFile(screenshot.replace(/\.png$/i,"")+"-project.png",Buffer.from(png.data,"base64"),{flag:"wx"});
      // Optional, reproducible handoff: the same inputs and actual browser
      // downloads used above (no user papers or browser-profile data).
      const kit=join(screenshot.replace(/\.png$/i,"")+"-acceptance");
      await mkdir(kit);
      for (const [file,src] of [["four-panels.pdf",paper],["two-subplots.json",projectPath],
        ["four-subplots.csv",join(downloads,"four-panels-subplots.csv")]]) {
        await writeFile(join(kit,file),await readFile(src),{flag:"wx"});
      }
    }
    assert.deepEqual(failures,[]); assert.deepEqual(externalRequests,[]);
    await pickFile('label[for="pdf"]',join(profile,"local-import.png"),true);
    await until(()=>evaluate('!document.querySelector("main.app-shell").hidden && document.querySelector("#workspace-title").textContent==="local-import.png"'),"image selected from PDF workspace");
    await evaluate('document.querySelector("#experimental-pdf-mode").click()');
    assert.equal(await inPdf(`${$("subplot-name")}.value`),"Fig 4","switching to an image keeps the PDF project");
    console.log("Chrome: unified picker/drop, visible sample fit, manual zoom and four-subplot export passed.");
  } else if (beth) {
    await inputValue("page",3,"input"); await click("jump-page");
    await when(`${$("status")}.textContent.includes("第 3 页已加载")`,"Bethkenhagen Fig. 1 page");
    await inPdf("new Promise(done => document.defaultView.requestAnimationFrame(() => document.defaultView.requestAnimationFrame(done)))");
    const a=await pagePoint(331,71), b=await pagePoint(540,221);
    await mouse("mouseMoved",a,0); await mouse("mousePressed",a,1);
    await mouse("mouseMoved",b,1); await mouse("mouseReleased",b,0);
    await when(`${$("candidate-summary")}.textContent.includes("8 条推荐曲线")`,"eight Fig. 1 series");
    const styles=await inPdf('[...document.querySelectorAll("#candidates input")].map(e=>e.dataset.color+(e.parentElement.textContent.includes("虚线")?"/dashed":"/solid")).sort()');
    const palette=["#000000","#0066cd","#00a000","#ff9100"];
    assert.deepEqual(styles,palette.flatMap(color=>[color+"/dashed",color+"/solid"]).sort());
    assert.equal(await inPdf(`document.querySelector('#candidates input[data-path-id="974"]').closest("li").textContent.includes("6 段")`),true);
    await click("select-recommended");
    await click("svg");
    const svg=await saved(".svg");
    assert.equal((svg.match(/<path id="path-/g)??[]).length,14,"original fragments survive in the SVG");
    assert.doesNotMatch(svg,/stroke="#b4b4b4"/);
    await inPdf(`${$("calibration")}.open=true`);
    await click("dual-y");
    await click("assign-axes-by-style");
    const axisSelectors = () => inPdf('[...document.querySelectorAll("#curve-names select")].map(e=>[e.value,e.dataset.yAxisDashed])');
    const sides = await axisSelectors();
    assert.equal(sides.filter(([axis, dashed]) => axis === "y" && dashed === "false").length,4);
    assert.equal(sides.filter(([axis, dashed]) => axis === "yr" && dashed === "true").length,4);
    await inPdf(`(() => {
      const select=document.querySelector("#curve-names select");
      select.value=select.value==="y"?"yr":"y";
      select.dispatchEvent(new document.defaultView.Event("change",{bubbles:true}));
    })()`);
    assert.notEqual((await axisSelectors())[0][0],sides[0][0],"individual curves may override the style shortcut");
    await click("assign-axes-by-style");
    await inputValue("scale-y","log","change");
    await inputValue("scale-yr","log","change");
    await inputValue("csv-mode","physical","change");
    assert.equal(await inPdf(`${$("csv")}.disabled`),true);
    const refs = [["x1",0,336.121,214],["x2",1200,536.089,214],
      ["y1",.0001,337.7,215.842],["y2",10,337.7,75.865],
      ["yr1",.01,533.8,159.852],["yr2",6,533.8,82.083]];
    for (const [key,value] of refs) await inputValue("value-"+key,value,"input");
    await click("start-calibration");
    for (const [key,,x,y] of refs) {
      const point=await pagePoint(x,y);
      await mouse("mouseMoved",point,0); await mouse("mousePressed",point,1); await mouse("mouseReleased",point,0);
      const marker=await markerPosition(`[data-tick="${key.toUpperCase()}"]`);
      const i=key.startsWith("x") ? 0 : 1;
      assert.ok(marker && Math.abs(marker[i]-[x,y][i]) < .02,`${key} snaps to its exact tick: ${marker}`);
      if (key === "y2") assert.equal(await inPdf(`${$("csv")}.disabled`),true,"right-axis curves cannot use the left calibration");
    }
    assert.equal(await inPdf(`${$("csv")}.disabled`),false);
    // The last tick is still selected. Hovering should nevertheless follow
    // the cursor with a closed calibration panel.
    assert.ok(await inPdf('!!document.querySelector(\'[data-tick="YR2"][data-selected="true"]\')'));
    await inPdf(`${$("calibration")}.open=false`);
    await mouse("mouseMoved",await pagePoint(420,130),0);
    const readout = await lens();
    assert.match(readout.page,/^420\.00, 130\.00 pt$/);
    assert.deepEqual(Object.keys(readout.values),["x","y","yr"]);
    assert.ok(Math.abs(readout.values.x-503.35)<.1);
    assert.ok(Math.abs(readout.values.y-.1166)<.0003);
    assert.ok(Math.abs(readout.values.yr-readout.values.y)<.0003);
    await inputValue("value-yr1",.1,"input");
    await inputValue("value-yr2",60,"input");
    const rescaled = await lens();
    assert.equal(rescaled.values.x,readout.values.x);
    assert.equal(rescaled.values.y,readout.values.y);
    assert.ok(Math.abs(rescaled.values.yr/readout.values.yr-10)<.0001,"right Y updates without pointer movement");
    const firstName = await inPdf(`(() => {
      const e=document.querySelector("#curve-names input");
      e.value="Trial curve";
      e.dispatchEvent(new document.defaultView.Event("input",{bubbles:true}));
      return e.dataset.nameId;
    })()`);
    const beforeLanguage = await lens();
    await setLanguage("en");
    assert.deepEqual(await lens(),beforeLanguage);
    assert.deepEqual(await axisSelectors(),sides);
    assert.equal(await inPdf('document.querySelectorAll("#candidates input:checked").length'),8);
    assert.equal(await inPdf(`document.querySelector('[data-name-id="${firstName}"]').value`),"Trial curve");
    assert.match(await inPdf(`${$("status")}.textContent`),/^Right Y2 placed/);
    assert.match(await inPdf(`${$("candidate-summary")}.textContent`),/8 recommended · 8 selected/);
    assert.match(await inPdf(`${$("candidates")}.textContent`),/Dashed/);
    assert.equal(await inPdf('document.querySelector("[data-coordinate=yr] dt").textContent'),"Right Y");
    assert.doesNotMatch(await inPdf("document.body.innerText"),/\p{Script=Han}/u);
    if (screenshot) {
      const png=await send("Page.captureScreenshot",{format:"png"});
      await writeFile(screenshot.replace(/\.png$/i,"")+"-english.png",Buffer.from(png.data,"base64"),{flag:"wx"});
    }
    await setLanguage("zh");
    await inputValue("value-yr1",.01,"input"); await inputValue("value-yr2",6,"input");
    await inPdf(`${$("calibration")}.open=true`);
    await click("dual-y");
    assert.equal(await inPdf('document.querySelector("#axis-yr").hidden'),true);
    await click("dual-y");
    assert.deepEqual(await axisSelectors(),sides,"turning dual Y off and on retains assignments");
    assert.equal(await inPdf(`${$("csv")}.disabled`),false);
    await click("csv");
    const csv=await saved(".csv");
    const [,headers,...rows]=csv.trimEnd().split("\n");
    assert.equal(headers,sides.map(([axis])=>axis==="yr" ? "x,y_right":"x,y_left").join(","));
    await inputValue("value-yr1",.1,"input");
    await inputValue("value-yr2",60,"input");
    await click("csv");
    const [,,...changed]=(await saved(".csv",csv)).trimEnd().split("\n");
    const columns=headers.split(",");
    assert.equal(rows.length,changed.length);
    rows.forEach((line,row) => line.split(",").forEach((value,col) => {
      const actual=changed[row].split(",")[col];
      if (columns[col] !== "y_right" || value === "") assert.equal(actual,value);
      else assert.ok(Math.abs(Number(actual)/Number(value)-10) < 1e-8,"only right Y coordinates rescale");
    }));
    await inputValue("value-yr1",.01,"input");
    await inputValue("value-yr2",6,"input");
    if (screenshot) {
      await inPdf('document.querySelector("#calibration").scrollIntoView({block:"start"})');
      const png = await send("Page.captureScreenshot",{format:"png"});
      await writeFile(screenshot,Buffer.from(png.data,"base64"),{flag:"wx"});
    }
    const wheel = deltaY => send("Input.dispatchMouseEvent",{type:"mouseWheel",x:670,y:350,deltaX:0,deltaY});
    const scroll = () => inPdf(`${$("viewport")}.scrollTop`);
    const pageNumber = () => inPdf(`Number(${$("page")}.value)`);
    await inPdf(`${$("viewport")}.scrollTop=80`);
    const start=await scroll();
    await wheel(100);
    await until(async () => await scroll() > start,"regular scroll inside the PDF page");
    assert.equal(await pageNumber(),3);
    await inPdf(`${$("viewport")}.scrollTop=${$("viewport")}.scrollHeight`);
    await wheel(100);
    assert.equal(await pageNumber(),3,"one edge wheel event cannot flip");
    await wheel(100);
    await when(`${$("status")}.textContent.includes("第 4 页已加载")`,"wheel to page 4");
    assert.equal(await scroll(),0,"a new page entered from above starts at its top");
    await wait(700);
    await wheel(-100); await wheel(-100);
    await when(`${$("status")}.textContent.includes("已恢复本页")`,"wheel back to page 3 with restored work");
    assert.equal(await pageNumber(),3);
    assert.equal(await inPdf(`${$("dual-y")}.checked`),true);
    assert.deepEqual(await axisSelectors(),sides);
    assert.equal(await inPdf(`${$("value-yr2")}.value`),"6");
    assert.equal(await inPdf(`${$("csv")}.disabled`),false);
    assert.deepEqual(failures,[]);
    assert.deepEqual(externalRequests,[]);
    console.log("Chrome: Bethkenhagen Fig. 1: eight visible series, six snapped ticks, independent right Y, paired CSV, and wheel page restore pass.");
  } else if (fig10) {
    await inputValue("page",9,"input"); await click("jump-page");
    await when(`${$("status")}.textContent.includes("第 9 页已加载")`,"Fig. 10 page");
    await inPdf("new Promise(done => document.defaultView.requestAnimationFrame(() => document.defaultView.requestAnimationFrame(done)))");
    const crop = async (x,y,u,v) => {
      const a=await pagePoint(x,y), b=await pagePoint(u,v);
      await mouse("mouseMoved",a,0); await mouse("mousePressed",a,1);
      await mouse("mouseMoved",b,1); await mouse("mouseReleased",b,0);
      await when(`${$("crop")}.getAttribute("aria-pressed")==="false"`,"crop applied");
    };
    const listing = () => inPdf('[...document.querySelectorAll("#candidates input")].map(e=>[e.dataset.color,e.dataset.origin,e.dataset.inset,e.dataset.partial??""].join("/")).sort()');
    await crop(262,47,558,213);
    assert.deepEqual(await listing(),["#0000ff/outline/false/","#008000/outline/false/","#404040/outline/false/",
      "#ff0000/stroke/false/","#ffbc40/outline/false/true"]);
    assert.match(await inPdf('document.querySelector("[data-partial=true]").closest("li").textContent'),/仅可靠片段/);
    await click("select-recommended");
    await setCurveNames({"#0000ff":"蓝线","#008000":"绿线","#404040":"灰线","#ff0000":"红线","#ffbc40":"橙线"});
    assert.match(await inPdf(`${$("export-summary")}.textContent`),/留空，不补点/);
    if (screenshot) {
      const png=await send("Page.captureScreenshot",{format:"png"});
      await writeFile(screenshot,Buffer.from(png.data,"base64"),{flag:"wx"});
    }
    await click("csv");
    const csv=await saved(".csv");
    const [names,axes,...data]=csv.trimEnd().split("\n");
    assert.equal(axes,Array(5).fill("page_x_pt,page_y_down_pt").join(","));
    const labels=names.split(",");
    const blue=labels.indexOf("蓝线（估计中心）");
    assert.ok(blue>=0);
    const bluePoints=data.map(row=>row.split(",").slice(blue,blue+2)).map(p=>p.every(Boolean)?p.map(Number):null);
    const recovered=bluePoints.filter(Boolean);
    const xs=recovered.map(p=>p[0]);
    assert.ok(recovered.length>1000 && Math.max(...xs)-Math.min(...xs)>288,"blue covers the plot horizontally");
    assert.ok(bluePoints.some((p,i)=>{
      const q=bluePoints[i-1];
      return p && q && p[0]>311 && p[0]<314 && p[1]<155 &&
        Math.abs(p[1]-q[1])>Math.max(.08,5*Math.abs(p[0]-q[0]));
    }),"the narrow blue peak has directly estimated steep sections");
    const orange=labels.findIndex(name=>name.startsWith("橙线（估计中心；仅可靠片段"));
    assert.ok(orange>=0);
    const pairs=data.map(row=>row.split(",").slice(orange,orange+2));
    assert.ok(pairs.some((p,i)=>p.every(x=>!x) && pairs[i-1]?.every(Boolean) && pairs[i+1]?.every(Boolean)));
    await click("csv-details");
    const detail=await saved(".csv",csv);
    assert.match(detail,/,#ffbc40,outline-estimate-partial,/);
    await click("svg");
    const svg=await saved(".svg");
    assert.match(svg,/stroke="none" fill="#0000ff"/);
    assert.match(svg,/stroke="none" fill="#ffbc40"/);
    assert.doesNotMatch(svg,/fill="#(?:cf8c10|bf7c40|bf8400|bf9c00)"/);
    await click("crop"); await crop(443,52,552,129);
    assert.deepEqual(await listing(),["#0000ff/stroke/false/","#ff0000/stroke/false/","#ffa500/stroke/false/"]);
    assert.deepEqual(failures,[]);
    assert.deepEqual(externalRequests,[]);
    console.log("Chrome: Fig. 10 main five (including partial orange), separate inset, gap-preserving CSV and original fills in SVG.");
  } else if (fig9) {
    await inputValue("page",8,"input"); await click("jump-page");
    await when(`${$("status")}.textContent.includes("第 8 页已加载")`,"Fig. 9 page");
    await inPdf("new Promise(done => document.defaultView.requestAnimationFrame(() => document.defaultView.requestAnimationFrame(done)))");
    const crop = async (x,y,u,v) => {
      const a=await pagePoint(x,y), b=await pagePoint(u,v);
      await mouse("mouseMoved",a,0); await wait(60);
      await mouse("mousePressed",a,1); await mouse("mouseMoved",b,1); await wait(30);
      await mouse("mouseReleased",b,0);
      await when(`${$("crop")}.getAttribute("aria-pressed")==="false"`,"crop applied");
    };
    const listing = () => inPdf('[...document.querySelectorAll("#candidates input")].map(e=>[e.dataset.color,e.dataset.origin,e.dataset.inset].join("/")).sort()');
    await crop(126,50,508,266);
    assert.deepEqual(await listing(),["#0000ff/outline/false","#007f00/outline/false","#7f7f7f/outline/false","#ff0000/stroke/false"]);
    await click("select-recommended");
    assert.equal(await inPdf('document.querySelectorAll("#candidates input:checked").length'),4);
    await setCurveNames({"#0000ff":"蓝线","#007f00":"绿线","#7f7f7f":"灰线","#ff0000":"红线"});
    assert.match(await inPdf(`${$("export-summary")}.textContent`),/估计中心线/);
    await click("svg");
    const svg = await saved(".svg");
    assert.equal((svg.match(/<path id="path-/g) ?? []).length,1);
    for (const color of ["#0000ff","#007f00","#7f7f7f"]) assert.match(svg,new RegExp('stroke="none" fill="'+color+'"'));
    await click("csv");
    const csv = await saved(".csv");
    const [labelRow, axisRow, ...paired] = csv.trimEnd().split("\n");
    assert.deepEqual(labelRow.split(",").filter(Boolean).sort(),["灰线（估计中心）","红线","绿线（估计中心）","蓝线（估计中心）"].sort());
    assert.equal(axisRow,Array(4).fill("page_x_pt,page_y_down_pt").join(","));
    assert.ok(paired.every(row => row.split(",").length===8));
    assert.ok(paired.some(row => row.startsWith(",,")), "shorter curves are padded");
    await inPdf('document.getElementById("csv-details").closest("details").open=true');
    await click("csv-details");
    const details = await saved(".csv",csv);
    assert.match(details,/^path_id,color,line_style,segment,page_x_pt,page_y_down_pt,curve_name\n/);
    const rows = details.trimEnd().split("\n").slice(1).map(line => line.split(","));
    assert.equal(new Set(rows.map(r => r[0])).size,4);
    assert.equal(new Set(rows.filter(r => r[2]==="outline-estimate").map(r => r[0])).size,3);
    assert.ok(rows.some(row => row.at(-1)==="灰线"));
    if (screenshot) {
      const png = await send("Page.captureScreenshot",{format:"png"});
      await writeFile(screenshot,Buffer.from(png.data,"base64"),{flag:"wx"});
    }
    await click("crop"); await crop(345.65,59,491.6,163.7);
    assert.deepEqual(await listing(),["#0000ff/stroke/false","#007f00/outline/false","#7f7f7f/outline/false","#ff0000/stroke/false"]);
    assert.deepEqual(failures,[]);
    assert.deepEqual(externalRequests,[]);
    console.log("Chrome: Fig. 9(a) main four recommended, correct SVG and estimated CSV, inset independently recommends four.");
  } else {
  await inputValue("page",5,"input"); await click("jump-page");
  await when(`${$("status")}.textContent.includes("第 5 页已加载")`,"paper page 5");
  await inPdf("new Promise(done => document.defaultView.requestAnimationFrame(() => document.defaultView.requestAnimationFrame(done)))");
  const start = await pagePoint(352.9,85.2), end = await pagePoint(526.3,211.65);
  await mouse("mousePressed",start,1);
  await mouse("mouseMoved",end,1);
  await mouse("mouseReleased",end,0);
  const colors = await inPdf('[...document.querySelectorAll("#candidates input")].map(e=>e.dataset.color).sort()');
  if (colors.length !== 4 && screenshot) {
    const png = await send("Page.captureScreenshot",{format:"png"});
    await writeFile(screenshot+".failure.png",Buffer.from(png.data,"base64"));
    console.log({start,end,status:await inPdf('document.querySelector("#status").textContent'),
      viewport:await inPdf('document.querySelector("#viewport").getBoundingClientRect().toJSON()')});
  }
  assert.deepEqual(colors,["#000000","#0000ff","#ff0000","#ff8c00"]);
  await inPdf(`document.querySelector('#candidates input[data-color="#0000ff"]').click()`);
  assert.equal(await inPdf('document.querySelectorAll("#candidates input:checked").length'),1);
  await click("select-recommended");
  assert.equal(await inPdf('document.querySelectorAll("#candidates input:checked").length'),4);
  await setCurveNames({"#0000ff":"PBE standard","#000000":"LDA standard","#ff8c00":"LDA LL","#ff0000":"PBE LL"});
  const namesBefore = await named();
  await click("svg");
  const svg = await saved(".svg");
  assert.equal((svg.match(/<path id="path-/g) ?? []).length,4);
  assert.equal((svg.match(/stroke-dasharray=/g) ?? []).length,2);
  assert.match(svg,/\bC [-\d]/);
  await inputValue("csv-mode","physical","change");
  assert.equal(await inPdf(`${$("csv")}.disabled`),true);
  await inPdf(`${$("calibration")}.open=true`);
  const refs = [["x1",0,353.162,212.7],["x2",40,526.036,212.7],
    ["y1",0,351.5,205.777],["y2",1.75,351.5,86.598]];
  for (const [key,value] of refs) await inputValue("value-"+key,value,"input");
  await click("start-calibration");
  for (const [key,,x,y] of refs) {
    const axis = key[0];
    const offset = .65;
    const point = await pagePoint(x+(axis === "x" ? offset : 0),y+(axis === "y" ? offset : 0));
    await mouse("mouseMoved",point,0);
    const aim = await markerPosition("#pdf-aim");
    assert.ok(Math.abs(aim[axis === "x" ? 0 : 1]-(axis === "x" ? x : y)) < .01,
      "on-page crosshair previews the same snapped position as the magnifier");
    await mouse("mousePressed",point,1); await mouse("mouseReleased",point,0);
    const text = await inPdf(`${$("pick-"+key)}.textContent`);
    assert.ok(text.includes((axis === "x" ? x : y).toFixed(2)),`${key} should snap to the exact vector tick (${text})`);
  }
  const y2 = '[data-tick="Y2"]';
  const yBefore = await markerPosition(y2);
  // The prior listener only worked if the SVG itself had focus.
  await inPdf('document.querySelector("#pdf-refine button").focus({preventScroll:true})');
  await tap("ArrowLeft");
  assertMoved(yBefore,await markerPosition(y2),-1,0);
  assert.ok(Math.abs((await inPdf(`Number(${$("tick-position")}.value)`))-yBefore[1]) < .0002);
  await tap("ArrowRight");
  await tap("ArrowUp",8);
  assertMoved(yBefore,await markerPosition(y2),0,-.1);
  await tap("ArrowDown",8);
  assertMoved(yBefore,await markerPosition(y2),0,0);
  await inPdf('document.querySelector("#value-y2").focus({preventScroll:true})');
  await tap("ArrowUp");
  assertMoved(yBefore,await markerPosition(y2),0,0);
  await inputValue("value-y2",1.75,"input");
  const x2 = '[data-tick="X2"]';
  const xBefore = await markerPosition(x2);
  const caller = await pagePoint(...xBefore);
  await mouse("mousePressed",caller,1); await mouse("mouseReleased",caller,0);
  await tap("ArrowDown");
  assertMoved(xBefore,await markerPosition(x2),0,1);
  await tap("ArrowUp");
  assertMoved(xBefore,await markerPosition(x2),0,0);
  await mouse("mousePressed",caller,1);
  await mouse("mouseMoved",[caller[0]-12,caller[1]-10],1);
  await mouse("mouseReleased",[caller[0]-12,caller[1]-10],0);
  const dragged = await markerPosition(x2);
  assert.ok(dragged[0] < xBefore[0]-5 && dragged[1] < xBefore[1]-5,"cross can be dragged in both directions");
  await click("pick-x2");
  await mouse("mousePressed",caller,1); await mouse("mouseReleased",caller,0);
  assert.ok(Math.abs((await markerPosition(x2))[0]-xBefore[0]) < .0001);
  assert.equal(await inPdf(`${$("csv")}.disabled`),false);
  await inPdf(`${$("calibration")}.open=false`);
  await mouse("mouseMoved",await pagePoint(440,150),0);
  const readout=await lens();
  assert.match(readout.page,/^440\.00, 150\.00 pt$/);
  assert.deepEqual(Object.keys(readout.values),["x","y"]);
  assert.ok(Math.abs(readout.values.x-20.092)<.01 && Math.abs(readout.values.y-.819)<.001);
  await mouse("mouseMoved",await pagePoint(310,150),0);
  assert.deepEqual((await lens()).values,{},"outside the crop only page coordinates are shown");
  await inPdf(`${$("calibration")}.open=true`);
  await click("csv");
  const csv = await saved(".csv");
  const [namesRow, axesRow, ...points] = csv.trimEnd().split("\n");
  assert.deepEqual(namesRow.split(",").filter(Boolean),namesBefore.map(([,name]) => name));
  assert.equal(axesRow,"x,y,x,y,x,y,x,y");
  const data = points.map(r => r.split(","));
  const red = 2*namesBefore.findIndex(([color]) => color==="#ff0000");
  assert.ok(data.every(row => row.length===8));
  assert.ok(data.some(row => Number(row[red]) > 17.5 && Number(row[red]) < 18.6 && Number(row[red+1]) > 1.65));
  await inputValue("zoom","1.5","change");
  await inPdf(`${$("viewport")}.scrollTo(98,108)`);
  const scroll = await inPdf(`[${$("viewport")}.scrollLeft,${$("viewport")}.scrollTop]`);
  assert.ok(scroll[0] > 0 && scroll[1] > 0);
  await evaluate('document.getElementById("experimental-image-mode").click()');
  await evaluate('document.getElementById("experimental-pdf-mode").click()');
  assert.deepEqual(await inPdf(`[${$("viewport")}.scrollLeft,${$("viewport")}.scrollTop]`),scroll);
  await click("next");
  await when(`${$("status")}.textContent.includes("第 6 页已加载")`,"next page");
  assert.equal(await inPdf(`${$("svg")}.disabled && ${$("csv")}.disabled`),true);
  await click("previous");
  await when(`${$("status")}.textContent.includes("已恢复本页")`,"restored page");
  assert.equal(await inPdf('document.querySelectorAll("#candidates input:checked").length'),4);
  assert.deepEqual(await named(),namesBefore);
  assert.equal(await inPdf(`${$("zoom")}.value`),"1.5");
  assert.deepEqual(await inPdf(`[${$("viewport")}.scrollLeft,${$("viewport")}.scrollTop]`),scroll);
  for (const [key,value] of refs) assert.equal(await inPdf(`Number(${$("value-"+key)}.value)`),value);
  assert.equal(await inPdf(`${$("csv")}.disabled`),false);
  await inputValue("value-x2",80,"input");
  await click("csv");
  const lines = (await saved(".csv",csv)).trimEnd().split("\n");
  assert.deepEqual(lines.slice(0,2),[namesRow,axesRow]);
  const revised = lines.slice(2).map(r => r.split(","));
  assert.equal(revised.length,data.length);
  assert.ok(revised.every((r,i) => r.every((value,j) => j%2 || !data[i][j] ? value===data[i][j]
    : Math.abs(Number(value)-2*Number(data[i][j])) < 1e-8)));
  await inputValue("value-x2",40,"input");
  await inputValue("zoom","1","change");
  await inPdf(`${$("viewport")}.scrollTo(0,0)`);
  await click("pick-y2");
  await mouse("mouseMoved",await pagePoint(351.5,103.624),0);
  await when(`${$("magnifier-canvas")}.dataset.sharp==="true"`,"sharp PDF magnifier");
  if (screenshot) {
    const png = await send("Page.captureScreenshot",{format:"png"});
    await writeFile(screenshot,Buffer.from(png.data,"base64"),{flag:"wx"});
  }
  await tap("Escape");

  await click("raster");
  await until(() => evaluate('document.querySelector("#experimental-pdf-view").hidden && document.querySelector("#source-meta").textContent.includes("-p5-plot.png")'),"subpanel fallback opens the real image workbench");
  assert.ok(await evaluate('document.querySelector("#plot-image-canvas").width < 560'));
  await evaluate('document.getElementById("experimental-pdf-mode").click()');
  assert.equal(await inPdf('document.querySelectorAll("#candidates input:checked").length'),4);
  const scan = join(profile,"scan.PDF");
  await writeFile(scan,scannedPdf());
  await dropFile(scan,{inFrame:true});
  await when(`${$("status")}.textContent.includes("没有可用的矢量曲线")`,"raster-only fallback");
  assert.equal(await inPdf(`${$("svg")}.disabled && ${$("csv")}.disabled`),true);
  await click("raster");
  await until(() => evaluate('document.querySelector("#experimental-pdf-view").hidden && document.querySelector("#source-meta").textContent.includes("scan-p1.png")'),"fallback opens the live image workbench");
  await evaluate('document.getElementById("experimental-pdf-mode").click()');
  assert.equal(await inPdf(`${$("filename")}.textContent`),"scan.PDF");
  assert.equal(await inPdf('document.querySelector(".experimental-pdf-drop").hidden'),true);
  const png = join(profile,"drop-image.png");
  await writeFile(png,await readFile(new URL("../../images/fig1.png",import.meta.url)));
  await dropFile(png,{inFrame:true,expectPdf:false});
  await until(() => evaluate('document.getElementById("source-meta").textContent.includes("drop-image.png")'),"image drop after PDF");
  assert.equal(await evaluate('document.querySelector("#experimental-pdf-view").hidden'),true);
  assert.deepEqual(failures,[]);
  assert.deepEqual(externalRequests,[]);
  console.log("Chrome: PDF file drop from both workspaces, raster file drop, calibration, page restore, CSV and raster fallback passed.");
  }
} finally {
  socket?.close();
  if (chrome?.pid) {
    chrome.kill();
    await Promise.race([closed,wait(2000,null,{ref:false})]);
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill("SIGKILL");
    await closed;
  }
  closeServer();
  await rm(profile,{recursive:true,force:true,maxRetries:3});
}
