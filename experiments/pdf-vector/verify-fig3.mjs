import { readFile, mkdir, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { candidatesInRect, exportCsv, exportDetailedCsv, exportSvg, extractPaths, mapPoint } from "./geometry.mjs";

const [input, output] = process.argv.slice(2);
if (!input) throw new Error("Usage: npm run test:fig3 -- /path/to/paper.pdf [new-output-dir]");
const { stdout: trace } = await promisify(execFile)("python3",[
  fileURLToPath(new URL("./mupdf-reference.py",import.meta.url)),resolve(input),
],{encoding:"utf8"});
const reference = JSON.parse(trace);
const [left,top,right,bottom] = reference[0].clip;
const region = {left,top,right,bottom};
const linear = (...points) => ({scale:"linear",points:points.map(([pixel,value]) => ({pixel,value}))});
// Published ticks independently located in the MuPDF trace and labelled in Fig. 3.
const axes = {x:linear([353.162,0],[526.036,40]),y:linear([205.777,0],[86.598,1.75])};
const task = pdfjs.getDocument({data:new Uint8Array(await readFile(input)),verbosity:0,enableXfa:false,
  isEvalSupported:false,useSystemFonts:false});
const peakReference = {"#000000":[18.2091,1.47005],"#0000ff":[18.2399,1.54597],
  "#ff8c00":[17.9499,1.67204],"#ff0000":[18.0501,1.68259]};
try {
  const doc = await task.promise;
  const page = await doc.getPage(5);
  const operators = await page.getOperatorList({annotationMode:pdfjs.AnnotationMode.DISABLE});
  const viewport = page.getViewport({scale:1});
  const options = { OPS:pdfjs.OPS,viewport,optionalContent:await doc.getOptionalContentConfig() };
  const geometry = extractPaths(operators,options);
  const candidates = candidatesInRect(geometry.paths,region,geometry.outlines);
  const selected = candidates.filter(p => p.likelyCurve);
  assert.equal(selected.length,4,"Expected exactly four recommended paths from the plot");
  assert.deepEqual([...selected].sort((a,b) => a.id-b.id).map(p => p.color),reference.map(p => p.color),
    "The curve paint order should match MuPDF");
  const pageSvg = exportSvg(selected,region);
  const calibratedRegion = candidatesInRect(geometry.paths,{...region,right:526.036},geometry.outlines)
    .filter(p => selected.some(s => s.id === p.id));
  const raw = exportCsv(selected);
  const csv = exportDetailedCsv(calibratedRegion,axes);
  assert.match(pageSvg,/stroke-dasharray=/);
  assert.match(pageSvg,/\bC [-\d]/);
  assert.match(raw,/page_x_pt,page_y_down_pt/);
  const rows = csv.trimEnd().split("\n").slice(1).map(l => l.split(","));
  assert.equal(new Set(rows.map(row => row[0])).size,4);
  const measurements = reference.map(ref => {
    const path = selected.find(p => p.color === ref.color);
    assert.ok(path,ref.color);
    assert.equal(path.commands.length,ref.commands.length);
    assert.ok(Math.abs(path.width-ref.width) < .0001);
    assert.equal(path.dash.length,ref.dash.length);
    path.dash.forEach((value,i) => assert.ok(Math.abs(value-ref.dash[i]) < .0001));
    let delta = 0;
    path.commands.forEach(([op,...xy],i) => {
      const [cop,...cxy] = ref.commands[i];
      assert.equal(op,cop); assert.equal(xy.length,cxy.length);
      for (let j=0; j<xy.length; j+=2) {
        const [x,y] = mapPoint(path.matrix,xy.slice(j,j+2));
        delta = Math.max(delta,Math.hypot(x-cxy[j],y-cxy[j+1]));
      }
    });
    assert.ok(delta < .001,`${ref.color}: max point error ${delta}`);
    const data = rows.filter(r => r[0] === `path-${path.id}`).map(r => r.slice(4).map(Number));
    assert.ok(data.length >= 100 && data.every(([x,y]) => Number.isFinite(y) && x >= -1e-4 && x <= 40.0001));
    assert.ok(data.every(([x],i) => i === 0 || x > data[i-1][0]));
    const [energy,height] = data.reduce((a,b) => b[1]>a[1] ? b : a);
    assert.ok(Math.abs(energy-peakReference[ref.color][0]) < .01);
    assert.ok(Math.abs(height-peakReference[ref.color][1]) < .0001);
    return { color: ref.color, points:data.length, commands:path.commands.length, peak_eV:energy,
      peak_height:height, max_control_offset_pt:delta };
  });
  const rotated = page.getViewport({scale:1,rotation:90});
  const [a,b,c,d,e,f] = viewport.transform;
  const fromTop = ([x,y]) => rotated.convertToViewportPoint((d*(x-e)-c*(y-f))/(a*d-b*c),(-b*(x-e)+a*(y-f))/(a*d-b*c));
  const corners = [fromTop([left,top]),fromTop([right,bottom])];
  const rotateRegion = {left:Math.min(corners[0][0],corners[1][0]),right:Math.max(corners[0][0],corners[1][0]),
    top:Math.min(corners[0][1],corners[1][1]),bottom:Math.max(corners[0][1],corners[1][1])};
  const rgeometry = extractPaths(operators,{...options,viewport:rotated});
  assert.deepEqual(candidatesInRect(rgeometry.paths,rotateRegion,rgeometry.outlines).filter(p => p.likelyCurve).map(p => p.id).sort(),
    selected.map(p => p.id).sort(),"Quarter-turn viewport preserves candidate selection");
  console.table(measurements);
  console.log("Fig. 3: four independent MuPDF matches, calibrated CSV peaks, and rotated viewport verified.");
  if (output) {
    await mkdir(output);
    await Promise.all([writeFile(join(output,"fig3.svg"),pageSvg),writeFile(join(output,"fig3-page.csv"),raw),
      writeFile(join(output,"fig3-physical.csv"),exportCsv(calibratedRegion,axes)),
      writeFile(join(output,"comparison.json"),JSON.stringify(measurements,null,2)+"\n")]);
  }
} finally { await task.destroy(); }
