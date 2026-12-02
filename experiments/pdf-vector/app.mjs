import { axisCaption, calibrationMap, calibratedAxisValue, candidatesInRect, defaultCurveName, exportCsv, exportDetailedCsv, exportSvg, svgContents, extractPaths, yKeyForCurve, pairedSeries, pairedCsv } from "./geometry.mjs";
import {MAX_PANELS,MAX_BYTES,projectRecord,readProject} from "./project.mjs";
import { snapVectorTick } from "./tick-snap.mjs";
import { installFileDrop } from "./workbench.mjs";
import {fileAccept} from "./file-import.mjs";
import { markerCandidates, markerTextBoxes } from "./markers.mjs";

const $ = id => document.getElementById(id);
const NS = "http://www.w3.org/2000/svg";
const stack = $("sheet"), overlay = $("overlay"), paper = $("paper");
const viewer = $("viewport"), magnifier = $("magnifier-canvas");
const limit = 80 * 1024 * 1024;
const staticRuntime = document.documentElement.hasAttribute("data-static-pdf");
const assetRoot = new URL(staticRuntime ? "./pdf-runtime/" : "./node_modules/pdfjs-dist/",import.meta.url);
const pdfModule = name => new URL(`legacy/build/${name}${staticRuntime ? ".min" : ""}.mjs`,assetRoot);
const pageWork = new Map();
const panels=new Map(), lastPanel=new Map();
let activePanel=null, nextPanel=1, source=null, exporting=false, importing=false;
const axisKeys = ["x","y","yr"];
const activeAxisKeys = () => dualY ? axisKeys : axisKeys.slice(0,2);
const ticks = () => activeAxisKeys().flatMap(axis => [0,1].map(index => ({axis,index})));
let pdfjs, loadingTask, doc, name, page, pageNum = 1, viewport, optionalContent, renderTask, rasterTask;
let fileGeneration = 0, pageGeneration = 0, renderGeneration = 0;
let lensGeneration = 0, lensTimer, lensTask;
let paths = [], outlines = [], candidates = [], warnings = [], selected = new Set();
let markers = [], markerLabels = [], excludedAreas = [], excludedMarkerCount = 0, targetKind = "paths", autoLegend = true;
let geometryLimited = false;
let curveNames = new Map();
let dualY = false, curveAxes = new Map();
let rect = null, draft = null, drag = null, activeTick = null, hovered = null, mode = "crop";
let axes, selectedTick = null, sequential = false, csvPreference = null, lensPoint = null;
let aimPoint = null, tickDrag = null;
let edgeWheel = null, wheelCooldown = 0;
let vectorLayer, annotationLayer, visibleVectors = [];
const direction = {ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
const controls = {};
const tickLabel = ({axis,index}) => (axis === "yr" ? t("右Y","Right Y") : axis === "y" && dualY ? t("左Y","Left Y") : axis.toUpperCase())+(index+1);
const tickAt = ({axis,index}) => axes[axis].points[index];
const chosenCurves = () => candidates.filter(p => selected.has(p.id));
let axisMaps = {};
const embedded = window.parent !== window;
if (embedded) {
  document.body.classList.add("pdf-embedded");
  $("pdf").accept=fileAccept;
  const label=document.querySelector('label[for="pdf"]');
  label.textContent="打开文件"; label.dataset.pdfEn="Open file";
  const help=label.parentElement.querySelector(".section-heading p");
  help.textContent="打开或拖入 PDF、PNG、JPEG 或 WebP。";
  help.dataset.pdfEn="Open or drop a PDF, PNG, JPEG or WebP.";
}

let language;
const languageKey = "scidigitizer:language:v1";
const t = (zh,en) => language === "en" ? en : zh;
const localizedHtml = [...document.querySelectorAll("[data-pdf-en],[data-pdf-en-label]")].map(el => ({
  el, zh:el.textContent, en:el.dataset.pdfEn, labelZh:el.getAttribute("aria-label"), labelEn:el.dataset.pdfEnLabel,
}));
let statusText = () => t("打开本地 PDF，或直接将文件拖到这里。","Open a local PDF or drop it here.");

function setLanguage(next) {
  if (!["en","zh"].includes(next) || language === next) return;
  language = next;
  document.documentElement.lang = t("zh-CN","en");
  for (const {el,zh,en,labelZh,labelEn} of localizedHtml) {
    if (en !== undefined) el.textContent = t(zh,en);
    if (labelEn !== undefined) el.setAttribute("aria-label",t(labelZh,labelEn));
  }
  $("status").textContent = statusText();
  if (!axes) return;
  const list = $("candidates"), names = $("curve-names");
  const listTop = list.scrollTop, namesTop = names.scrollTop;
  panelList(); populateCalibration(); updateList(); drawOverlay();
  list.scrollTop = listTop; names.scrollTop = namesTop;
}

function savedLanguage() {
  try { return localStorage.getItem(languageKey) === "zh" ? "zh" : "en"; }
  catch { return "en"; }
}

function status(render, error = false) {
  statusText = render;
  $("status").textContent = render();
  $("status").classList.toggle("error",error);
}

function node(tag, attrs, text) {
  const element = document.createElement(tag);
  Object.entries(attrs ?? {}).forEach(([key,value]) => element.setAttribute(key,value));
  if (text) element.textContent = text;
  return element;
}

function setMode(next, tick = null) {
  mode = next;
  activeTick = tick;
  aimPoint = null;
  overlay.querySelector("#pdf-aim")?.remove();
  $("crop").setAttribute("aria-pressed",String(mode === "crop"));
  $("exclude-legend").setAttribute("aria-pressed",String(mode === "legend"));
  for (const key of axisKeys) controls[key].pick.forEach((button,i) => {
    button.setAttribute("aria-pressed",String(activeTick?.axis === key && activeTick.index === i));
  });
}

function chooseTick(tick, chain = false) {
  sequential = chain;
  selectedTick = tick;
  setMode("calibrate",tick);
  updateControls(); drawOverlay(); drawMagnifier(tickAt(tick).position ?? null);
  status(() => t("请移动十字叉并点击 "+tickLabel(tick)+" 刻度。已定位的点可用方向键微调。",
    "Move the crosshair and click tick "+tickLabel(tick)+". Use the arrow keys to refine a placed tick."));
}

function buildCalibration() {
  for (const key of axisKeys) {
    const field = node("div",{class:"axis-card",role:"group",id:"axis-"+key});
    const heading = node("div",{class:"axis-card-title"});
    const scale = node("select",{class:"compact-select",id:"scale-"+key});
    scale.append(node("option",{value:"linear"}),node("option",{value:"log"}));
    const title = node("strong");
    heading.append(title,scale);
    field.append(heading);
    const values = [], pick = [];
    for (let index=0; index<2; index++) {
      const input = node("input",{type:"number",step:"any",id:`value-${key}${index+1}`});
      const button = node("button",{type:"button",class:"pick-button",id:`pick-${key}${index+1}`});
      input.addEventListener("input",() => {
        axes[key].points[index].value = input.value === "" ? null : Number(input.value);
        updateControls();
      });
      button.addEventListener("click",() => chooseTick({axis:key,index}));
      const row = node("div",{class:"calibration-row"}); row.append(input,button); field.append(row);
      values.push(input); pick.push(button);
    }
    scale.addEventListener("change",() => { axes[key].scale = scale.value; updateControls(); });
    $("axes").append(field);
    controls[key] = { field, title, scale, values, pick };
  }
}

function emptyCalibration() {
  const emptyAxis = () => ({scale:"linear",points:[{pixel:null,value:null},{pixel:null,value:null}]});
  return {x:emptyAxis(),y:emptyAxis(),yr:emptyAxis()};
}

function populateCalibration() {
  for (const key of axisKeys) {
    const {field,title,scale,values,pick} = controls[key];
    const caption = axisCaption(key,dualY,language);
    field.hidden = key === "yr" && !dualY;
    field.setAttribute("aria-label",caption);
    title.textContent = caption;
    scale.setAttribute("aria-label",t(caption+"类型",caption+" scale"));
    scale.options[0].textContent = t("线性","Linear");
    scale.options[1].textContent = t("对数（Log10）","Logarithmic (base 10)");
    scale.value = axes[key].scale;
    axes[key].points.forEach((tick,i) => {
      const label = tickLabel({axis:key,index:i});
      values[i].setAttribute("aria-label",t(label+" 刻度值",label+" tick value"));
      values[i].placeholder = t(label+" 数值",label+" value");
      if (values[i].value !== String(tick.value ?? "")) values[i].value = tick.value ?? "";
      pick[i].textContent = Number.isFinite(tick.pixel)
        ? `✓ ${label} @ ${tick.pixel.toFixed(2)}` : t("定位 "+label,"Place "+label);
    });
  }
  $("dual-y").checked = dualY;
  $("start-calibration").textContent = dualY ? t("依次定位六个刻度","Place six ticks in order")
    : t("依次定位四个刻度","Place four ticks in order");
  $("calibration-help").textContent = dualY
    ? t("X 只标定一次，左、右 Y 轴分别输入两个刻度值。为每条曲线选轴后再导出。",
      "Calibrate X once and enter two tick values for each Y axis. Assign each curve to an axis before exporting.")
    : t("输入两轴的已知刻度值，用十字叉依次定位 X1、X2、Y1、Y2。已定位的点可微调。",
      "Enter the known tick values, then place X1, X2, Y1, and Y2. You can refine each tick after placing it.");
}

function updateRefine() {
  const tick = selectedTick ? tickAt(selectedTick) : null;
  $("pdf-refine").hidden = !tick?.position;
  if (!tick?.position) return;
  $("refine-label").textContent = t("微调 ","Refine ")+tickLabel(selectedTick);
  $("tick-position").value = Number(tick.pixel.toFixed(4));
}

function setTickPosition(pixel) {
  if (!selectedTick || !Number.isFinite(pixel) || !tickAt(selectedTick).position) return;
  const point = [...tickAt(selectedTick).position];
  point[selectedTick.axis === "x" ? 0 : 1] = pixel;
  setTickPoint(selectedTick,point);
}

function setTickPoint(ref, point) {
  if (!viewport || !point.every(Number.isFinite)) return;
  const tick = tickAt(ref);
  tick.position = point.map((value,i) => Math.max(0,Math.min(value,i ? viewport.height : viewport.width)));
  // Both directions move the marker. Only its relevant axis enters the fit.
  tick.pixel = tick.position[ref.axis === "x" ? 0 : 1];
  selectedTick = ref;
  controls[ref.axis].pick[ref.index].textContent = `✓ ${tickLabel(ref)} @ ${tick.pixel.toFixed(2)}`;
  updateControls(); drawOverlay(); drawMagnifier(tick.position);
}

function nudge(delta) {
  if (!selectedTick || !tickAt(selectedTick).position) return;
  setTickPosition(Number((tickAt(selectedTick).pixel+delta).toFixed(8)));
}

function updateControls() {
  $("project-save").disabled=!source || !page || !panels.size;
  $("project-load").disabled=!source || !page || exporting || importing;
  $("project-csv").disabled=!page || !panels.size || exporting || importing;
  $("vector-limit").hidden = !geometryLimited;
  $("page").disabled = $("jump-page").disabled = $("zoom").disabled = !doc;
  $("previous").disabled = !doc || pageNum <= 1;
  $("next").disabled = !doc || pageNum >= doc.numPages;
  $("crop").disabled = !viewport;
  $("raster").disabled = !page || !!rasterTask;
  $("start-calibration").disabled = !rect;
  $("candidate-tools").hidden = !candidates.length;
  $("select-recommended").disabled = !candidates.some(p => p.likelyCurve);
  $("deselect").disabled = !selected.size;
  const markerOnly = targetKind==="markers";
  $("pdf-extract-kind").value = targetKind;
  $("auto-legend").checked = autoLegend;
  $("marker-tools").hidden = $("marker-hint").hidden = !markerOnly;
  $("exclude-legend").disabled = !rect || excludedAreas.length>=12;
  $("clear-legend").disabled = !excludedAreas.length;
  if (markerOnly) {
    $("marker-hint").textContent = t(
      `每个标记导出一个中心，不连线、不补点。已排除 ${excludedMarkerCount} 个图例或框内标记。`,
      `One center per marker; no lines or added points. ${excludedMarkerCount} markers excluded by legend detection or drawn boxes.`);
  }
  $("svg").hidden = markerOnly;
  $("svg").disabled = markerOnly || !selected.size;
  $("csv-mode").disabled = !selected.size;
  const chosen = chosenCurves();
  const used = chosen.length && dualY ? ["x",...new Set(chosen.map(p => yKeyForCurve(p,curveAxes)))] : activeAxisKeys();
  axisMaps = Object.fromEntries(axisKeys.map(key => [key,calibrationMap(axes[key])]));
  const missing = used.filter(key => !axisMaps[key]);
  const missingNames = missing.map(key => axisCaption(key,dualY,language)).join(t("、",", "));
  const calibrated = !missing.length;
  $("csv-mode").value = csvPreference ?? (calibrated ? "physical" : "page");
  $("csv").disabled = $("csv-details").disabled = !selected.size || ($("csv-mode").value === "physical" && !calibrated);
  $("calibration-status").textContent = calibrated
    ? dualY ? t("所用坐标轴已标定。","The axes in use are calibrated.") : t("已完成 X、Y 轴标定。","X and Y axes are calibrated.")
    : t("待标定：","Still to calibrate: ")+missingNames;
  $("calibration").inert = !rect;
  const hasEstimate = chosen.some(p => p.origin === "outline");
  const hasPartial = chosen.some(p => p.partial);
  const exportStatus = calibrated
    ? dualY ? t("物理 CSV 已就绪，各曲线按所选 Y 轴计算。","Calibrated CSV is ready. Each curve uses its assigned Y axis.")
      : t("物理 CSV 已就绪。修改标定会同时更新本框内所有选中曲线。","Calibrated CSV is ready. Changing the calibration updates all selected curves.")
    : dualY && chosen.length
      ? t("物理 CSV 待标定："+missingNames+"。仍可导出 SVG 或页面坐标 CSV。",
        "Calibrated CSV still needs: "+missingNames+". SVG and page-coordinate CSV are available.")
      : t("SVG 无需标定；未标定时可导出页面坐标 CSV。","Export SVG or page-coordinate CSV without calibration.");
  $("export-summary").textContent = markerOnly
    ? calibrated ? t("按当前坐标标定导出标记中心。","Marker centers use the current calibration.")
      : t("标定后可导出物理坐标；未标定时可导出页面坐标。","Calibrate for physical coordinates, or export page coordinates.")
    : hasEstimate
    ? t("所选包含填充轮廓：SVG 保留轮廓，CSV 给出分段的估计中心线。 ",
      "SVG keeps the filled outlines; CSV contains estimated centerlines in separate segments. ")+
      (hasPartial ? t("“仅可靠片段”的曲线有未恢复区段；CSV 留空，不补点。 ",
        "Unrecovered sections remain blank in CSV; no points are added. ") : "")+exportStatus
    : exportStatus;
  updateRefine();
  updateLensCoordinates();
}

function drawOverlay() {
  if (!viewport) {
    overlay.replaceChildren();
    vectorLayer = annotationLayer = null;
    visibleVectors = [];
    return;
  }
  if (!vectorLayer) {
    vectorLayer = svgNode("g",{"pointer-events":"none"});
    annotationLayer = svgNode("g",{"pointer-events":"none"});
    overlay.append(vectorLayer,annotationLayer);
  }
  const visible = candidates.filter(p => hovered === null ? selected.has(p.id) : hovered === p.id);
  if (visible.length !== visibleVectors.length || visible.some((p,i) => p !== visibleVectors[i])) {
    // SVG markup is generated only by the typed geometry serializer, not by the PDF.
    vectorLayer.innerHTML = visible.length ? svgContents(visible,true) : "";
    visibleVectors = visible;
  }
  annotationLayer.replaceChildren();
  const box = mode==="legend" ? rect : draft ?? rect;
  if (box) {
    const outline = document.createElementNS(NS,"rect");
    for (const [k,v] of Object.entries({x:box.left,y:box.top,width:box.right-box.left,
      height:box.bottom-box.top,fill:draft && mode!=="legend" ? "#277dc025" : "none",stroke:"#2078c4",
      "stroke-width":1.3,"stroke-dasharray":"4 2","vector-effect":"non-scaling-stroke"})) outline.setAttribute(k,v);
    annotationLayer.append(outline);
  }
  if (targetKind==="markers") for (const mask of [...excludedAreas,...(draft && mode==="legend" ? [draft] : [])]) {
    annotationLayer.append(svgNode("rect",{class:"pdf-marker-exclusion",x:mask.left,y:mask.top,
      width:mask.right-mask.left,height:mask.bottom-mask.top,fill:"#f4932628",stroke:"#b76114",
      "stroke-width":1.3,"stroke-dasharray":"4 2","vector-effect":"non-scaling-stroke"}));
  }
  for (const key of activeAxisKeys()) axes[key].points.forEach((t,i) => {
    if (!t.position) return;
    const selected = selectedTick?.axis === key && selectedTick.index === i;
    const name = tickLabel({axis:key,index:i});
    const marker = crossMarker(t.position,name,selected ? "#d7264f" : key === "x" ? "#1769d1" : key === "yr" ? "#087c63" : "#7b48c8",selected);
    marker.dataset.tick = key.toUpperCase()+(i+1);
    marker.dataset.selected = String(selected);
    annotationLayer.append(marker);
  });
  drawAim();
}

function svgNode(tag, attrs) {
  const child = document.createElementNS(NS,tag);
  for (const [key,value] of Object.entries(attrs)) child.setAttribute(key,value);
  return child;
}

function crossMarker([x,y], label, color, emphasized) {
  // Keep the cross and label the same apparent size at any page zoom.
  const unit = viewport.width/Math.max(1,overlay.clientWidth);
  const group = svgNode("g",{transform:`translate(${x} ${y}) scale(${unit})`,"pointer-events":"none"});
  const size = emphasized ? 11 : 7;
  const commands = `M ${-size} 0 H ${size} M 0 ${-size} V ${size}`;
  if (emphasized) {
    group.append(svgNode("circle",{r:size+3,fill:"none",stroke:"white","stroke-width":3.5}),
      svgNode("circle",{r:size+3,fill:"none",stroke:color,"stroke-width":1.5}));
  }
  group.append(svgNode("path",{d:commands,stroke:"white","stroke-width":4,fill:"none"}),
    svgNode("path",{d:commands,stroke:color,"stroke-width":emphasized ? 2.2 : 1.6,fill:"none"}));
  const text = svgNode("text",{x:size+5,y:-size-2,fill:color,stroke:"white","stroke-width":3,
    "paint-order":"stroke fill","stroke-linejoin":"round","font-size":11,"font-weight":700});
  text.textContent = label;
  group.append(text);
  return group;
}

function drawAim() {
  overlay.querySelector("#pdf-aim")?.remove();
  if (!viewport || mode !== "calibrate" || !activeTick || !aimPoint) return;
  const aim = crossMarker(aimPoint,tickLabel(activeTick),"#116885",true);
  aim.id = "pdf-aim";
  annotationLayer.append(aim);
}

function drawLensReticle(ctx) {
  const size = magnifier.width, mid = size/2;
  const color = mode === "calibrate" && aimPoint ? "#116885" : selectedTick ? "#d7264f" : "#10487c";
  ctx.beginPath(); ctx.moveTo(mid,0); ctx.lineTo(mid,size); ctx.moveTo(0,mid); ctx.lineTo(size,mid);
  ctx.strokeStyle = "rgba(255,255,255,.94)"; ctx.lineWidth = 3; ctx.stroke();
  ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.stroke();
  ctx.beginPath(); ctx.arc(mid,mid,3.6,0,Math.PI*2);
  ctx.fillStyle = "rgba(255,255,255,.88)"; ctx.fill();
  ctx.lineWidth = 1.5; ctx.stroke();
}

const coordinateRows = [...$("magnifier-data").querySelectorAll("[data-coordinate]")].map(row =>
  ({row,key:row.dataset.coordinate, label:row.querySelector("dt"), value:row.querySelector("dd")}));

function updateLensCoordinates() {
  const point = viewport ? lensPoint : null;
  $("magnifier-position").textContent = point ? `${point[0].toFixed(2)}, ${point[1].toFixed(2)} pt`
    : t("页面坐标（pt）","Page coordinates (pt)");
  const inPlot = point && rect && point[0] >= rect.left && point[0] <= rect.right &&
    point[1] >= rect.top && point[1] <= rect.bottom;
  let any = false;
  for (const {row,key,label,value} of coordinateRows) {
    const position = inPlot && (key !== "yr" || dualY)
      ? calibratedAxisValue(axisMaps[key],axes[key].scale,point[key === "x" ? 0 : 1]) : null;
    row.hidden = position === null;
    value.textContent = row.hidden ? "" : String(Number(position.toPrecision(7)));
    if (key === "y") label.textContent = dualY ? t("左 Y","Left Y") : "Y";
    any ||= !row.hidden;
  }
  $("magnifier-data").hidden = !any;
}

function drawMagnifier(point = lensPoint) {
  lensPoint = point;
  updateLensCoordinates();
  const serial = ++lensGeneration;
  clearTimeout(lensTimer);
  lensTask?.cancel();
  const ctx = magnifier.getContext("2d");
  const size = magnifier.width, side = 17;
  magnifier.dataset.sharp = "false";
  ctx.fillStyle = "#f0f4fa"; ctx.fillRect(0,0,size,size);
  if (!point || !viewport || !paper.width || !paper.height) return;
  const sx = paper.width/viewport.width, sy = paper.height/viewport.height;
  ctx.drawImage(paper,(point[0]-side/2)*sx,(point[1]-side/2)*sy,side*sx,side*sy,0,0,size,size);
  drawLensReticle(ctx);
  if (!page || !magnifier.getBoundingClientRect().width) return;
  // Keep mouse movement cheap. Once it pauses, render only the lens region
  // from the PDF rather than enlarging the already-rasterized preview.
  const lensPage = page, layerConfig = optionalContent;
  lensTimer = setTimeout(async () => {
    if (serial !== lensGeneration || (embedded && window.frameElement?.hidden)) return;
    const scale = size/side, canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    let task;
    try {
      task = lensTask = lensPage.render({canvasContext:canvas.getContext("2d"),
        viewport:lensPage.getViewport({scale}),
        transform:[1,0,0,1,size/2-point[0]*scale,size/2-point[1]*scale],
        annotationMode:pdfjs.AnnotationMode.DISABLE,optionalContentConfigPromise:Promise.resolve(layerConfig),
        background:"#fff"});
      await task.promise;
      if (serial !== lensGeneration) return;
      ctx.drawImage(canvas,0,0); drawLensReticle(ctx);
      magnifier.dataset.sharp = "true";
    } catch {
      // Fast preview remains usable if the lens was cancelled or cannot render.
    } finally {
      if (lensTask === task) lensTask = null;
      canvas.width = canvas.height = 0;
    }
  },85);
}

function renderCurveNames() {
  const chosen = chosenCurves();
  $("curve-name-editor").hidden = !chosen.length;
  $("assign-axes-by-style").hidden = !dualY || targetKind==="markers" || !chosen.some(p => p.origin !== "outline");
  $("curve-names").replaceChildren(...chosen.map((path,index) => {
    const row = node("div",{class:"curve-name-row"});
    const label = node("label",{class:"curve-name-entry"});
    const badge = node("span",{class:"curve-name-badge",title:path.color},path.origin==="marker" ? path.color.toUpperCase() : `#${path.id}`);
    const swatch = node("i",{class:"swatch","aria-hidden":"true"});
    swatch.style.borderTopColor = path.color;
    swatch.style.borderTopStyle = path.dash.length || path.origin === "outline" ? "dashed" : "solid";
    badge.prepend(swatch);
    const fallback = defaultCurveName(index,language);
    const input = node("input",{type:"text",maxlength:"120",autocomplete:"off",
      placeholder:fallback,"aria-label":t(`${fallback}的名称（#${path.id}）`,`Name for ${fallback} (#${path.id})`),
      "data-name-id":path.id,"data-name-color":path.color});
    input.value = curveNames.get(path.id) ?? "";
    input.addEventListener("input",() => {
      if (input.value) curveNames.set(path.id,input.value);
      else curveNames.delete(path.id);
    });
    input.addEventListener("focus",() => { hovered = path.id; drawOverlay(); });
    input.addEventListener("blur",() => { if (hovered === path.id) hovered = null; drawOverlay(); });
    label.append(badge,input);
    row.append(label);
    if (dualY) {
      const sideLabel = () => {
        const name = input.value.trim() || fallback;
        return t(name+"的 Y 轴","Y axis for "+name);
      };
      const side = node("select",{"aria-label":sideLabel(),
        "data-y-axis-id":path.id,"data-y-axis-color":path.color,"data-y-axis-dashed":String(!!path.dash.length)});
      side.append(node("option",{value:"y"},t("左 Y","Left Y")),node("option",{value:"yr"},t("右 Y","Right Y")));
      side.value = yKeyForCurve(path,curveAxes);
      side.addEventListener("change",() => { curveAxes.set(path.id,side.value); updateControls(); });
      input.addEventListener("input",() => side.setAttribute("aria-label",sideLabel()));
      row.append(side);
    }
    return row;
  }));
}

const markerKindLabel = ({kind,appearance}) => {
  const label=({
    circle:t("圆形","Circle"),square:t("方形","Square"),diamond:t("菱形","Diamond"),
    plus:t("加号","Plus"),cross:t("叉号","Cross"),
  })[kind];
  return appearance==="outline" && ["circle","square","diamond"].includes(kind)
    ? label+t(" · 空心"," · outline") : label;
};

function refreshCandidates(keepSelection = true) {
  if (!rect) { candidates=[]; excludedMarkerCount=0; }
  else if (targetKind==="markers") {
    const found = markerCandidates(markers,paths,rect,{text:autoLegend ? markerLabels : [],excluded:excludedAreas});
    candidates = found.candidates;
    excludedMarkerCount = found.excludedCount;
  } else candidates = candidatesInRect(paths,rect,outlines);
  selected = new Set(keepSelection ? candidates.filter(p=>selected.has(p.id)).map(p=>p.id) : []);
  hovered = null;
}

function updateList() {
  const recommended = candidates.filter(p => p.likelyCurve).length;
  const showAll = $("all-candidates").checked || !recommended;
  const shown = candidates.filter(p => showAll || p.likelyCurve || selected.has(p.id)).slice(0,120);
  const syncSummary = () => {
    let summary = !rect ? t("框选后可按颜色和线型选择。","Select curves by color and line style after choosing a subplot.") : candidates.length
      ? (recommended ? t(recommended+(targetKind==="markers" ? " 组推荐标记" : " 条推荐曲线"),recommended+" recommended") : t("未筛出明确的候选","No clear matches"))+
        t(` · 已选 ${selected.size} 条`,` · ${selected.size} selected`)
      : targetKind==="markers" ? t("框内没有可识别的矢量标记。可重新框选或转为图片提取。",
        "No supported vector markers in this area. Select another area or switch to image tracing.")
      : t("框内没有可提取的矢量曲线。可重新框选，或转为图片提取。",
        "No extractable vector curves in this area. Select another area or switch to image tracing.");
    if (showAll && candidates.length > recommended) summary +=
      " · "+(candidates.length-recommended)+t(" 个其它图元"," other objects");
    if (showAll && candidates.length > shown.length) summary += t("（最多显示 120 项）"," (up to 120 shown)");
    $("candidate-summary").textContent = summary;
  };
  syncSummary();
  $("candidates").replaceChildren(...shown.map(p => {
    const item = node("li");
    const check = node("input",{type:"checkbox","data-path-id":p.id,"data-color":p.color,
      "data-origin":p.origin ?? "stroke","data-inset":String(p.inset)});
    check.checked = selected.has(p.id);
    if (p.partial) check.dataset.partial = "true";
    const swatch = node("i",{class:"swatch","aria-hidden":"true"});
    swatch.style.borderTopColor = p.color;
    swatch.style.borderTopStyle = p.dash.length || p.origin === "outline" ? "dashed" : "solid";
    const label = node("label");
    const kind = p.origin==="marker" ? markerKindLabel(p)
      : p.origin === "outline" ? p.partial ? t("估计中心 · 仅可靠片段","Estimated centerline · reliable fragments only")
      : t("轮廓 · 估计中心","Outline · estimated centerline") : p.dash.length ? t("虚线","Dashed") : t("实线","Solid");
    label.append(check,swatch,document.createTextNode(`${p.color.toUpperCase()} · ${kind}${p.inset ? t(" · 内嵌图"," · Inset") : ""}`));
    check.addEventListener("change",() => {
      if (check.checked) selected.add(p.id);
      else selected.delete(p.id);
      syncSummary();
      renderCurveNames(); updateControls(); drawOverlay();
    });
    const focus = () => { hovered = p.id; drawOverlay(); };
    const blur = () => { if (hovered === p.id) hovered = null; drawOverlay(); };
    item.addEventListener("pointerenter",focus); item.addEventListener("pointerleave",blur);
    check.addEventListener("focus",focus); check.addEventListener("blur",blur);
    const segments = p.runs.length+t(" 段",p.runs.length===1 ? " segment" : " segments");
    item.append(label,node("small",{},p.origin==="marker" ? p.runs.length+t(" 点",p.runs.length===1 ? " point" : " points")
      : p.origin === "outline" ? segments : `#${p.id} · ${segments}`));
    return item;
  }));
  renderCurveNames(); updateControls();
}

function resetSelection() {
  rect = draft = drag = hovered = tickDrag = null;
  candidates = []; selected = new Set(); curveNames = new Map();
  excludedAreas = []; excludedMarkerCount = 0;
  dualY = false; curveAxes = new Map();
  $("all-candidates").checked = false;
  $("calibration").open = false;
  axes = emptyCalibration();
  csvPreference = selectedTick = null; sequential = false;
  populateCalibration(); setMode("crop"); updateList(); drawOverlay(); drawMagnifier(null);
}

function rememberPage() {
  if (!viewport || !page) return;
  const work=structuredClone({
    rect,selected:[...selected],curveNames:[...curveNames],dualY,curveAxes:[...curveAxes],axes,zoom:$("zoom").value,
    targetKind,autoLegend,excludedAreas:[...excludedAreas],
    scroll:[viewer.scrollLeft,viewer.scrollTop],showAll:$("all-candidates").checked,
    calibrationOpen:$("calibration").open,csvPreference,snap:$("snap-ticks").checked,selectedTick,
  });
  pageWork.set(pageNum,work);
  if (panels.has(activePanel)) panels.get(activePanel).work=work;
}

const panelTitle=p=>p.name.trim() || t("子图 ","Subplot ")+p.id;
function panelList() {
  $("subplot-tools").hidden=!panels.size;
  const current=panels.get(activePanel);
  const list=$("subplot-list");
  list.replaceChildren(...[...panels.values()].map(p=>node("option",{value:p.id},t("页 ","p. ")+p.page+" · "+panelTitle(p))));
  if (!current) list.prepend(node("option",{value:""},t("选择子图…","Select a subplot…")));
  list.value=current ? String(current.id) : "";
  $("subplot-name").value=current?.name ?? "";
  $("subplot-name").placeholder=current ? t("子图 ","Subplot ")+current.id : "";
  $("subplot-name").disabled=$("subplot-remove").disabled=!current;
}

function restorePage(work) {
  if (!work) return;
  rect = work.rect;
  axes = structuredClone(work.axes);
  targetKind = work.targetKind;
  autoLegend = work.autoLegend;
  excludedAreas = structuredClone(work.excludedAreas);
  selected = new Set(work.selected);
  refreshCandidates();
  curveNames = new Map(work.curveNames);
  dualY = work.dualY;
  curveAxes = new Map(work.curveAxes);
  csvPreference = work.csvPreference;
  selectedTick = work.selectedTick;
  $("all-candidates").checked = work.showAll;
  $("calibration").open = work.calibrationOpen;
  $("snap-ticks").checked = work.snap;
  populateCalibration(); setMode(rect ? "inspect" : "crop"); updateList(); drawOverlay();
}

function pointerPoint(event) {
  const bounds = overlay.getBoundingClientRect();
  return [Math.max(0,Math.min(viewport.width,(event.clientX-bounds.left)*viewport.width/bounds.width)),
    Math.max(0,Math.min(viewport.height,(event.clientY-bounds.top)*viewport.height/bounds.height))];
}

function bounds(a,b) {
  return {left:Math.min(a[0],b[0]),top:Math.min(a[1],b[1]),right:Math.max(a[0],b[0]),bottom:Math.max(a[1],b[1])};
}

function calibrationHit(point) {
  const radius = 13 * viewport.width / Math.max(1,overlay.clientWidth);
  return ticks().filter(t => tickAt(t).position)
    .map(t => ({t,distance:Math.hypot(...tickAt(t).position.map((x,i) => x-point[i]))}))
    .sort((a,b) => a.distance-b.distance).find(p => p.distance <= radius)?.t ?? null;
}

function proposedTick(point) {
  const axis = dualY && activeTick.axis === "y" ? "yl" : activeTick.axis;
  return $("snap-ticks").checked ? snapVectorTick(paths,point,axis,rect) : null;
}

overlay.addEventListener("pointerdown",event => {
  if (!viewport || event.button !== 0 || !event.isPrimary) return;
  const point = pointerPoint(event);
  if (mode === "calibrate" && activeTick) {
    const ref = activeTick;
    const snap = proposedTick(point);
    overlay.focus({preventScroll:true});
    const tickOrder = ticks();
    const next = sequential ? tickOrder.findIndex(t => t.axis === ref.axis && t.index === ref.index)+1 : tickOrder.length;
    if (next < tickOrder.length) {
      setMode("calibrate",tickOrder[next]);
      const upcoming = activeTick;
      status(() => t(`${tickLabel(ref)} 已记录${snap ? "（已吸附）" : ""}。请点击 ${tickLabel(upcoming)}。`,
        `${tickLabel(ref)} placed${snap ? " (snapped)" : ""}. Click ${tickLabel(upcoming)} next.`));
    } else {
      sequential = false; setMode("inspect");
      status(() => t(`${tickLabel(ref)} 已定位${snap ? "并吸附" : ""} · 可拖动或按方向键微调。`,
        `${tickLabel(ref)} placed${snap ? " (snapped)" : ""}. Drag or use the arrow keys to refine it.`));
    }
    setTickPoint(ref,snap?.point ?? point);
  } else if (mode === "crop" || mode === "legend") {
    drag = {point,id:event.pointerId,kind:mode};
    overlay.setPointerCapture(event.pointerId);
    draft = bounds(point,point); drawOverlay();
  } else {
    selectedTick = calibrationHit(point);
    if (selectedTick) {
      overlay.focus({preventScroll:true});
      tickDrag = {id:event.pointerId,ref:selectedTick,start:point,original:[...tickAt(selectedTick).position],
        x:event.clientX,y:event.clientY,moved:false};
      overlay.setPointerCapture(event.pointerId);
      const ref = selectedTick;
      status(() => t(`${tickLabel(ref)} 已选 · 四个方向键移动 1 pt，Shift + 方向键移动 0.1 pt。`,
        `${tickLabel(ref)} selected. Use the arrow keys to move it by 1 pt, or hold Shift for 0.1 pt.`));
    }
    updateRefine(); drawOverlay(); drawMagnifier(selectedTick ? tickAt(selectedTick).position : point);
  }
});
overlay.addEventListener("pointermove",event => {
  if (!viewport) return;
  const point = pointerPoint(event);
  if (tickDrag?.id === event.pointerId) {
    if (!tickDrag.moved && Math.hypot(event.clientX-tickDrag.x,event.clientY-tickDrag.y) < 3) return;
    tickDrag.moved = true;
    setTickPoint(tickDrag.ref,tickDrag.original.map((value,i) => value+point[i]-tickDrag.start[i]));
    return;
  }
  overlay.classList.toggle("pdf-tick-hover",mode === "inspect" && !!calibrationHit(point));
  if (mode === "calibrate" && activeTick) {
    aimPoint = proposedTick(point)?.point ?? point;
    drawAim(); drawMagnifier(aimPoint);
  } else drawMagnifier(point);
  if (drag?.id !== event.pointerId) return;
  draft = bounds(drag.point,point); drawOverlay();
});
overlay.addEventListener("pointerup",event => {
  if (tickDrag?.id === event.pointerId) { tickDrag = null; return; }
  if (drag?.id !== event.pointerId) return;
  const area = bounds(drag.point,pointerPoint(event));
  const {kind} = drag;
  drag = draft = null;
  if (area.right-area.left < 3 || area.bottom-area.top < 3) { drawOverlay(); return; }
  if (kind==="legend") {
    if (rect && excludedAreas.length<12) {
      excludedAreas.push(area);
      refreshCandidates();
    }
    setMode("inspect"); updateList(); drawOverlay();
    status(() => t("已更新图例排除，原有坐标标定保持不变。",
      "Legend exclusions updated. Axis calibration is unchanged."));
    return;
  }
  if (panels.size>=MAX_PANELS) {
    status(()=>t("项目子图数量已达上限。","Subplot limit reached."),true); return;
  }
  rememberPage();
  resetSelection();
  rect = area;
  while (panels.has(nextPanel)) nextPanel++;
  activePanel=nextPanel++;
  panels.set(activePanel,{id:activePanel,name:"",page:pageNum,work:null});
  lastPanel.set(pageNum,activePanel); panelList();
  refreshCandidates(false);
  setMode("inspect"); updateList(); drawOverlay();
  if (candidates.length) status(() => t("请选择数据。鼠标移到候选上可预览。",
    "Choose data from the list. Hover over a candidate to preview it."));
  else status(() => targetKind==="markers" ? t("框内没有可识别的矢量标记。","No supported vector markers in this area.")
    : t("框内没有可提取的矢量曲线，可以转为图片提取。","No vector curves in this area. You can switch to image tracing."),true);
});
function cancelPointer(id) {
  if (tickDrag && (id === undefined || tickDrag.id === id)) {
    const {ref,original,moved} = tickDrag;
    tickDrag = null;
    if (moved) setTickPoint(ref,original);
  }
  if (drag && (id === undefined || drag.id === id)) { drag = draft = null; drawOverlay(); }
}
// Chrome can release capture mid-drag while still delivering the regular
// pointer stream to the SVG. Only cancel on a real cancellation or an
// outside release, not on lostpointercapture alone.
overlay.addEventListener("pointercancel",event => cancelPointer(event.pointerId));
window.addEventListener("pointerup",event => {
  if (!overlay.contains(event.target)) cancelPointer(event.pointerId);
});
window.addEventListener("blur",() => cancelPointer());
overlay.addEventListener("pointerleave",event => {
  if (!event.buttons) cancelPointer(event.pointerId);
  overlay.classList.remove("pdf-tick-hover");
  if (aimPoint) { aimPoint = null; drawAim(); }
  drawMagnifier(selectedTick ? tickAt(selectedTick).position ?? null : null);
});

function previewFailure(error) { status(() => t("预览失败：","Preview failed: ")+error.message,true); }

window.addEventListener("keydown",event => {
  if (event.defaultPrevented || event.isComposing ||
    event.target.closest?.("input,textarea,select,[contenteditable]:not([contenteditable=false])")) return;
  if (event.key==="Escape" && mode==="legend") {
    event.preventDefault(); cancelPointer(); setMode("inspect"); drawOverlay();
    status(() => t("已退出图例框选。","Legend selection cancelled.")); return;
  }
  if (event.key === "Escape" && mode === "calibrate") {
    event.preventDefault();
    sequential = false; setMode("inspect");
    drawMagnifier(selectedTick ? tickAt(selectedTick).position : null);
    status(() => t("已退出刻度定位。","Tick placement cancelled.")); return;
  }
  if (!selectedTick || mode === "crop" || tickDrag || event.ctrlKey || event.altKey || event.metaKey ||
    !tickAt(selectedTick).position || !Object.hasOwn(direction,event.key)) return;
  event.preventDefault();
  aimPoint = null;
  const step = event.shiftKey ? .1 : 1;
  setTickPoint(selectedTick,tickAt(selectedTick).position.map((value,i) =>
    direction[event.key][i] ? Number((value+direction[event.key][i]*step).toFixed(8)) : value));
});

async function renderPreview() {
  if (!viewport || !page || (embedded && window.frameElement?.hidden)) return;
  const serial = ++renderGeneration;
  if (renderTask) {
    renderTask.cancel();
    await renderTask.promise.catch(() => {});
  }
  if (serial !== renderGeneration || !viewport) return;
  const fit = Math.max(150,$("viewport").clientWidth-36)/viewport.width;
  const display = Math.min(4096/Math.max(viewport.width,viewport.height),fit*Number($("zoom").value));
  const scale = Math.min(display*Math.min(devicePixelRatio,3),4096/Math.max(viewport.width,viewport.height),
    Math.sqrt(10_000_000/(viewport.width*viewport.height)));
  stack.style.width = `${viewport.width*display}px`;
  stack.style.height = `${viewport.height*display}px`;
  drawOverlay();
  const pixels = page.getViewport({scale});
  paper.width = Math.ceil(pixels.width); paper.height = Math.ceil(pixels.height);
  const current = renderTask = page.render({canvasContext:paper.getContext("2d"),viewport:pixels,
    annotationMode:pdfjs.AnnotationMode.DISABLE,optionalContentConfigPromise:Promise.resolve(optionalContent),
    background:"#fff"});
  try {
    await current.promise;
    if (serial === renderGeneration) drawMagnifier(lensPoint ?? (selectedTick ? tickAt(selectedTick).position : null));
  }
  catch (error) { if (serial === renderGeneration && error.name !== "RenderingCancelledException") throw error; }
  finally { if (renderTask === current) renderTask = null; }
}

function clearPage() {
  ++renderGeneration;
  edgeWheel = null;
  renderTask?.cancel();
  rasterTask?.cancel();
  rasterTask = null;
  page = viewport = null; paths = []; outlines = []; markers = []; markerLabels = []; warnings = []; geometryLimited = false;
  stack.hidden = true; $("empty").hidden = false;
  resetSelection();
}

async function pageData(pdfPage,view,layer) {
  const ops=await pdfPage.getOperatorList({annotationMode:pdfjs.AnnotationMode.DISABLE});
  const data=extractPaths(ops,{OPS:pdfjs.OPS,viewport:view,optionalContent:layer});
  let labels=[];
  if (data.markers.length) {
    try { labels=markerTextBoxes((await pdfPage.getTextContent()).items,view); }
    catch { /* Without usable legend text, drawn exclusions still work. */ }
  }
  return {...data,labels};
}

async function showPage(number, {enterAtBottom = false,panelId,skipRemember=false} = {}) {
  if (!doc || !Number.isInteger(number) || number < 1 || number > doc.numPages) {
    $("page").value = pageNum;
    return;
  }
  if (number === pageNum && viewport && panelId===undefined) return;
  if (!skipRemember) rememberPage();
  const serial = ++pageGeneration;
  activePanel=panelId ?? lastPanel.get(number) ?? null;
  if (activePanel!==null) lastPanel.set(number,activePanel);
  const work = panels.get(activePanel)?.work ?? pageWork.get(number);
  panelList();
  if (number===pageNum && viewport && panelId!==undefined && work) {
    // Both subplots use the same unzoomed page geometry. Switching does not
    // require parsing the PDF operators a second time.
    cancelPointer(); resetSelection(); restorePage(work); drawOverlay();
    const zoomChanged=$("zoom").value!==work.zoom;
    $("zoom").value=work.zoom;
    if (zoomChanged) await renderPreview().catch(previewFailure);
    if (serial===pageGeneration) {
      viewer.scrollTo(...work.scroll);
      status(()=>t("已恢复子图的选区、曲线和标定。","Subplot, curve selection, and calibration restored."));
    }
    return;
  }
  clearPage();
  pageNum = number; $("page").value = number; $("zoom").value = work?.zoom ?? "1";
  updateControls(); status(() => t(`正在读取第 ${number} 页…`,`Loading page ${number}…`));
  try {
    const currentPage = await doc.getPage(number);
    const currentView = currentPage.getViewport({scale:1});
    if (![currentView.width,currentView.height].every(n => Number.isFinite(n) && n >= 1 && n <= 100000)) {
      throw new Error(t("PDF 页面尺寸超出原型支持范围。","The PDF page dimensions exceed this prototype's limits."));
    }
    if (serial !== pageGeneration) return;
    // Consume the operator list in unzoomed page coordinates, before rendering.
    let vectors;
    try { vectors = await pageData(currentPage,currentView,optionalContent); }
    catch (error) { if (serial===pageGeneration) warnings = [error.message]; }
    if (serial!==pageGeneration) return;
    if (vectors) {
      ({paths,outlines,markers,warnings,limited:geometryLimited,labels:markerLabels} = vectors);
    }
    page = currentPage; viewport = currentView;
    overlay.setAttribute("viewBox",`0 0 ${viewport.width} ${viewport.height}`);
    stack.hidden = false; $("empty").hidden = true;
    restorePage(work);
    drawOverlay(); updateControls();
    await renderPreview();
    if (serial === pageGeneration) {
      viewer.scrollTo(...(work?.scroll ?? [0,enterAtBottom ? viewer.scrollHeight : 0]));
      const hasVectors = !!(paths.length || outlines.length || markers.length), skipped = !!warnings.length;
      const limited = geometryLimited;
      status(() => hasVectors
        ? t(`第 ${number} 页已加载。`,`Page ${number} loaded. `)+
          (work?.rect ? t("已恢复本页的框选、选择和标定。","Plot area, curve selection, and calibration restored.")
            : t("拖动框选一个子图。","Drag a box around one subplot."))+
          (skipped ? t("有部分图元未解析。"," Some objects could not be read.") : "")
        : limited ? t(`第 ${number} 页预览已加载，可转为图片提取。`,`Page ${number} preview loaded. You can switch to image tracing.`)
        : t(`第 ${number} 页没有可用的矢量曲线，可转为图片提取。`,
          `No usable vector curves on page ${number}. You can switch to image tracing.`),!hasVectors);
    }
  } catch (error) {
    if (serial === pageGeneration) { clearPage(); status(() => t("无法打开该页面：","Could not open this page: ")+error.message,true); }
  }
}

viewer.addEventListener("wheel",event => {
  if (!viewport || !doc || drag || tickDrag || event.ctrlKey || event.metaKey || event.shiftKey ||
      Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
    edgeWheel = null;
    return;
  }
  const side = event.deltaY > 0 ? 1 : -1;
  const maxTop = Math.max(0,viewer.scrollHeight-viewer.clientHeight);
  const atEdge = side > 0 ? viewer.scrollTop >= maxTop-1 : viewer.scrollTop <= 1;
  const target = pageNum+side;
  if (!atEdge || target < 1 || target > doc.numPages) { edgeWheel = null; return; }
  event.preventDefault();
  const now = performance.now();
  if (now < wheelCooldown) { edgeWheel = null; return; }
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewer.clientHeight : 1;
  const amount = Math.abs(event.deltaY)*scale;
  if (!edgeWheel || edgeWheel.page !== pageNum || edgeWheel.side !== side || now-edgeWheel.at > 540) {
    edgeWheel = {page:pageNum,side,at:now,count:1,amount};
    return;
  }
  edgeWheel.at = now;
  edgeWheel.count++;
  edgeWheel.amount += amount;
  // The first wheel pulse at an edge arms it; one hard flick does not turn a page.
  if (edgeWheel.count >= 2 && edgeWheel.amount >= 90) {
    edgeWheel = null;
    wheelCooldown = now+650;
    void showPage(target,{enterAtBottom:side < 0});
  }
},{passive:false});

async function openFile(file) {
  if (!file) return;
  if (file.size < 8 || file.size > limit) {
    status(() => t("请选择 80 MiB 以内的 PDF。","Choose a PDF no larger than 80 MiB."),true); return;
  }
  const generation = ++fileGeneration;
  ++pageGeneration;
  targetKind="paths";
  autoLegend=true;
  clearPage();
  pageWork.clear(); panels.clear(); lastPanel.clear(); activePanel=null; nextPanel=1; source=null; panelList();
  const old = loadingTask;
  loadingTask = doc = null; pageNum = 1; $("page-count").textContent = "/ —";
  $("page").value = 1; $("filename").textContent = file.name; $("filename").title = file.name;
  updateControls(); status(() => t("正在打开本地 PDF…","Opening local PDF…"));
  try {
    if (old) await old.destroy().catch(() => {});
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (generation !== fileGeneration) return;
    if (!new TextDecoder().decode(bytes.subarray(0,1024)).includes("%PDF-")) {
      status(() => t("该文件不是 PDF。","This file is not a PDF."),true); return;
    }
    const digest=globalThis.crypto?.subtle ? await crypto.subtle.digest("SHA-256",bytes) : null;
    pdfjs ??= await import(pdfModule("pdf"));
    if (generation !== fileGeneration) return;
    pdfjs.GlobalWorkerOptions.workerSrc = pdfModule("pdf.worker").href;
    const task = loadingTask = pdfjs.getDocument({data:bytes,enableXfa:false,isEvalSupported:false,
      cMapUrl:new URL("cmaps/",assetRoot).href,cMapPacked:true,
      standardFontDataUrl:new URL("standard_fonts/",assetRoot).href,wasmUrl:new URL("wasm/",assetRoot).href,
      iccUrl:new URL("iccs/",assetRoot).href,maxImageSize:16_000_000,
      canvasMaxAreaInBytes:40_000_000,verbosity:0});
    task.onPassword = () => { void task.destroy().catch(() => {}); };
    const pdf = await task.promise;
    const layerConfig = await pdf.getOptionalContentConfig();
    if (generation !== fileGeneration) return;
    doc = pdf; name = file.name; optionalContent = layerConfig;
    source=digest && {name,sha256:Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join(""),pages:pdf.numPages};
    $("page").max = pdf.numPages; $("page-count").textContent = `/ ${pdf.numPages}`;
    await showPage(1);
  } catch (error) {
    if (generation === fileGeneration) {
      if (loadingTask && !loadingTask.destroyed) void loadingTask.destroy().catch(() => {});
      status(() => t("无法读取 PDF（加密文件请先解锁）：","Could not read the PDF (unlock protected files first): ")+error.message,true);
    }
  }
}

async function download(content, filename) {
  // The packaged PDF frame is same-origin with the native bridge.
  let nativeSave;
  try { nativeSave = window.parent.SciDigitizerDesktop?.saveBlob; } catch { /* Cross-origin embedding. */ }
  if (nativeSave) return await nativeSave(content,{fileName:filename});
  const url = URL.createObjectURL(content);
  node("a",{href:url,download:filename}).click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
  return true;
}

// Resolve saved IDs against the original PDF, processing one page at a time.
// Never trust exported coordinates from a project file or apply another
// panel's axes merely because two paths happen to use the same PDF ID.
async function visitProject(items,visit) {
  const pdf=doc, layer=optionalContent;
  let pageIndex=0, data, view;
  for (const p of [...items].sort((a,b)=>a.page-b.page)) {
    if (p.page!==pageIndex) {
      const sheet=await pdf.getPage(p.page);
      view=sheet.getViewport({scale:1});
      data=await pageData(sheet,view,layer);
      pageIndex=p.page;
    }
    if (doc!==pdf) throw Error(t("PDF 已更换。","The PDF has changed."));
    const w=p.work;
    try {
      if ([w.rect,...w.excludedAreas].some(b=>b.right>view.width+.001 || b.bottom>view.height+.001) ||
          axisKeys.some(k=>w.axes[k].points.some(t=>t.position &&
            (t.position[0]>view.width+.001 || t.position[1]>view.height+.001))))
        throw Error(t("选区超出原页。","The plot area exceeds the page."));
      const all=w.targetKind==="markers" ? markerCandidates(data.markers,data.paths,w.rect,
        {text:w.autoLegend?data.labels:[],excluded:w.excludedAreas}).candidates : candidatesInRect(data.paths,w.rect,data.outlines);
      const ids=new Set(w.selected), chosen=all.filter(c=>ids.has(c.id));
      if (chosen.length!==ids.size) throw Error(t("未找到原来选中的曲线。","A selected curve could not be recovered."));
      visit?.(p,chosen);
    } catch (error) { throw Error(t("页 ","p. ")+p.page+" · "+panelTitle(p)+": "+error.message); }
  }
}

function snapshotPanels() {
  rememberPage();
  return structuredClone([...panels.values()]);
}
async function saveProject() {
  if (!source || !page || !panels.size) return;
  const items=snapshotPanels();
  const file=new Blob([JSON.stringify(projectRecord(source,items,activePanel ?? items[0].id))],{type:"application/json"});
  if (file.size>MAX_BYTES) { status(()=>t("项目文件过大。","Project file is too large."),true); return; }
  try {
    if (await download(file,name.replace(/\.pdf$/i,"")+"-subplots.json"))
      status(()=>t("已导出子图项目。请保留原 PDF。","Project exported. Keep the original PDF."));
  } catch (error) { status(()=>error.message,true); }
}

async function importProject(file) {
  if (!file || !source || !page || importing || exporting) return;
  const pdf=doc;
  importing=true; updateControls();
  try {
    if (file.size>MAX_BYTES) throw Error(t("项目文件超过 8 MiB。","Project file exceeds 8 MiB."));
    const value=JSON.parse(await file.text());
    if (doc!==pdf) return;
    let items;
    try { items=readProject(value,source); }
    catch (e) { throw Error(e.message==="source" ? t("PDF 内容不匹配，请打开保存项目时使用的原 PDF。","PDF mismatch: open the original PDF first.") :
      t("无效或不支持的 PDF 项目文件。","Invalid or unsupported PDF project file.")); }
    await visitProject(items);
    if (doc!==pdf || (panels.size && !window.confirm(t("用此项目替换当前子图？","Replace the current subplots with this project?")))) return;
    pageWork.clear(); panels.clear(); lastPanel.clear();
    for (const p of items) { panels.set(p.id,p); lastPanel.set(p.page,p.id); }
    nextPanel=Math.max(...panels.keys())+1;
    if (nextPanel>=1e9-MAX_PANELS) { nextPanel=1; while (panels.has(nextPanel)) nextPanel++; }
    const focus=panels.get(value.active);
    await showPage(focus.page,{panelId:focus.id,skipRemember:true});
  } catch (error) { if (doc===pdf) status(()=>error.message,true); }
  finally { importing=false; updateControls(); }
}

async function saveAllCsv() {
  if (exporting || importing || !page) return;
  const items=snapshotPanels(), pdf=doc;
  const count=items.reduce((sum,p)=>sum+p.work.selected.length,0);
  if (!count) { status(()=>t("请先选择曲线。","Select curves first."),true); return; }
  exporting=true; updateControls();
  try {
    const byId=new Map();
    await visitProject(items,(p,chosen)=>{
      if (!chosen.length) return;
      const maxRows=Math.max(...chosen.map(c=>c.runs.reduce((n,r)=>n+r.length,0)+(c.origin==="marker"?0:c.runs.length-1)));
      if (maxRows*count>1_500_000) throw Error(t("合并 CSV 过大，请分别导出。","Combined CSV too large; export separately."));
      const w=p.work, series=pairedSeries(chosen,w.axes,new Map(w.curveNames),w.dualY?new Map(w.curveAxes):null,language);
      for (const s of series) s.label="p"+p.page+" / "+panelTitle(p).replace(/[\r\n]/g," ")+" / "+s.label;
      byId.set(p.id,series);
    });
    if (doc!==pdf) return;
    const csv=pairedCsv(items.flatMap(p=>byId.get(p.id) ?? []));
    if (!await download(new Blob([csv],{type:"text/csv;charset=utf-8"}),name.replace(/\.pdf$/i,"")+"-subplots.csv") || doc!==pdf) return;
    status(()=>t(`已导出 ${byId.size} 个子图的 ${count} 条曲线。`,`Exported ${count} curves from ${byId.size} subplots.`));
  } catch (error) { if (doc===pdf) status(()=>error.message,true); }
  finally { exporting=false; updateControls(); }
}

async function convertToImage() {
  if (!page || !viewport || rasterTask) return;
  const serial = pageGeneration;
  const {left,top,right,bottom} = rect ?? {left:0,top:0,right:viewport.width,bottom:viewport.height};
  const w = right-left, h = bottom-top;
  const scale = Math.min(3,3000/Math.max(w,h),Math.sqrt(8_000_000/(w*h)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(w*scale); canvas.height = Math.ceil(h*scale);
  let task;
  status(() => t("正在将当前区域渲染为本地图片…","Rendering the current area as a local image…"));
  try {
    task = rasterTask = page.render({canvasContext:canvas.getContext("2d"), viewport:page.getViewport({scale}),
      transform:[1,0,0,1,-left*scale,-top*scale],annotationMode:pdfjs.AnnotationMode.DISABLE,
      optionalContentConfigPromise:Promise.resolve(optionalContent),background:"#fff"});
    updateControls();
    await task.promise;
    const png = await new Promise(done => canvas.toBlob(done,"image/png"));
    if (serial !== pageGeneration) return;
    if (!png) {
      status(() => t("无法生成 PNG。","Could not create a PNG."),true); return;
    }
    const filename = `${name.replace(/\.pdf$/i,"")}-p${pageNum}${rect ? "-plot" : ""}.png`;
    if (embedded) window.parent.postMessage({type:"scidigitizer:pdf-image",file:new File([png],filename,{type:"image/png"})},location.origin);
    else download(png,filename);
    status(() => embedded ? t("已转到图片工作区；PDF 工作仍保留。","Switched to image tracing. Your PDF work is still available.")
      : t("已下载 PNG，可在图片工作区打开。","PNG downloaded. Open it in the image workspace."));
  } catch (error) {
    if (serial === pageGeneration) status(() => t("转换失败：","Image conversion failed: ")+error.message,true);
  } finally {
    if (rasterTask === task) rasterTask = null;
    if (serial === pageGeneration) updateControls();
    canvas.width = canvas.height = 0;
  }
}

async function save(kind) {
  const chosen = chosenCurves();
  if (!chosen.length || !rect || (kind==="svg" && targetKind==="markers")) return;
  try {
    const svg = kind === "svg", detail = kind === "details";
    const calibration = $("csv-mode").value === "physical" ? axes : null;
    const assignments = dualY ? curveAxes : null;
    const content = svg ? exportSvg(chosen,rect)
      : detail ? exportDetailedCsv(chosen,calibration,curveNames,assignments,language)
      : exportCsv(chosen,calibration,curveNames,assignments,language);
    const suffix = svg ? ".svg" : detail ? "-details.csv" : ".csv";
    if (!await download(new Blob([content],{type:svg ? "image/svg+xml" : "text/csv;charset=utf-8"}),
      `${name.replace(/\.pdf$/i,"")}-p${pageNum}-${targetKind==="markers" ? "markers" : "vectors"}${suffix}`)) return;
    if (targetKind==="markers") {
      const count=chosen.reduce((n,p)=>n+p.runs.length,0);
      status(() => t(`已导出 ${count} 个标记中心。`,`Exported ${count} marker ${count===1 ? "center" : "centers"}.`));
    } else status(() => t(`已导出 ${chosen.length} 条曲线的 ${svg ? "SVG" : detail ? "路径明细 CSV" : "并列 CSV"}。`,
      `Exported ${chosen.length} ${chosen.length===1 ? "curve" : "curves"} as ${svg ? "SVG" : detail ? "path details CSV" : "paired CSV"}.`));
  } catch (error) {
    status(() => typeof error.localizedMessage === "function" ? error.localizedMessage(language) : error.message,true);
  }
}

setLanguage(savedLanguage()); buildCalibration(); resetSelection();
function importFiles(files) {
  if (!files.length) return;
  if (embedded) window.parent.postMessage({type:"scidigitizer:import",files},location.origin);
  else if (files.length===1) void openFile(files[0]);
  else status(()=>t("请一次打开一个 PDF。","Open one PDF at a time."),true);
}
installFileDrop(importFiles);
if (embedded) {
  window.addEventListener("message",event => {
    if (event.origin !== location.origin || event.source !== window.parent) return;
    if (event.data?.type === "scidigitizer:pdf-language") setLanguage(event.data.language);
    else if (event.data?.type === "scidigitizer:pdf-open" && event.data.file instanceof File) void openFile(event.data.file);
  });
  window.parent.postMessage({type:"scidigitizer:pdf-ready"},location.origin);
}
$("pdf").addEventListener("change",event => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  importFiles(files);
});
$("project-save").addEventListener("click",saveProject);
$("project-load").addEventListener("click",()=>$("project-file").click());
$("project-file").addEventListener("change",e=>{
  const file=e.target.files[0]; e.target.value=""; void importProject(file);
});
$("project-csv").addEventListener("click",()=>void saveAllCsv());
$("subplot-list").addEventListener("change",e=>{
  const p=panels.get(Number(e.target.value));
  if (p && p.id!==activePanel) void showPage(p.page,{panelId:p.id});
});
$("subplot-name").addEventListener("input",e=>{
  const p=panels.get(activePanel);
  if (!p) return;
  p.name=e.target.value;
  $("subplot-list").selectedOptions[0].textContent=t("页 ","p. ")+p.page+" · "+panelTitle(p);
});
$("subplot-remove").addEventListener("click",()=>{
  if (!page || !activePanel || !window.confirm(t("移除当前子图及其标定？","Remove this subplot and its calibration?"))) return;
  panels.delete(activePanel); activePanel=null;
  lastPanel.delete(pageNum); pageWork.delete(pageNum);
  resetSelection(); panelList();
  const other=[...panels.values()].find(p=>p.page===pageNum);
  if (other) void showPage(pageNum,{panelId:other.id,skipRemember:true});
});
$("page-form").addEventListener("submit",event => { event.preventDefault(); void showPage(Number($("page").value)); });
$("previous").addEventListener("click",() => void showPage(pageNum-1));
$("next").addEventListener("click",() => void showPage(pageNum+1));
$("zoom").addEventListener("change",() => void renderPreview().catch(previewFailure));
let observedWidth;
new ResizeObserver(() => {
  const width = $("viewport").clientWidth;
  if (viewport && width !== observedWidth) void renderPreview().catch(previewFailure);
  observedWidth = width;
}).observe($("viewport"));
$("crop").addEventListener("click",() => {
  setMode("crop");
  status(() => t("拖动框选一个新子图，已建子图保持不变。",
    "Drag to add a subplot. Existing subplots keep their selections and calibration."));
});
$("raster").addEventListener("click",() => void convertToImage());
$("pdf-extract-kind").addEventListener("change",event => {
  targetKind=event.target.value;
  if (mode==="legend") { cancelPointer(); setMode("inspect"); }
  $("all-candidates").checked=false;
  refreshCandidates(false); updateList(); drawOverlay();
});
$("exclude-legend").addEventListener("click",() => {
  if (!rect || targetKind!=="markers") return;
  cancelPointer();
  if (mode==="legend") { setMode("inspect"); drawOverlay(); return; }
  setMode("legend"); drawOverlay();
  status(() => t("拖动框住图例；不会改变绘图区和标定。",
    "Drag around the legend. The plot area and calibration will not change."));
});
$("auto-legend").addEventListener("change",event => {
  autoLegend=event.target.checked;
  refreshCandidates(); updateList(); drawOverlay();
});
$("clear-legend").addEventListener("click",() => {
  cancelPointer();
  if (mode==="legend") setMode("inspect");
  excludedAreas=[]; refreshCandidates(); updateList(); drawOverlay();
});
$("start-calibration").addEventListener("click",() => chooseTick(ticks()[0],true));
$("dual-y").addEventListener("change",event => {
  dualY = event.target.checked;
  if (!dualY) {
    if (selectedTick?.axis === "yr") { selectedTick = null; drawMagnifier(null); }
    if (activeTick?.axis === "yr") { sequential = false; setMode("inspect"); }
  }
  populateCalibration(); renderCurveNames(); updateControls(); drawOverlay();
});
$("assign-axes-by-style").addEventListener("click",() => {
  if (!dualY || targetKind==="markers") return;
  for (const path of chosenCurves()) if (path.origin !== "outline") curveAxes.set(path.id,path.dash.length ? "yr" : "y");
  renderCurveNames(); updateControls();
});
document.querySelectorAll("[data-nudge]").forEach(button => {
  button.addEventListener("click",() => nudge(Number(button.dataset.nudge)));
});
$("tick-position").addEventListener("change",event => {
  if (event.target.value !== "") setTickPosition(Number(event.target.value));
});
$("all-candidates").addEventListener("change",() => { hovered = null; updateList(); drawOverlay(); });
$("select-recommended").addEventListener("click",() => {
  candidates.filter(p => p.likelyCurve).slice(0,120).forEach(p => selected.add(p.id));
  updateList(); drawOverlay();
});
$("deselect").addEventListener("click",() => { hovered = null; selected.clear(); updateList(); drawOverlay(); });
$("csv-mode").addEventListener("change",event => { csvPreference = event.target.value; updateControls(); });
$("svg").addEventListener("click",() => save("svg"));
$("csv").addEventListener("click",() => save("csv"));
$("csv-details").addEventListener("click",() => save("details"));
