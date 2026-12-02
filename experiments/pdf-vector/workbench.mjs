import { pickRasterImageFile } from "../../src/image-import.js";
import {fileAccept,inspectImport} from "./file-import.mjs";

// Shared by the image workbench and its PDF frame.
// PDF.js itself is loaded in the iframe only when a PDF is opened.
export function installFileDrop(importFiles) {
  const overlay = document.createElement("div");
  overlay.className = "experimental-pdf-drop";
  overlay.setAttribute("role","status");
  overlay.hidden = true;
  const card = document.createElement("strong");
  overlay.append(card); document.body.append(overlay);
  let depth = 0;
  const otherOverlay = document.querySelector("#image-drop-overlay");
  function hint(visible) {
    if (visible) {
      card.textContent = document.documentElement.lang.startsWith("zh")
        ? "松开以打开文件" : "Drop to open your file";
      if (otherOverlay) otherOverlay.hidden = true;
    }
    overlay.hidden = !visible;
  }
  const clear = () => { depth = 0; hint(false); };
  const items = transfer => Array.from(transfer?.items ?? []).filter(item => item.kind === "file");
  const hasFiles = transfer => Array.from(transfer?.types ?? []).includes("Files") ||
    items(transfer).length > 0 || !!transfer?.files?.length;
  document.addEventListener("dragenter",event => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    depth++;
    hint(true);
  },true);
  document.addEventListener("dragover",event => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    event.dataTransfer.dropEffect = "copy";
    hint(true);
  },true);
  document.addEventListener("dragleave",event => {
    if (overlay.hidden) return;
    if (hasFiles(event.dataTransfer)) event.stopImmediatePropagation();
    depth = Math.max(0,depth-1);
    if (!depth || event.relatedTarget === null) clear();
  },true);
  document.addEventListener("drop",event => {
    clear();
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (otherOverlay) otherOverlay.hidden = true;
    importFiles(files);
  },true);
  window.addEventListener("dragend",clear);
  window.addEventListener("blur",clear);
}

