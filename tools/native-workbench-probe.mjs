// Serialized into the test-only proxy page; no probe ships in release packages.
export async function testNativeWorkbench({ callback, imagePath, pdfPath }) {
  const post = (suffix, value) => fetch(callback + suffix, {method:"POST",body:JSON.stringify(value)});
  const pause = () => new Promise(resolve => setTimeout(resolve,80));
  async function until(description, check) {
    const expires = Date.now()+12000;
    do { if (check()) return; await pause(); } while (Date.now()<expires);
    throw new Error(description);
  }
  const get = id => document.getElementById(id);
  const field = (el, value, event="input") => {
    el.value=value;
    el.dispatchEvent(new el.ownerDocument.defaultView.Event(event,{bubbles:true}));
  };
  const transfer = async (url,name,type) => {
    const response=await fetch(url);
    if (!response.ok) throw new Error("Cannot load test fixture "+name);
    const data=new DataTransfer();
    data.items.add(new File([await response.blob()],name,{type}));
    return data;
  };
  const drop = (doc,dataTransfer) => {
    const event=new doc.defaultView.DragEvent("drop",{dataTransfer,bubbles:true,cancelable:true});
    if (!event.dataTransfer) Object.defineProperty(event,"dataTransfer",{value:dataTransfer});
    doc.body.dispatchEvent(event);
  };
  function pointer(el,type,x,y,w,h) {
    const r=el.getBoundingClientRect();
    el.dispatchEvent(new el.ownerDocument.defaultView.PointerEvent(type,{
      clientX:r.left+x*r.width/w,clientY:r.top+y*r.height/h,
      bubbles:true,cancelable:true,pointerId:1,isPrimary:true,button:0,buttons:type==="pointerup"?0:1,
    }));
  }
  function click(el,x,y,w,h) {
    pointer(el,"pointerdown",x,y,w,h); pointer(el,"pointerup",x,y,w,h);
  }
  try {
    await until("Unified desktop file entry did not load from the executable",()=>
      get("workbench-file") && window.SciDigitizerDesktop && window.Neutralino);
    document.querySelector('[data-language="en"]').click();
    const saves=[];
    // Stub only the native dialog response. The app still writes the bytes
    // through Neutralino, and the runner checks the actual CSV files.
    Neutralino.os.showSaveDialog=async (_title,{defaultPath})=>{
      saves.push(defaultPath);
      return defaultPath.endsWith("-vectors.csv")?pdfPath:imagePath;
    };
    const image=await transfer("./images/fig1.png","native-image.png","image/png");
    const pdf=await transfer(callback+"/fixture","native-plot.pdf","application/pdf");
    await post("/state",{stage:"image import"});
    drop(document,image);
    await until("Dropped PNG did not open the image workspace",()=>
      get("workspace-title").textContent==="native-image.png" && get("plot-image-canvas").width===578);
    const canvas=get("plot-canvas");
    await until("PNG canvas not ready for edits",()=>canvas.getBoundingClientRect().width>0 &&
      document.documentElement.dataset.computeBusy==="idle");
    canvas.setPointerCapture=()=>{};
    get("select-plot").click();
    pointer(canvas,"pointerdown",73,29,canvas.width,canvas.height);
    pointer(canvas,"pointerup",549,376,canvas.width,canvas.height);
    await until("Plot area is not available",()=>document.documentElement.dataset.computeBusy==="idle");
    for (const [id,value] of [["x-value-1",0],["x-value-2",8],["y-value-1",7],["y-value-2",1],
      ["x-label","k"],["y-label","W"],["series-label","Native image"]]) field(get(id),value);
    for (const [id,x,y] of [["pick-x-1",75,324],["pick-x-2",546,324],["pick-y-1",75,31],["pick-y-2",75,324]]) {
      get(id).click(); pointer(canvas,"pointerup",x,y,canvas.width,canvas.height);
    }
    field(get("extraction-mode"),"manual","change");
    pointer(canvas,"pointerup",220,280,canvas.width,canvas.height);
    pointer(canvas,"pointerup",340,200,canvas.width,canvas.height);
    await until("Calibrated image CSV is disabled",()=>!get("export-csv").disabled);
    get("export-csv").click();
    await until("Image export did not call the native save dialog",()=>saves.length===1);

    await post("/state",{stage:"PDF import"});
    drop(document,pdf);
    const frame=get("experimental-pdf-view");
    const inPdf=id=>frame.contentDocument?.getElementById(id);
    await until("Dropped PDF did not render in packaged WebView",()=>!frame.hidden &&
      /Page 1 loaded/.test(inPdf("status")?.textContent ?? ""));
    const overlay=inPdf("overlay");
    overlay.setPointerCapture=()=>{};
    overlay.releasePointerCapture=()=>{};
    const box=overlay.viewBox.baseVal;
    inPdf("crop").click();
    pointer(overlay,"pointerdown",18,58,box.width,box.height);
    pointer(overlay,"pointermove",192,292,box.width,box.height);
    pointer(overlay,"pointerup",192,292,box.width,box.height);
    const candidate=frame.contentDocument.querySelector('#candidates input[data-color="#0000ff"][data-origin="stroke"]');
    if (!candidate) throw new Error("The bundled PDF.js did not find the blue curve inside the subplot");
    candidate.click();
    const name=frame.contentDocument.querySelector("#curve-names input");
    field(name,"Native PDF");
    if (inPdf("snap-ticks").checked) inPdf("snap-ticks").click();
    const refs=[["x1",0,20,285],["x2",17,190,285],["y1",0,21,290],["y2",23,21,60]];
    for (const [key,value] of refs) field(inPdf("value-"+key),value);
    inPdf("start-calibration").click();
    for (const [,,x,y] of refs) click(overlay,x,y,box.width,box.height);
    await until("Calibrated PDF CSV is disabled",()=>inPdf("csv-mode").value==="physical" && !inPdf("csv").disabled);
    inPdf("csv").click();
    await until("PDF export did not complete the native save flow",()=>
      saves.length===2 && /Exported/.test(inPdf("status").textContent));
    drop(frame.contentDocument,image);
    await until("Dropping an image into the PDF workspace did not switch back",()=>frame.hidden);
    await post("",{ok:true,saves});
  } catch (error) {
    const status=get("experimental-pdf-view")?.contentDocument?.getElementById("status")?.textContent;
    await post("",{error:String(error?.message ?? error),status,
      image:{calibration:get("calibration-status")?.textContent,mode:get("extraction-mode")?.value,
        points:document.querySelectorAll(".data-point-row").length,hint:get("mode-hint")?.textContent}});
  }
}
