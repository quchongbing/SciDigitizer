import assert from "node:assert/strict";
import { test } from "node:test";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { candidatesInRect, exportCsv, exportDetailedCsv, exportSvg, extractPaths, svgContents } from "./geometry.mjs";
import { circleCenters, dashStarts, holes, insetCrop, mainCrop, regressionPdf, squareCenters, vectorLegendBox } from "./fixture-pdf.mjs";
import { markerCandidates, markerTextBoxes } from "./markers.mjs";

const loading=pdfjs.getDocument({data:Uint8Array.from(regressionPdf()),verbosity:0});
try {
  const doc=await loading.promise;
  async function read(number) {
    const page=await doc.getPage(number), viewport=page.getViewport({scale:1});
    return {viewport,...extractPaths(await page.getOperatorList(),{OPS:pdfjs.OPS,viewport})};
  }
  const linear=(a,b,c,d)=>({scale:"linear",points:[{pixel:a,value:b},{pixel:c,value:d}]});
  for (const pageNumber of [1,2]) await test("generated PDF: compound fill, stroke and inset on page "+pageNumber,async()=>{
    const page=await read(pageNumber);
    assert.equal(page.limited,false);
    assert.deepEqual(page.warnings,[]);
    const curves=candidatesInRect(page.paths,mainCrop,page.outlines);
    const orange=curves.find(p=>p.color==="#ff8000");
    assert.equal(orange.runs.length,24,"each of the 12 dashes has two reliable portions");
    for (const [i,[lo,hi]] of holes.entries()) {
      assert.ok(orange.runs[2*i].every(([x,y])=>x>=dashStarts[i] && x<=lo+1e-6 && Math.abs(y-139.5)<1e-6));
      assert.ok(orange.runs[2*i+1].every(([x,y])=>x>=hi-1e-6 && x<=dashStarts[i]+14 && Math.abs(y-139.5)<1e-6));
    }
    const svg=exportSvg([orange],mainCrop);
    assert.match(svg,pageNumber===1 ? /fill-rule="evenodd"/ : /fill-rule="nonzero"/);
    assert.equal((svg.match(/id="outline-/g)??[]).length,1,"SVG retains the original compound paint operation");
    const csv=exportCsv([orange],{x:linear(20,0,420,4),y:linear(300,0,20,2.8)});
    const [,columns,...rows]=csv.trimEnd().split("\n");
    assert.equal(columns,"x,y");
    assert.equal(rows.filter(row=>row===",").length,23,"the paired CSV never connects across a hole");
    for (const row of rows.filter(r=>r!==",")) {
      const [x,y]=row.split(",").map(Number);
      assert.ok(Math.abs(y-1.605)<1e-10);
      assert.ok(holes.every(([a,b])=>x<=(a-20)*.01+1e-9 || x>=(b-20)*.01-1e-9));
    }
    const details=exportDetailedCsv([orange]).trimEnd().split("\n").slice(1).map(row=>row.split(","));
    assert.equal(new Set(details.map(row=>row[3])).size,24);
    assert.ok(details.every(row=>row[2]==="outline-estimate"));
    assert.ok(curves.find(p=>p.color==="#008ca6").runs.flat().some(([x,y])=>x>44 && x<50 && y===169.5),
      "same-direction nonzero subpaths do not make a hole");
    const blue=curves.find(p=>p.color==="#0000ff");
    assert.equal(blue.origin,"outline");
    assert.equal(blue.likelyCurve,false,"a solid filled rule is available manually, not automatically selected");
    assert.equal(blue.runs.length,1);
    assert.ok(curves.some(p=>p.color==="#000000" && p.origin==="outline" && p.likelyCurve && p.runs.length===12));
    const red=curves.find(p=>p.color==="#ff0000");
    assert.ok(red.inset && !red.likelyCurve,"an inset drawn as a single rectangle stays out of main recommendations");
    assert.ok(candidatesInRect(page.paths,insetCrop,page.outlines).some(p=>p.color==="#ff0000" && p.likelyCurve));
  });

  await test("generated PDF: dense page preserves complete paths that fit the budget",async()=>{
    const page=await read(3);
    assert.equal(page.limited,true);
    assert.deepEqual(page.paths.map(p=>p.color),["#009900","#0000ff","#990080"]);
    assert.deepEqual(page.paths.map(p=>p.runs[0].length),[3,101000,101000]);
    assert.equal(candidatesInRect(page.paths,mainCrop,page.outlines).filter(p=>p.likelyCurve).length,3);
  });

  await test("generated PDF: rotated clipping keeps two crossing same-color strokes separate",async()=>{
    const {paths,viewport,limited}=await read(4);
    assert.equal(limited,false);
    assert.deepEqual([viewport.width,viewport.height],[320,440]);
    assert.equal(paths.length,2);
    assert.ok(paths.every(p=>p.color==="#0000ff" && p.runs.length===1));
    assert.ok(paths.flatMap(p=>p.runs.flat()).every(([x,y])=>x>=40-1e-7 && x<=180+1e-7 && y>=30-1e-7 && y<=180+1e-7));
    assert.ok(Math.abs(paths[0].runs[0][0][0]-(30+20*65/85))<1e-8);
    assert.ok(Math.abs(paths[0].runs[0][0][1]-30)<1e-8);
  });

  await test("generated PDF: marker centers are independent of line vertices and legends",async()=>{
    const page=await doc.getPage(5), viewport=page.getViewport({scale:1});
    const {paths,markers}=extractPaths(await page.getOperatorList(),{OPS:pdfjs.OPS,viewport});
    const text=markerTextBoxes((await page.getTextContent()).items,viewport);
    const automatic=markerCandidates(markers,paths,mainCrop,{text});
    assert.equal(automatic.excludedCount,3,"the framed and unframed legends are excluded");
    const {candidates,excludedCount}=markerCandidates(markers,paths,mainCrop,{text,excluded:[vectorLegendBox]});
    assert.equal(excludedCount,4,"a drawn box also removes an ambiguous symbol-only key");
    const [circles,squares,diamonds,crosses]=["circle","square","diamond","cross"].map(k=>candidates.find(p=>p.kind===k));
    assert.equal(candidates.length,4);
    assert.equal(circles.id,automatic.candidates.find(p=>p.kind==="circle").id,"editing an exclusion retains the group ID");
    assert.deepEqual(circles.runs.map(([p])=>p),circleCenters);
    assert.deepEqual(squares.runs.map(([p])=>p),squareCenters);
    assert.deepEqual(diamonds.runs.map(([p])=>p),[[72,126],[155,115]]);
    assert.deepEqual(crosses.runs.map(([p])=>p),[[245,241],[298,232]],"error bars are not cross markers");
    assert.ok(candidatesInRect(paths,mainCrop).some(p=>p.color==="#0000ff" && p.likelyCurve && p.runs.flat().length===7));
    const overlay=svgContents([circles],true);
    assert.equal((overlay.match(/<circle /g)??[]).length,4);
    assert.doesNotMatch(overlay,/<path /);

    const axes={x:linear(20,0,420,4),y:linear(300,0,20,2.8),yr:linear(300,10,20,15.6)};
    const assignment=new Map([[circles.id,"yr"]]);
    const csv=exportCsv([circles,squares],axes,new Map([[circles.id,"Curve A"]]),assignment,"en");
    assert.match(csv,/^Curve A \(marker centers\),/);
    const [,head,...rows]=csv.trimEnd().split("\n");
    assert.equal(head,"x,y_right,x,y_left");
    assert.equal(rows.length,4,"no interpolated points or separator rows for markers");
    assert.deepEqual(rows.map(row=>row.split(",").slice(0,2).map(Number)),[[.4,11.7],[1,12.46],[1.64,11.4],[2.88,12.16]]);
    assert.deepEqual(rows.slice(0,3).map(row=>row.split(",").slice(2).map(Number)),[[.6,.52],[1.25,.71],[2.02,1.01]]);
    const details=exportDetailedCsv([circles],axes,null,assignment).trimEnd().split("\n").slice(1).map(row=>row.split(","));
    assert.equal(details.length,4);
    assert.ok(details.every((row,i)=>row[2]==="marker-center" && Number(row[3])===i+1 && row.at(-1)==="right"));
  });

  await test("generated PDF: marker groups keep size and appearance separate and count rims once",async()=>{
    const {paths,markers}=await read(6);
    const {candidates}=markerCandidates(markers,paths,mainCrop);
    const centers=p=>p.runs.map(([point])=>point);
    const blue=candidates.filter(p=>p.color==="#0000ff");
    assert.deepEqual(blue.map(p=>[p.kind,p.appearance,centers(p)]),[
      ["square","filled",[[40,220],[80,220]]],
      ["square","outline",[[40,160],[80,160]]],
      ["square","filled",[[117,164],[147,164]]],
    ]);
    assert.deepEqual(centers(candidates.find(p=>p.kind==="plus")),[[270,220],[310,180]]);
    const rings=candidates.filter(p=>p.color==="#ff00ff");
    assert.deepEqual(rings.map(p=>[p.appearance,centers(p)]),[["outline",[[200,120],[230,120]]]],
      "even a slightly off-center hole is not a second marker");
  });
  for (const n of [7,8]) {
    const {paths,markers}=await read(n);
    const found=markerCandidates(markers,paths,mainCrop);
    const groups=found.candidates.filter(c=>c.likelyCurve);
    const get=(kind,appearance)=>groups.find(c=>c.kind===kind && c.appearance===appearance);
    const axes={x:linear(0,0,100,1),y:linear(320,0,220,1)};
    await test("generated PDF "+n+": upright squares and transformed diamonds export separately",()=>{
      const diamond=get("diamond","filled");
      assert.deepEqual(diamond?.runs,[[[120,205]],[[140,195]]]);
      assert.deepEqual(exportCsv([diamond],axes).trimEnd().split("\n").slice(2),["1.2,1.15","1.4,1.25"]);
    });
    await test("generated PDF "+n+": hollow fills and strokes form the same open series",()=>{
      const hollow=get("square","outline");
      assert.deepEqual(hollow?.runs,[[[85,214]],[[100,211]],[[160,189]]]);
      assert.equal(markers.some(m=>m.center[0]===150),false,"a fully cancelled even-odd fill is not a marker");
    });
    await test("generated PDF "+n+": an annotation keeps main data; an independently clipped inset stays separate",()=>{
      assert.equal(found.excludedCount,0);
      assert.equal(groups.length,3);
      const solid=get("square","filled");
      assert.deepEqual(solid?.runs,[[[50,230]],[[70,220]]]);
      const inset=found.candidates.find(c=>c.inset);
      assert.deepEqual(inset?.runs,[[[275,160]],[[295,140]]]);
      const crop={left:249,right:336,top:119,bottom:181};
      assert.deepEqual(markerCandidates(markers,paths,crop).candidates.filter(c=>c.likelyCurve).map(c=>c.runs),[inset.runs]);
      const masked=markerCandidates(markers,paths,mainCrop,{excluded:[{left:60,right:135,top:185,bottom:240}]});
      assert.equal(masked.excludedCount,4,"only the explicit exclusion removes the four enclosed data points");
    });
  }
} finally { await loading.destroy(); }