function mountWorkbench() {
  const imageApp = document.querySelector("main.app-shell");
  const imageSection = imageApp.querySelector('[data-panel-step="image"]');
  const imageStep = imageSection.querySelector(".button-row");
  const heading = imageSection.querySelector(".section-heading h2");
  const subheading = imageSection.querySelector(".section-heading p");
  const importHint = imageSection.querySelector(".image-import-hint");
  const imageInput = document.querySelector("#image-upload");
  const header = document.querySelector(".topbar-actions");
  const frameUrl = new URL("./index.html",import.meta.url);
  const frame = document.createElement("iframe");
  frame.id = "experimental-pdf-view";
  frame.title = "PDF 矢量提取";
  frame.hidden = true;
  imageApp.after(frame);

  const fileInput = document.createElement("input");
  fileInput.id = "workbench-file";
  fileInput.type = "file";
  fileInput.accept = fileAccept;
  fileInput.hidden = true;
  document.body.append(fileInput);
  const open = document.createElement("button");
  open.type = "button";
  open.className = "button button-secondary";
  imageInput.closest("label").hidden=true; // retained as the raster decoder's input
  open.addEventListener("click",() => fileInput.click());
  const project = imageStep.querySelector("#project-upload").closest("label");
  const sample = imageSection.querySelector("#sample-select");
  const sampleLabel = imageSection.querySelector('label[for="sample-select"]');
  const more = document.createElement("details");
  more.className = "experimental-import-more";
  const moreSummary = document.createElement("summary");
  const advanced = document.createElement("div");
  advanced.className = "experimental-import-options";
  advanced.append(sampleLabel,sample,project);
  more.append(moreSummary,advanced);
  imageStep.classList.add("experimental-import-primary");
  imageStep.append(open);
  imageStep.after(more);
  for (const element of [heading,subheading,importHint,open,moreSummary]) element.dataset.i18nSkip = "";

  const modes = document.createElement("div");
  modes.className = "experimental-mode-switch";
  modes.setAttribute("role","group");
  const button = () => Object.assign(document.createElement("button"),{type:"button"});
  const imageTab = button(), pdfTab = button();
  imageTab.id = "experimental-image-mode"; pdfTab.id = "experimental-pdf-mode";
  modes.append(pdfTab,imageTab); header.prepend(modes);

  // The landing page uses the same picker/drop handler as the image tab.
  // Do not create a PDF document or expose empty calibration controls here.
  const home = document.createElement("main");
  home.id = "pdf-import-home";
  home.dataset.i18nSkip = "";
  home.setAttribute("aria-labelledby","pdf-home-title");
  const card = document.createElement("section");
  const title = document.createElement("h2"), hint = document.createElement("p");
  title.id = "pdf-home-title";
  hint.setAttribute("role","status");
  const choose = button(), demo = button();
  choose.id = "pdf-home-import"; choose.className = "button button-primary";
  choose.addEventListener("click",() => fileInput.click());
  demo.id = "workbench-demo"; demo.className = "pdf-home-image";
  demo.addEventListener("click",() => activate("image"));
  const formats=document.createElement("small");
  formats.textContent="PDF · PNG · JPEG · WebP";
  card.append(title,hint,choose,formats,demo); home.append(card); imageApp.before(home);

  const notice=document.createElement("div");
  notice.className="workbench-import-error"; notice.hidden=true;
  notice.setAttribute("role","alert"); notice.dataset.i18nSkip="";
  document.querySelector(".topbar").after(notice);

  let ready = false, pending = null, visitedImage = false;
  function activate(view) {
    const pdf = view === "pdf", image = view === "image";
    if (image) visitedImage=true;
    demo.textContent=demoLabel();
    document.body.classList.toggle("pdf-home-active",view === "home");
    document.body.classList.toggle("experimental-pdf-active",pdf);
    home.hidden = view !== "home";
    modes.hidden = view==="home";
    notice.hidden=true;
    imageApp.hidden = !image;
    frame.hidden = !pdf;
    imageTab.setAttribute("aria-pressed",String(image));
    pdfTab.setAttribute("aria-pressed",String(pdf));
    if (pdf && !frame.hasAttribute("src")) frame.src = frameUrl.href;
  }

  const errors={
    large:["文件超过 80 MiB，请裁剪或压缩后再导入。","File exceeds 80 MiB. Crop or compress it first."],
    empty:["文件为空，请重新选择。","The file is empty. Choose another file."],
    multiple:["请一次打开一个文件。","Open one file at a time."],
    unsupported:["无法识别文件，请使用 PDF、PNG、JPEG 或 WebP。","Unrecognized file. Choose a PDF, PNG, JPEG or WebP."],
    read:["文件读取失败，请重新选择。","Could not read the file. Choose it again."]
  };
  let lastError=null;
  function showError(code) {
    lastError=code;
    notice.textContent=errors[code][document.documentElement.lang.startsWith("zh") ? 0 : 1];
    notice.hidden=false;
  }
  function demoLabel() {
    const zh=document.documentElement.lang.startsWith("zh");
    return visitedImage ? (zh ? "返回图片工作区" : "Return to image workspace") : (zh ? "试用示例图" : "Try a sample image");
  }
  function localize() {
    const zh = document.documentElement.lang.startsWith("zh");
    title.textContent = zh ? "从图表提取数据" : "Extract data from a plot";
    hint.textContent = zh ? "拖入论文或图片，自动进入对应的提取界面。" : "Drop a paper or an image. The right workspace opens automatically.";
    choose.textContent = zh ? "打开文件" : "Open file";
    demo.textContent = demoLabel();
    if (!notice.hidden && lastError) showError(lastError);
    heading.textContent = zh ? "导入文件" : "Import files";
    subheading.textContent = zh ? "打开本地图片或 PDF" : "Open a local image or PDF";
    importHint.textContent = zh ? "也可拖放 PDF 或图片，或粘贴截图。" : "Drop a PDF or image here, or paste a screenshot.";
    open.textContent = choose.textContent;
    moreSummary.textContent = zh ? "更多导入选项" : "More import options";
    imageTab.textContent = zh ? "图片提取" : "Image";
    pdfTab.textContent = zh ? "PDF 矢量 · 实验" : "PDF vector · Beta";
    frame.title = zh ? "PDF 矢量提取" : "PDF vector extraction";
    modes.setAttribute("aria-label",zh ? "工作区" : "Workspace");
    syncPdfLanguage();
  }

  function syncPdfLanguage() {
    if (!ready) return;
    const language = document.documentElement.lang.startsWith("zh") ? "zh" : "en";
    frame.contentWindow.postMessage({type:"scidigitizer:pdf-language",language},location.origin);
  }

  function handoff() {
    if (!ready || !pending) return;
    frame.contentWindow.postMessage({type:"scidigitizer:pdf-open",file:pending},location.origin);
    pending = null;
  }

  window.addEventListener("message",event => {
    if (event.origin !== location.origin || event.source !== frame.contentWindow) return;
    if (event.data?.type === "scidigitizer:pdf-ready") { ready = true; syncPdfLanguage(); handoff(); }
    else if (event.data?.type === "scidigitizer:import" && !frame.hidden && Array.isArray(event.data.files)) {
      void route(event.data.files);
    }
    else if (event.data?.type === "scidigitizer:pdf-image") {
      const file = event.data.file;
      if (frame.hidden || !(file instanceof File) || file.type !== "image/png" || !file.size || file.size > 40*1024*1024) return;
      openImage(file);
    }
  });
  function openPdf(file) {
    if (!file) return;
    pending = file;
    activate("pdf");
    handoff();
  }
  function openImage(file) {
    const transfer=new DataTransfer();
    transfer.items.add(file); imageInput.files=transfer.files;
    activate("image");
    imageInput.dispatchEvent(new Event("change",{bubbles:true}));
  }
  let importGeneration=0;
  async function route(files) {
    if (!files.length) return;
    const generation=++importGeneration;
    if (files.length!==1) return showError("multiple");
    if (!(files[0] instanceof File)) return showError("unsupported");
    try {
      const result=await inspectImport(files[0]);
      if (generation!==importGeneration) return;
      if (result.error) return showError(result.error);
      if (result.kind==="pdf") openPdf(result.file); else openImage(result.file);
    } catch { if (generation===importGeneration) showError("read"); }
  }
  fileInput.addEventListener("change",() => {
    const files = Array.from(fileInput.files);
    fileInput.value = "";
    void route(files);
  });
  imageTab.addEventListener("click",() => activate("image"));
  pdfTab.addEventListener("click",() => activate(frame.hasAttribute("src") ? "pdf" : "home"));
  new MutationObserver(localize).observe(document.documentElement,{attributes:true,attributeFilter:["lang"]});
  installFileDrop(route);
  document.addEventListener("paste",e => {
    if (!home.hidden && pickRasterImageFile(e.clipboardData?.files).file) activate("image");
  },true);
  localize(); activate(new URLSearchParams(location.search).get("workspace") === "image" ? "image" : "home");
}

if (document.querySelector("#image-upload")) mountWorkbench();
