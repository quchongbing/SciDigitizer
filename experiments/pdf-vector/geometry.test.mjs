import test from "node:test";
import assert from "node:assert/strict";
import { OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { calibrationMap, calibratedAxisValue, candidatesInRect, exportCsv, exportDetailedCsv, exportSvg, extractPaths } from "./geometry.mjs";
import { snapVectorTick } from "./tick-snap.mjs";
import { enclosedFrames, outlineMidpoints } from "./outline.mjs";

const view = {width:30,height:30,transform:[1,0,0,1,0,0]};
function geometry(...ops) {
  return extractPaths({fnArray:ops.map(([op]) => OPS[op]),argsArray:ops.map(([,args]) => args)},
    {OPS,viewport:view});
}
const path = (paint,data) => ["constructPath",[OPS[paint],[Float32Array.from(data)]]];
const rect = (x0,y0,x1,y1) => [0,x0,y0,1,x1,y0,1,x1,y1,1,x0,y1,4];
const area = {left:4,top:4,right:26,bottom:26};

test("clips SVG with exact shapes and CSV as separate runs", () => {
  const {paths} = geometry(["save"],["eoClip"],
    path("endPath",[...rect(2,4,28,26),...rect(12,5,18,25)]),
    ["setStrokeRGBColor",["#123456"]],["setDash",[[3,2],1]],path("stroke",[0,0,15,1,30,15]),
    ["restore"],path("stroke",[0,0,14,1,30,14]));
  const [dashed,other] = paths;
  assert.deepEqual(other.runs,[[[0,14],[30,14]]]);
  const [crop] = candidatesInRect([dashed],area);
  assert.deepEqual(crop.runs,[[[4,15],[12,15]],[[18,15],[26,15]]]);
  assert.match(exportSvg([crop],area),/clip-rule="evenodd"/);
  assert.match(exportSvg([crop],area),/stroke-dasharray="3 2" stroke-dashoffset="1"/);
  assert.deepEqual(exportDetailedCsv([crop]).trim().split("\n").slice(1).map(r => r.split(",").slice(3)),
    [["1","4","15"],["1","12","15"],["2","18","15"],["2","26","15"]]);
});

test("preserves command direction, vertical segments and cubic SVG commands", () => {
  const {paths} = geometry(["transform",[1,0,0,1,2,3]],["setLineCap",[2]],
    path("stroke",[0,20,10,1,20,13,2,15,25,8,21,5,12,0,15,15,1,17,18]));
  const [p] = candidatesInRect(paths,{left:0,top:0,right:30,bottom:30});
  assert.deepEqual(p.runs[0].slice(0,2),[[22,13],[22,16]]);
  assert.deepEqual(p.runs[0].at(-1),[7,15]);
  assert.equal(p.runs.length,2);
  assert.match(exportSvg([p],area),/C 15 25 8 21 5 12/);
  assert.match(exportSvg([p],area),/matrix\(1 0 0 1 2 3\).*stroke-linecap="square"/);
});

test("does not present fills, hidden layers or scan pixels as curves", () => {
  const {paths} = geometry(path("fill",rect(0,0,15,15)),["paintImageXObject",["image",1,1]],
    ["beginMarkedContentProps",["OC","hidden"]],path("stroke",[0,0,15,1,30,15]),["endMarkedContent"]);
  assert.deepEqual(paths,[]);
});

test("linear and log calibration reuse the core model and reject invalid references", () => {
  const {paths} = geometry(path("stroke",[0,1,25,1,8,15,1,15,5]));
  const model = (scale,lo,hi) => ({scale,points:[{pixel:25,value:lo},{pixel:5,value:hi}]});
  assert.equal(calibrationMap(model("log",1,100))(15),10);
  assert.equal(calibrationMap(model("linear",0,200))(15),100);
  assert.equal(calibrationMap(model("log",0,10)),null);
  assert.equal(calibrationMap(model("linear",1,1)),null);
  const csv = exportCsv(paths,{x:model("linear",0,100),y:model("log",1,100)});
  assert.match(csv,/\n-?\d+,10\n/);
  assert.throws(() => exportCsv(paths,{x:model("log",0,10),y:model("linear",0,100)}),/完成两轴标定/);
});

test("only snaps a click to a nearby, unambiguous orthogonal vector tick", () => {
  const stroke = (...points) => ({runs:[points]});
  const paths = [stroke([8,25],[8,28]),stroke([19,25],[19,28]),stroke([4,26],[26,26]),
    stroke([3,18],[5,18]),stroke([2,20],[6,23])];
  assert.deepEqual(snapVectorTick(paths,[8.8,27],"x",area)?.point,[8,27]);
  assert.deepEqual(snapVectorTick(paths,[4,17.4],"y",area)?.point,[4,18]);
  assert.equal(snapVectorTick(paths,[8,12],"x",area),null);
  assert.equal(snapVectorTick(paths,[14,27],"x",area),null);
  assert.equal(snapVectorTick([...paths,stroke([10,25],[10,28])],[9,27],"x",area),null);
});

test("cursor and CSV reject invalid calibrated values and keep an exact zero", () => {
  assert.equal(calibratedAxisValue(null,"linear",10),null);
  assert.equal(calibratedAxisValue(() => Infinity,"linear",10),null);
  assert.equal(calibratedAxisValue(() => 0,"log",10),null);
  assert.equal(calibratedAxisValue(() => 0,"linear",10),0);
});

test("PDF export localizes generated labels without translating supplied names or data", () => {
  const curve={id:42,color:"#ffbc40",origin:"outline",partial:true,dash:[],runs:[[[2,3],[4,5]]]};
  const zh=exportCsv([curve]);
  const en=exportCsv([curve],null,new Map(),null,"en");
  assert.match(en,/^Curve 1 \(estimated centerline; reliable fragments only; gaps unrecovered\),/);
  assert.equal(en.slice(en.indexOf("\n")),zh.slice(zh.indexOf("\n")));
  const details=exportDetailedCsv([curve],null,new Map([[42,"橙线"]]),null,"en");
  assert.match(details,/,outline-estimate-partial,1,2,3,橙线\n/);
});

test("thin filled outlines expose local centers but not between dashes or inside broad fills", () => {
  const shapes = [[[1,4],[7,4],[7,4.5],[1,4.5]], [[12,4],[16,4],[16,4.5],[12,4.5]],
    [[8,9],[8.5,9],[8.5,17],[8,17]], [[10,0],[20,0],[20,4],[10,4]]];
  const [first,second,vertical,...rest] = outlineMidpoints(shapes);
  assert.equal(rest.length,0);
  assert.ok(first.every(([x,y]) => x<7 && y===4.25));
  assert.ok(second.every(([x,y]) => x>12 && y===4.25));
  assert.ok(vertical.every(([x,y]) => x===8.25 && y>9 && y<17));
});

test("long thin outline recovers steep sections and rejects a broad fill", () => {
  // A thin polygon with a horizontal tail and a steep, narrow rising edge.
  const ribbon=[[5,60],[82,60],[83,14],[175,14],[175,14.5],[83.5,14.5],
    [82.5,60.5],[5,60.5],[5,60]];
  const broad=[[5,10],[175,10],[175,40],[5,40],[5,10]];
  const runs=outlineMidpoints([ribbon,broad]);
  const points=runs.flat();
  assert.ok(points.length>300);
  assert.ok(points.some(([x,y])=>x>82.3 && x<83.5 && Math.abs(y-35)<.5));
  assert.ok(points.some(([x,y])=>x>145 && Math.abs(y-14.25)<.03));
  assert.ok(points.every(([x,y])=>x>=5 && x<=175 && (x>81.5 && x<84 || y===60.25 || y===14.25)));
});

test("two nearby independent gray dashed series stay separate in the same paint batch", () => {
  const {paths,outlines}=geometry(["setFillRGBColor",["#404040"]],
    ...[8,10].flatMap(y=>Array.from({length:12},(_,i)=>path("fill",rect(1+i*2.2,y,2.85+i*2.2,y+.4)))));
  const candidates=candidatesInRect(paths,{left:0,top:0,right:30,bottom:30},outlines);
  assert.equal(candidates.length,2);
  for (const [i,series] of candidates.entries()) {
    assert.equal(series.sourceShapes.length,12);
    assert.equal(series.runs.length,12,"each dash remains a separate run");
    assert.ok(series.runs.flat().every(p=>Math.abs(p[1]-(8.2+2*i))<.001));
  }
});

test("exports estimated coordinates as separate runs and preserves original filled shapes in SVG", () => {
  const dashes = Array.from({length:12},(_,i)=>rect(1+i*2.2,8,2.85+i*2.2,8.4)).flat();
  const {paths,outlines} = geometry(["setFillRGBColor",["#0000ff"]],path("fill",dashes));
  const box={left:0,top:0,right:30,bottom:30};
  const [outline] = candidatesInRect(paths,box,outlines);
  assert.equal(outline.origin,"outline");
  assert.equal(outline.runs.length,12);
  const svg=exportSvg([outline],box);
  assert.match(svg,/stroke="none" fill="#0000ff"/);
  assert.doesNotMatch(svg,/stroke="#0000ff"/);
  const csv=exportDetailedCsv([outline]);
  assert.equal(new Set(csv.trimEnd().split("\n").slice(1).map(r=>r.split(",")[3])).size,12);
  assert.ok(csv.includes(",outline-estimate,"));
});

test("paired CSV names each pair without common x, preserving breaks and unequal lengths", () => {
  const curves = [
    {id:13,color:"#ff0000",dash:[],runs:[[[1,5],[2,6]], [[6,1],[7,2]]]},
    {id:9,color:"#0000ff",origin:"outline",dash:[],runs:[[[5,12],[6,15],[8,25]]]},
    {id:12,color:"#000000",dash:[],runs:[[[7,7],[8,10]]]},
  ];
  const names = new Map([[13,'红线, "原始"'],[9,"=蓝线"]]);
  const csv = exportCsv(curves,null,names);
  assert.deepEqual(csv.trimEnd().split("\n"),[
    '"红线, ""原始""",,\'=蓝线（估计中心）,,曲线 3,',
    "page_x_pt,page_y_down_pt,page_x_pt,page_y_down_pt,page_x_pt,page_y_down_pt",
    "1,5,5,12,7,7","2,6,6,15,8,10",",,8,25,,","6,1,,,,","7,2,,,,",
  ]);
  const details = exportDetailedCsv(curves,null,names);
  assert.match(details,/segment,page_x_pt,page_y_down_pt,curve_name\n/);
  assert.match(details,/outline-estimate,1,5,12,'=蓝线\n/);
});

test("dual Y maps each curve independently and needs only the axes in use", () => {
  const curves = [
    {id:1,color:"#000000",dash:[],runs:[[[1,5],[2,10]]]},
    {id:2,color:"#000000",dash:[3,2],runs:[[[1,5],[2,10]]]},
  ];
  const axis = (scale,lo,hi) => ({scale,points:[{pixel:0,value:lo},{pixel:10,value:hi}]});
  const axes = {x:axis("linear",0,100),y:axis("linear",0,20),yr:axis("log",1,100)};
  const sides = new Map([[2,"yr"]]);
  assert.deepEqual(exportCsv(curves,axes,new Map(),sides).trimEnd().split("\n").slice(1),
    ["x,y_left,x,y_right","10,10,10,10","20,20,20,100"]);
  assert.throws(() => exportCsv(curves,{...axes,yr:null},new Map(),sides),/右 Y 轴/);
  assert.match(exportCsv([curves[1]],{...axes,y:null},new Map(),sides),/\nx,y_right\n/);
  assert.match(exportDetailedCsv(curves,axes,new Map(),sides),/path-2,#000000,dashed,1,20,100,曲线 2,right/);
  assert.match(exportCsv(curves,null,new Map(),sides),/\npage_x_pt,page_y_down_pt,page_x_pt,page_y_down_pt\n/);
});

test("excludes a genuinely smaller inset, not the main frame with a loose crop margin", () => {
  const main = {left:10,top:10,right:185,bottom:120};
  const inset = {left:110,top:21,right:177,bottom:69};
  const frame = ({left:l,top:t,right:r,bottom:b}) => [
    [[l,t],[r,t]],[[r,t],[r,b]],[[r,b],[l,b]],[[l,b],[l,t]],
  ].map(run => ({runs:[run],commands:[["M"],["L"]],dash:[]}));
  assert.deepEqual(enclosedFrames([...frame(main),...frame(inset)],{left:5,top:5,right:190,bottom:125}),[inset]);
  assert.deepEqual(enclosedFrames(frame(inset),{left:108,top:19,right:179,bottom:71}),[]);
});

test("only exact opaque repaints are replaced by their later visible stroke", () => {
  const points=[0,2,10,1,12,13,1,28,12];
  const {paths}=geometry(["setStrokeRGBColor",["#bbbbbb"]],path("stroke",points),
    ["setStrokeRGBColor",["#000000"]],path("stroke",points),
    ["setStrokeRGBColor",["#bbbbbb"]],path("stroke",[0,2,10,1,12,13.002,1,28,12]),
    ["setDash",[[3,2],0]],path("stroke",points),
    ["setGState",[[["CA",.5]]]],path("stroke",points));
  const got=candidatesInRect(paths,{left:0,top:0,right:30,bottom:30});
  assert.deepEqual(got.map(p => p.id).sort((a,b)=>a-b),[3,5,7,9]);
  assert.equal(got.find(p => p.id===3).color,"#000000");
});

test("joins only compatible same-scope parts ending on the same clip edge, without adding points", () => {
  const {paths}=geometry(["setStrokeRGBColor",["#0000ff"]],["save"],
    path("stroke",[0,1,14,1,4,10,1,8,30]),
    path("stroke",[0,8.5,30,1,9,23,1,10.5,30]),["restore"],
    ["save"],path("stroke",[0,11,30,1,13,24,1,16,30]),["restore"]);
  const got=candidatesInRect(paths,{left:0,top:0,right:30,bottom:30});
  const group=got.find(p => p.sourceShapes);
  assert.equal(got.length,2);
  assert.equal(group.sourceShapes.length,2);
  assert.deepEqual(group.runs,paths.slice(0,2).map(p=>p.runs[0]));
  assert.ok(exportCsv([group]).includes("\n8,30\n,\n8.5,30\n"));
  assert.equal((exportSvg([group],{left:0,top:0,right:30,bottom:30}).match(/<path id="path-/g) ?? []).length,2);
});
