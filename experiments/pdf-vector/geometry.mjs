// PDF.js 6.5 operator adapter. Geometry uses an unzoomed, top-left page
// viewport; SVG retains the original local commands and affine transforms.
import { buildPairedCurveRows, csvEscape, fitCalibrationModel } from "../../src/core.js";
import { containsBounds, enclosedFrames, grayFill, outlineMidpoints, overlaps, plausibleFillColor, pointBounds, relatedOutlines } from "./outline.mjs";
import { readMarkerShapes } from "./markers.mjs";

const EPS = 1e-7;
export const FLATNESS = 0.001; // PDF-page points, not preview pixels.
const MAX_POINTS = 300_000;
const IDENTITY = [1, 0, 0, 1, 0, 0];
const finite = n => Number.isFinite(n) && Math.abs(n) < 1e8;
const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
const fmt = n => String(Number(n.toFixed(10)));
class GeometryLimit extends Error {}

function multiply(a, b) {
  return [a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1],
    a[0]*b[2]+a[2]*b[3], a[1]*b[2]+a[3]*b[3],
    a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5]];
}

export function mapPoint(m, [x, y]) {
  const p = [m[0]*x+m[2]*y+m[4], m[1]*x+m[3]*y+m[5]];
  if (!p.every(finite)) throw new Error("PDF path coordinate is not supported");
  return p;
}

function chordDistance(p, a, b) {
  const [dx, dy] = sub(b, a);
  const lengthSquared = dx*dx + dy*dy;
  const t = lengthSquared ? ((p[0]-a[0])*dx + (p[1]-a[1])*dy) / lengthSquared : 0;
  return distance(p, mix(a, b, Math.min(1, Math.max(0, t))));
}

function flatten(a, b, c, d, append, depth = 0) {
  if (depth > 24) throw new GeometryLimit("PDF Bézier is too complex");
  if (Math.max(chordDistance(b, a, d), chordDistance(c, a, d)) <= FLATNESS) {
    append(d);
    return;
  }
  const ab = mix(a,b,.5), bc = mix(b,c,.5), cd = mix(c,d,.5);
  const abc = mix(ab,bc,.5), bcd = mix(bc,cd,.5), mid = mix(abc,bcd,.5);
  flatten(a,ab,abc,mid,append,depth+1);
  flatten(mid,bcd,cd,d,append,depth+1);
}

function readCommands(data, close) {
  if (data.length > 500_000) throw new GeometryLimit("PDF path is too complex");
  const commands = [];
  const names = ["M", "L", "C", "Q", "Z"];
  for (let i = 0; i < data.length;) {
    const op = data[i++];
    const n = [2,2,6,4,0][op];
    if (n === undefined || (!commands.length && op !== 0) || i+n > data.length) {
      throw new Error("Unsupported PDF path command");
    }
    const xy = Array.from(data.slice(i, i+n));
    if (!xy.every(finite)) throw new Error("Invalid PDF path coordinate");
    commands.push([names[op], ...xy]);
    i += n;
  }
  if (close && commands.at(-1)?.[0] !== "Z") commands.push(["Z"]);
  return commands;
}

function polyline(commands, matrix = IDENTITY) {
  const result = [];
  let points, count=0;
  const append=point=>{
    if (++count>MAX_POINTS) throw new GeometryLimit("PDF path exceeds the flattened point limit");
    points.push(point);
  };
  for (const [op, ...xy] of commands) {
    const p = [];
    for (let i = 0; i < xy.length; i += 2) p.push(mapPoint(matrix, xy.slice(i, i+2)));
    if (op === "M") { result.push(points=[]); append(p[0]); }
    else if (op === "L") append(p[0]);
    else if (op === "Z") append(points[0]);
    else if (op === "C") flatten(points.at(-1), ...p, append);
    else if (op === "Q") {
      const a = points.at(-1), [q,d] = p;
      flatten(a,mix(a,q,2/3),mix(d,q,2/3),d,append);
    }
  }
  return result.filter(p => p.length > 1);
}

function clipShape(commands, matrix, evenOdd = false) {
  return { commands, matrix, evenOdd, polygons: polyline(commands, matrix) };
}

function rectShape({ left, top, right, bottom }, matrix = IDENTITY) {
  return clipShape([["M",left,top],["L",right,top],["L",right,bottom],["L",left,bottom],["Z"]], matrix);
}

// A frame drawn on the page is not itself a clipping instruction. Keep only
// actual rectangular clips as evidence that markers belong to a nested plot.
function rectangleClipBounds({polygons}) {
  if (polygons.length!==1 || polygons[0].length>7) return [];
  const p=polygons[0].filter((v,i,a)=>!i || distance(v,a[i-1])>EPS);
  if (p.length>1 && distance(p[0],p.at(-1))<EPS) p.pop();
  if (p.length!==4) return [];
  const edges=p.map(([x,y],i)=>{
    const [u,v]=p[(i+1)%4];
    return Math.abs(x-u)<EPS ? "v" : Math.abs(y-v)<EPS ? "h" : "?";
  }).join("");
  return edges==="hvhv" || edges==="vhvh" ? [pointBounds([p])] : [];
}

// Estimate centerlines from local outlines, but validate them against the
// entire PDF paint object, including hole contours and self intersections.
function indexedFill(polygons, evenOdd) {
  const edges=[];
  for (const p of polygons) for (let i=0;i<p.length;i++) {
    const a=p[i], b=p[(i+1)%p.length];
    if (distance(a,b)<EPS) continue;
    edges.push({a,b,left:Math.min(a[0],b[0]),right:Math.max(a[0],b[0]),
      top:Math.min(a[1],b[1]),bottom:Math.max(a[1],b[1])});
  }
  function branch(items) {
    const box={left:Infinity,right:-Infinity,top:Infinity,bottom:-Infinity};
    for (const e of items) {
      box.left=Math.min(box.left,e.left); box.right=Math.max(box.right,e.right);
      box.top=Math.min(box.top,e.top); box.bottom=Math.max(box.bottom,e.bottom);
    }
    if (items.length<=12) return {...box,items};
    const x=box.right-box.left>=box.bottom-box.top;
    items.sort((a,b)=>x ? (a.left-b.left)+(a.right-b.right) : (a.top-b.top)+(a.bottom-b.bottom));
    const mid=items.length>>1;
    return {...box,children:[branch(items.slice(0,mid)),branch(items.slice(mid))]};
  }
  const root=branch(edges);
  let budget=4_000_000;
  return {evenOdd,query(left,top,right,bottom,visit) {
    const matches = e => e.right >= left-EPS && e.left <= right+EPS && e.bottom >= top-EPS && e.top <= bottom+EPS;
    const walk = node => {
      if (--budget<0) throw new GeometryLimit("PDF fill validation is too complex");
      if (!matches(node)) return;
      if (node.children) { walk(node.children[0]); walk(node.children[1]); }
      else for (const e of node.items) if (matches(e)) visit(e.a,e.b);
    };
    walk(root);
  }};
}

function contains(point, clip) {
  let winding = 0;
  let boundary = false;
  const test = (a,b) => {
    if (boundary || distance(a,b)<EPS) return;
    if (chordDistance(point,a,b)<EPS) { boundary=true; return; }
    const side = cross(sub(b,a),sub(point,a));
    if (a[1] <= point[1] && b[1] > point[1] && side > 0) winding++;
    if (b[1] <= point[1] && a[1] > point[1] && side < 0) winding--;
  };
  if (clip.query) clip.query(point[0],point[1],Infinity,point[1],test);
  else for (const p of clip.polygons) for (let i=0;i<p.length;i++) test(p[i],p[(i+1)%p.length]);
  return boundary || (clip.evenOdd ? Math.abs(winding)%2 === 1 : winding !== 0);
}

function clipRuns(runs, clips) {
  const edges = clips.reduce((n,c) => n+(c.polygons?.reduce((m,p) => m+p.length,0)??0),0);
  if (edges*runs.reduce((n,p) => n+p.length-1,0) > 4_000_000) {
    throw new GeometryLimit("PDF clipping is too complex");
  }
  const result = [];
  for (const run of runs) {
    let current = null;
    for (let i = 1; i < run.length; i++) {
      const a = run[i-1], b = run[i], d = sub(b,a), times = [0,1];
      if (distance(a,b) < EPS) continue;
      const intersect = (c,end) => {
        const e=sub(end,c), det=cross(d,e);
        if (Math.abs(det)<EPS) return;
        const t = cross(sub(c,a),e)/det, u = cross(sub(c,a),d)/det;
        if (t > EPS && t < 1-EPS && u >= -EPS && u <= 1+EPS) times.push(t);
      };
      for (const clip of clips) {
        if (clip.query) clip.query(Math.min(a[0],b[0]),Math.min(a[1],b[1]),
          Math.max(a[0],b[0]),Math.max(a[1],b[1]),intersect);
        else for (const p of clip.polygons) for (let j=0;j<p.length;j++) intersect(p[j],p[(j+1)%p.length]);
      }
      times.sort((x,y) => x-y);
      for (let j=1; j<times.length; j++) {
        const t=times[j-1], u=times[j];
        if (u-t < EPS) continue;
        if (!clips.every(c => contains(mix(a,b,(t+u)/2),c))) {
          current = null;
          continue;
        }
        const enter = mix(a,b,t), leave = mix(a,b,u);
        if (!current || distance(current.at(-1),enter) > EPS) result.push(current = [enter]);
        if (distance(current.at(-1),leave) > EPS) current.push(leave);
      }
    }
  }
  return result.filter(p => p.length >= 2);
}

export function extractPaths(operators, { OPS, viewport, optionalContent }) {
  const operatorCount = Math.min(operators.fnArray.length,100_000);
  let limited = operatorCount < operators.fnArray.length;
  let strokesFull=false, fillsFull=false;
  const frame = rectShape({ left: 0, top: 0, right: viewport.width, bottom: viewport.height });
  let state = { matrix: Array.from(viewport.transform), clips: [frame], color: "#000000", fillColor: "#000000",
    alpha: 1, fillAlpha: 1, width: 1, cap: 0, join: 0, miter: 10, dash: [], dashOffset: 0,
    unsupported: false, overprint: false, scope: 0 };
  const saved = [], visible = [], paths = [], outlines = [], markers = [], warnings = new Set();
  const markerFrames=new WeakMap();
  let pendingClip = null, total = 0, fillTotal = 0, batch = 0, nextScope = 1;
  const strokes = new Set([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke,
    OPS.closeFillStroke, OPS.closeEOFillStroke]);
  const fills = new Set([OPS.fill,OPS.eoFill,OPS.fillStroke,OPS.eoFillStroke,OPS.closeFillStroke,OPS.closeEOFillStroke]);
  const markerColor = color => /^#[\da-f]{6}$/i.test(color ?? "") && color.toLowerCase()!=="#ffffff";
  const close = new Set([OPS.closeStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
  const save = () => { saved.push(state); state = {...state,scope:nextScope++}; };
  const restore = () => { if (saved.length) state = saved.pop(); pendingClip = null; };
  function appendClip(clip) { state.clips = [...state.clips,clip]; }
  function addBBox(bbox) {
    const [left,top,right,bottom] = bbox;
    appendClip(rectShape({ left,top,right,bottom }, state.matrix));
  }
  function dash(pattern, phase) {
    if (pattern.length > 128 || !Array.from(pattern).every(n => finite(n) && n >= 0) || !finite(phase)) {
      state.unsupported = true;
      return;
    }
    state.dash = Array.from(pattern);
    state.dashOffset = phase;
  }
  function gState(args) {
    for (const [key,value] of args) {
      if (key === "CA") state.alpha = value;
      else if (key === "ca") state.fillAlpha = value;
      else if (key === "OP") state.overprint = !!value;
      else if (key === "LW") state.width = value;
      else if (key === "LC") state.cap = value;
      else if (key === "LJ") state.join = value;
      else if (key === "ML") state.miter = value;
      else if (key === "D") dash(...value);
      else if ((key === "SMask" && value) || (key === "BM" && value !== "source-over") || (key === "TR" && value)) {
        state.unsupported = true;
      }
    }
  }
  for (let i=0; i<operatorCount; i++) {
    const op = operators.fnArray[i], args = operators.argsArray[i] ?? [];
    if (op === OPS.save) save();
    else if (op === OPS.restore) restore();
    else if (op === OPS.transform) state.matrix = multiply(state.matrix,args);
    else if (op === OPS.setStrokeRGBColor) state.color = args[0];
    else if (op === OPS.setStrokeColorN || op === OPS.setStrokeTransparent) state.color = null;
    else if (op === OPS.setFillRGBColor) state.fillColor = args[0];
    else if (op === OPS.setFillColorN || op === OPS.setFillTransparent) state.fillColor = null;
    else if (op === OPS.setLineWidth) state.width = args[0];
    else if (op === OPS.setLineCap) state.cap = args[0];
    else if (op === OPS.setLineJoin) state.join = args[0];
    else if (op === OPS.setMiterLimit) state.miter = args[0];
    else if (op === OPS.setDash) dash(...args);
    else if (op === OPS.setGState) gState(args[0]);
    else if (op === OPS.setTextRenderingMode && args[0] >= 4) state.unsupported = true;
    else if (op === OPS.paintFormXObjectBegin) {
      save();
      if (args[0]) state.matrix = multiply(state.matrix,args[0]);
      if (args[1]) addBBox(args[1]);
    } else if (op === OPS.paintFormXObjectEnd || op === OPS.endGroup) restore();
    else if (op === OPS.beginGroup) {
      save();
      const g = args[0];
      if (g.matrix) state.matrix = multiply(state.matrix,g.matrix);
      if (g.bbox) addBBox(g.bbox);
      if (g.smask || g.knockout) state.unsupported = true;
    } else if (op === OPS.beginMarkedContent) visible.push(true);
    else if (op === OPS.beginMarkedContentProps) visible.push(args[0] !== "OC" || !!optionalContent?.isVisible(args[1]));
    else if (op === OPS.endMarkedContent) visible.pop();
    else if (op === OPS.clip || op === OPS.eoClip) pendingClip = op === OPS.eoClip;
    else if (op === OPS.constructPath) {
      const [paint, data] = args;
      const onLayer = visible.every(Boolean);
      const stroke = onLayer && strokes.has(paint) && state.alpha>0;
      const stroked = !strokesFull && stroke;
      const filled = (paint === OPS.fill || paint === OPS.eoFill) && !state.unsupported && state.fillAlpha > 0 &&
        onLayer && plausibleFillColor(state.fillColor) && !fillsFull;
      const markerFill = onLayer && fills.has(paint) && state.fillAlpha>0 && markerColor(state.fillColor);
      const markerStroke = stroke && !state.dash.length && markerColor(state.color);
      const markerPaint = !state.unsupported && (markerFill || markerStroke) && data?.[0]?.length<=120_000;
      if (!stroked && !filled && !markerPaint && pendingClip === null) continue;
      try {
        if (pendingClip !== null && !ArrayBuffer.isView(data?.[0])) throw new Error("Unsupported PDF clip");
        if (!ArrayBuffer.isView(data?.[0])) continue;
        const commands = readCommands(data[0],close.has(paint));
        let polygons, fillRegion;
        const getPolygons=()=>polygons ??= polyline(commands,state.matrix);
        const getFill=()=>fillRegion ??= indexedFill(getPolygons(),paint===OPS.eoFill ||
          paint===OPS.eoFillStroke || paint===OPS.closeEOFillStroke);
        if (stroked && !state.unsupported && /^#[\da-f]{6}$/i.test(state.color ?? "")) {
          const runs = clipRuns(polyline(commands,state.matrix),state.clips);
          if (runs.length) {
            const points = runs.reduce((n,p) => n+p.length,0);
            if (total+points>MAX_POINTS || paths.length>=10_000) limited=strokesFull=true;
            else {
              total+=points;
              paths.push({ ...state, id: i, commands, runs });
              if (commands.length >= 24) {
                const box = pointBounds(runs);
                if (Math.max(box.right-box.left,box.bottom-box.top) >= 25) batch++;
              }
            }
          }
        } else if (stroked) warnings.add("部分描边样式不受支持。");
        if (filled && commands.length >= 4) {
          if (data[0].length>=60_000) limited=true;
          else {
            const evenOdd=paint===OPS.eoFill;
            const estimated=outlineMidpoints(getPolygons(),()=>{ limited=true; });
            const runs=estimated.length ? clipRuns(estimated,[getFill(),...state.clips]) : [];
            if (runs.length) {
              const points=runs.reduce((sum,p) => sum+p.length,0);
              if (fillTotal+points>MAX_POINTS || outlines.length>=8000) limited=fillsFull=true;
              else {
                fillTotal+=points;
                outlines.push({id:i,color:state.fillColor,alpha:state.fillAlpha,
                  clips:state.clips,matrix:state.matrix,commands,runs,bounds:pointBounds(runs),batch,
                  evenOdd,origin:"outline",fragmentCount:estimated.length});
              }
            }
          }
        }
        if (markerPaint && markers.length<15_000) {
          const shapes=readMarkerShapes(commands,{filled:markerFill,stroked:markerStroke,
            transform:point=>mapPoint(state.matrix,point),flatten:polyline,paintContains:p=>contains(p,getFill())});
          for (const shape of shapes) {
            if (!state.clips.every(c=>contains(shape.center,c))) continue;
            if (markers.length>=15_000) { limited=true; break; }
            if (!markerFrames.has(state.clips)) markerFrames.set(state.clips,state.clips.slice(1).flatMap(rectangleClipBounds));
            const [a,b,c,d]=state.matrix;
            // A stroked outline describes the middle of its rim. Compare
            // its visible outer size with a ring drawn as a compound fill.
            const join=shape.kind==="diamond" && state.join===0 && state.miter>=Math.SQRT2 ? Math.SQRT2 : 1;
            const rim=shape.fromStroke && ["square","diamond","circle"].includes(shape.kind) ? state.width*join : 0;
            const box=shape.bounds;
            const styleDiameter=Math.max(box.right-box.left+rim*Math.hypot(a,c),box.bottom-box.top+rim*Math.hypot(b,d));
            markers.push({...shape,id:markers.length,color:shape.fromStroke ? state.color : state.fillColor,
              styleDiameter,clipBoxes:markerFrames.get(state.clips)});
          }
        } else if (markerPaint) limited=true;
        if (pendingClip !== null) appendClip(clipShape(commands,state.matrix,pendingClip));
      } catch (error) {
        if (error instanceof GeometryLimit) limited=true;
        warnings.add(error.message);
        if (pendingClip !== null) state.unsupported = true;
      } finally { pendingClip = null; }
    }
  }
  return { paths, outlines, markers, warnings: [...warnings], limited };
}

const comparableClips = clips => clips.map(c => [c.evenOdd,c.matrix,c.commands]);
const styleFields = p => [p.width,p.cap,p.join,p.miter,p.dash,p.dashOffset];

function uniqueStrokes(paths) {
  const kept = [], paint = new Map();
  for (const p of paths) {
    if (p.alpha !== 1 || p.overprint || p.commands.length > 12000) { kept.push(p); continue; }
    // Compare the full original commands, transform, stroke style and clips.
    // Similar curves or curves that only coincide inside the new crop stay separate.
    // For an identical opaque repaint, the later paint is the visible one.
    const key = JSON.stringify([p.matrix,p.commands,styleFields(p),comparableClips(p.clips)]);
    if (!paint.has(key) || paint.get(key).id < p.id) paint.set(key,p);
  }
  return kept.concat([...paint.values()]);
}

function plotHorizontalEdges(paths, rect) {
  const width = rect.right-rect.left, height = rect.bottom-rect.top;
  const frames = [];
  for (const p of paths) {
    const run = p.runs[0];
    if (p.dash.length || p.runs.length !== 1 || run.length !== 5 || distance(run[0],run[4]) > .2) continue;
    const box = pointBounds([run]);
    const w = box.right-box.left, h = box.bottom-box.top;
    if (w<.68*width || w>1.14*width || h<.68*height || h>1.14*height ||
        !containsBounds(rect,box,Math.min(width,height)*.09)) continue;
    if (run.slice(0,4).every((p,i) => {
      const q = run[i+1];
      return (Math.abs(p[0]-q[0]) < .2 && Math.abs(p[1]-q[1]) > .85*h) ||
        (Math.abs(p[1]-q[1]) < .2 && Math.abs(p[0]-q[0]) > .85*w);
    })) frames.push(box);
  }
  frames.sort((a,b) => Math.abs(a.bottom-rect.bottom)+Math.abs(a.top-rect.top)-
    Math.abs(b.bottom-rect.bottom)-Math.abs(b.top-rect.top));
  return frames.length ? [frames[0].top,frames[0].bottom] : [rect.top,rect.bottom];
}

function collectClippedSeries(strokes, edges, rect) {
  const pooled = new Map(), kept = [];
  for (const p of strokes) {
    const run = p.runs[0];
    if (p.scope === 0 || p.scope === undefined || p.dash.length || p.overprint || p.alpha !== 1 ||
        p.inset || p.commands.length < 3 || p.runs.length !== 1 || distance(run[0],run.at(-1)) < EPS) {
      kept.push(p); continue;
    }
    const [left,right] = run[0][0] < run.at(-1)[0] ? [run[0],run.at(-1)] : [run.at(-1),run[0]];
    const direction = run[0] === left ? 1 : -1;
    if (right[0]-left[0] < .01 || run.some((point,i) => i && (point[0]-run[i-1][0])*direction < -.015)) {
      kept.push(p); continue;
    }
    const key = JSON.stringify([p.scope,p.color,p.matrix.slice(0,4),styleFields(p),comparableClips(p.clips)]);
    if (!pooled.has(key)) pooled.set(key,[]);
    pooled.get(key).push({path:p,left,right});
  }
  const seamMargin = Math.min(5,Math.max(1.5,(rect.bottom-rect.top)*.035));
  const maxGap = Math.min(3.5,Math.max(1.1,(rect.right-rect.left)*.015));
  for (const items of pooled.values()) {
    items.sort((a,b) => a.left[0]-b.left[0] || a.path.id-b.path.id);
    let chain = [];
    const flush = () => {
      if (chain.length===1) kept.push(chain[0].path);
      else if (chain.length) {
        const parts = chain.map(x => x.path);
        const anchor = parts.reduce((largest,p) => p.length > largest.length ? p : largest);
        const likelyCurve = parts.some(p => p.likelyCurve);
        kept.push({...anchor,sourceShapes:parts,runs:parts.flatMap(p => p.runs),likelyCurve,
          length:parts.reduce((sum,p) => sum+p.length,0),
          rank:likelyCurve ? Math.max(...parts.map(p => p.rank)) : anchor.rank});
      }
      chain = [];
    };
    for (const item of items) {
      if (chain.length) {
        const a = chain.at(-1).right, b = item.left, gap = b[0]-a[0];
        // A shared graphics scope is not enough: both ends must be clipped
        // at the same horizontal axis edge, with adjacent non-overlapping X.
        if (!(gap >= -EPS && gap <= maxGap && Math.abs(b[1]-a[1]) < .25 &&
              edges.some(edge => Math.abs(a[1]-edge)<seamMargin && Math.abs(b[1]-edge)<seamMargin))) flush();
      }
      chain.push(item);
    }
    flush();
  }
  return kept;
}

// Recognize a short filled swatch only alongside two matching horizontal
// samples on distinct nearby rows. Keep legend debris out of CSV.
function filledLegendSwatches(strokes, outlines, rect) {
  const samples=[];
  const measure=box=>({x:box.left,y:(box.top+box.bottom)/2,w:box.right-box.left,h:box.bottom-box.top});
  for (const p of strokes) {
    const {x,y,w,h}=measure(pointBounds(p.runs));
    if (w>=6 && w<=26 && h<.12) samples.push({x,y,w});
  }
  return outlines.filter(p=>{
    const {x,y,w,h}=measure(p.bounds);
    if (w<6 || w>26 || h>.12 || !containsBounds(rect,p.bounds,.25)) return false;
    const rows=new Set(samples.filter(s=>Math.abs(s.x-x)<.7 && Math.abs(s.w-w)<1.6 &&
      Math.abs(s.y-y)>3 && Math.abs(s.y-y)<29).map(s=>Math.round(s.y)));
    return rows.size>=2;
  });
}

function singleFragmentEnvelope(runs, rect) {
  const bins=new Map(), step=Math.max(1,(rect.right-rect.left)/70);
  for (const run of runs) for (const [x,y] of run) {
    const key=Math.floor((x-rect.left)/step);
    const limits=bins.get(key);
    if (limits) { limits[0]=Math.min(limits[0],y); limits[1]=Math.max(limits[1],y); }
    else bins.set(key,[y,y]);
  }
  // Closer tracks cannot be confidently separated by this check alone:
  // a single matching legend row is still required.
  const typical=Math.max(2.5,(rect.bottom-rect.top)*.035);
  return [...bins.values()].filter(([lo,hi])=>hi-lo<=typical).length >= bins.size*.8;
}

export function candidatesInRect(paths, rect, outlines = []) {
  if (![rect.left,rect.top,rect.right,rect.bottom].every(finite) ||
      rect.right-rect.left < 1 || rect.bottom-rect.top < 1) return [];
  const clip = rectShape(rect);
  const insets = enclosedFrames(paths,rect);
  const insetOf = box => insets.findIndex(frame => containsBounds(frame,box,1));
  const stroked = paths.flatMap(path => {
    const runs = clipRuns(path.runs,[clip]);
    if (!runs.length) return [];
    let length = 0, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, border = true;
    for (const run of runs) for (let i=0; i<run.length; i++) {
      const [x,y] = run[i];
      minX = Math.min(minX,x); maxX = Math.max(maxX,x);
      minY = Math.min(minY,y); maxY = Math.max(maxY,y);
      if (i) length += distance(run[i-1],run[i]);
      border &&= Math.min(x-rect.left,rect.right-x,y-rect.top,rect.bottom-y) < 2;
    }
    const coverage = Math.max((maxX-minX)/(rect.right-rect.left),(maxY-minY)/(rect.bottom-rect.top));
    const closed = path.commands.at(-1)?.[0] === "Z" ||
      (path.runs.length === 1 && distance(path.runs[0][0],path.runs[0].at(-1)) < EPS);
    const inset = insetOf({left:minX,right:maxX,top:minY,bottom:maxY}) !== -1;
    const likelyCurve = !inset && !border && !closed && coverage >= .15 && length >= 5 && path.commands.length >= 3;
    return [{ ...path, runs, clips: [...path.clips,clip], length, coverage, likelyCurve,
      inset, rank: (likelyCurve ? 1 : 0) + coverage - (border || closed || inset ? 1 : 0) }];
  });
  const result = collectClippedSeries(uniqueStrokes(stroked),plotHorizontalEdges(paths,rect),rect);
  const swatches=filledLegendSwatches(stroked,outlines,rect);
  const swatchIds=new Set(swatches.map(p=>p.id)), swatchColors=new Map();
  for (const {color} of swatches) swatchColors.set(color,(swatchColors.get(color)??0)+1);
  // Neutral fragments need geometric support, not just shared paint color.
  // A unique colored legend swatch can identify fragments of its exact
  // paint color, never composite colors from overlapping curves.
  const groups = new Map();
  for (const shape of outlines) {
    if (swatchIds.has(shape.id) || !overlaps(shape.bounds,rect)) continue;
    const runs = clipRuns(shape.runs,[clip]);
    if (!runs.length) continue;
    const inset = insetOf(shape.bounds);
    const gray=grayFill(shape.color), legend=!gray && inset===-1 && swatchColors.get(shape.color)===1;
    const key = gray || legend ? [shape.batch,shape.color,inset].join("/") : shape.id;
    const group = groups.get(key) ?? {shapes:[],inset:inset !== -1,gray,legend};
    group.shapes.push({...shape,runs,clips:[...shape.clips,clip]});
    groups.set(key,group);
  }
  for (const {shapes:pool,inset,gray,legend} of groups.values()) for (const shapes of gray ? relatedOutlines(pool) : [pool]) {
    const runs=shapes.flatMap(p=>p.runs);
    const box = pointBounds(runs), width=rect.right-rect.left, height=rect.bottom-rect.top;
    const coverage = Math.max((box.right-box.left)/width,(box.bottom-box.top)/height);
    const {id,color} = shapes[0];
    const length = runs.reduce((sum,r) => sum+r.slice(1).reduce((n,p,i) => n+distance(p,r[i]),0),0);
    // Validation may split one outline at a hole. That is not evidence that
    // it was a dashed curve or that separate painted fragments belong to it.
    const fragments=shapes.reduce((n,p)=>n+(p.fragmentCount??p.runs.length),0);
    const supportedFragments=Math.min(fragments,runs.length);
    const fragmented = supportedFragments>=6 && (shapes.length>=8 || supportedFragments>=12);
    // The old dash-count rule is not evidence against one long solid outline.
    // Keep such objects selectable without promoting a filled axis/rule.
    const continuous = shapes.length===1 && fragments===1 && length>=15 && coverage>=.15;
    if (!continuous && (!fragmented || coverage<(inset ? .16 : .53) || length<15)) continue;
    const partial=legend && shapes.length>1;
    if (partial && !singleFragmentEnvelope(runs,rect)) continue;
    if (partial) runs.sort((a,b)=>Math.min(a[0][0],a.at(-1)[0])-Math.min(b[0][0],b.at(-1)[0]));
    const likelyCurve = !inset && fragmented;
    result.push({id,color,dash:[],runs,origin:"outline",sourceShapes:shapes,partial,
      inset,length,coverage,likelyCurve,rank:(likelyCurve ? 1 : 0)+coverage});
  }
  return result.sort((a,b) => b.rank-a.rank || b.length-a.length || a.id-b.id);
}

const d = commands => commands.map(([op,...xy]) => [op,...xy.map(fmt)].join(" ")).join(" ");
const transform = matrix => `matrix(${matrix.map(fmt).join(" ")})`;

export function svgContents(paths, preview = false) {
  const primitives = paths.filter(p=>p.origin!=="marker").flatMap(p => p.sourceShapes ?? [p]);
  const clipIds = new Map();
  for (const p of primitives) for (const c of p.clips) {
    if (!clipIds.has(c)) clipIds.set(c,`clip-${clipIds.size}`);
  }
  const defs = Array.from(clipIds, ([c,id]) => `<clipPath id="${id}"><path d="${d(c.commands)}" transform="${transform(c.matrix)}" clip-rule="${c.evenOdd ? "evenodd" : "nonzero"}"/></clipPath>`).join("");
  const strokes = primitives.sort((a,b) => a.id-b.id).map(p => {
    if (p.origin === "outline") {
      let fill = `<path id="outline-${p.id}" stroke="none" fill="${p.color}" fill-opacity="${fmt(Math.min(1,p.alpha))}" fill-rule="${p.evenOdd ? "evenodd" : "nonzero"}" d="${d(p.commands)}" transform="${transform(p.matrix)}"/>`;
      for (const c of p.clips) fill = `<g clip-path="url(#${clipIds.get(c)})">${fill}</g>`;
      return fill;
    }
    let width = finite(p.width) && p.width > 0 ? p.width : 0.25;
    if (preview) {
      const scale = Math.sqrt(Math.abs(p.matrix[0]*p.matrix[3]-p.matrix[1]*p.matrix[2]));
      width = Math.max(width, 1.55/Math.max(scale,.01));
    }
    const dashAttrs = p.dash.length ? ` stroke-dasharray="${p.dash.map(fmt).join(" ")}" stroke-dashoffset="${fmt(p.dashOffset)}"` : "";
    let stroke = `<path id="path-${p.id}" fill="none" stroke="${p.color}" d="${d(p.commands)}" transform="${transform(p.matrix)}" stroke-width="${fmt(width)}" stroke-opacity="${fmt(Math.min(1,p.alpha))}" stroke-linecap="${["butt","round","square"][p.cap] ?? "butt"}" stroke-linejoin="${["miter","round","bevel"][p.join] ?? "miter"}" stroke-miterlimit="${finite(p.miter) ? Math.max(1,p.miter) : 10}"${dashAttrs}/>`;
    for (const c of p.clips) stroke = `<g clip-path="url(#${clipIds.get(c)})">${stroke}</g>`;
    return stroke;
  }).join("");
  const estimate = preview ? paths.filter(p => p.origin === "outline").map(p => {
    const parts = p.runs.flatMap(r => r.map(([x,y],i) => [i ? "L" : "M",x,y]));
    return `<path d="${d(parts)}" fill="none" stroke="${p.color}" stroke-width="1.3" stroke-linecap="round"/>`;
  }).join("") : "";
  const markers = preview ? paths.filter(p=>p.origin==="marker").flatMap(p=>p.symbols.map(s=>
    `<circle class="pdf-marker-center" cx="${fmt(s.center[0])}" cy="${fmt(s.center[1])}" r="${fmt(s.diameter/2+.65)}" fill="none" stroke="#167fda" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`)).join("") : "";
  return `<defs>${defs}</defs>${strokes}${estimate}${markers}`;
}

export function exportSvg(paths, rect) {
  const w = rect.right-rect.left, h = rect.bottom-rect.top;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${[rect.left,rect.top,w,h].map(fmt).join(" ")}" width="${fmt(w)}" height="${fmt(h)}"><title>Selected published PDF strokes</title>${svgContents(paths)}</svg>\n`;
}

export function calibrationMap(axis) {
  if (!["linear","log"].includes(axis?.scale) || axis.points?.length !== 2 ||
    axis.points.some(p => !Number.isFinite(p.pixel) || !Number.isFinite(p.value)) ||
    Math.abs(axis.points[0].pixel-axis.points[1].pixel) < 0.01) return null;
  const model = fitCalibrationModel(axis);
  if (!model) return null;
  return n => {
    const value = model.intercept + model.slope*n;
    return axis.scale === "log" ? 10**value : value;
  };
}

export function calibratedAxisValue(map, scale, pagePosition) {
  const value = map?.(pagePosition);
  return Number.isFinite(value) && (scale !== "log" || value > 0) ? value : null;
}

export const yKeyForCurve = (path, assignments) => assignments?.get(path.id) === "yr" ? "yr" : "y";
const yColumn = key => key === "yr" ? "y_right" : "y_left";
export const axisCaption = (key, dual = false, language = "zh") => language === "en"
  ? key === "x" ? "X axis" : key === "yr" ? "Right Y axis" : dual ? "Left Y axis" : "Y axis"
  : key === "x" ? "X 轴" : key === "yr" ? "右 Y 轴" : dual ? "左 Y 轴" : "Y 轴";

function exportError(localizedMessage, language) {
  return Object.assign(new Error(localizedMessage(language)),{localizedMessage});
}

function exportProjection(paths, axes, assignments, language) {
  if (!axes) return () => point => point;
  const needed = new Set(["x",...paths.map(path => yKeyForCurve(path,assignments))]);
  const converters = new Map([...needed].map(key => [key,calibrationMap(axes[key])]));
  const missing = [...needed].filter(key => !converters.get(key));
  if (missing.length) throw exportError(lang => {
    if (!assignments) return lang === "en" ? "Calibrate both axes first." : "请先完成两轴标定。";
    const names = missing.map(key => axisCaption(key,true,lang));
    return lang === "en" ? "Calibrate the following axes first: "+names.join(", ")+"."
      : "请先完成"+names.join("、")+"标定。";
  },language);
  return path => {
    const key = yKeyForCurve(path,assignments), xmap = converters.get("x"), ymap = converters.get(key);
    return ([x,y]) => {
      const a = calibratedAxisValue(xmap,axes.x.scale,x), b = calibratedAxisValue(ymap,axes[key].scale,y);
      if (a === null || b === null) throw exportError(lang => lang === "en"
        ? "The calibrated coordinates are outside the valid numeric range." : "标定超出有效数值范围。",language);
      return [a,b];
    };
  };
}

export const defaultCurveName = (index,language) => (language === "en" ? "Curve " : "曲线 ")+(index+1);

function exportLabel(path, index, names, language, includeEstimate = true) {
  const entered = String(names.get(path.id) ?? "").replace(/[\r\n]+/g," ").trim();
  const name = entered || defaultCurveName(index,language);
  // Spreadsheet readers may evaluate a header as a formula even if quoted.
  const safeName = /^[=+\-@＝＋－＠]/.test(name) ? "'"+name : name;
  if (includeEstimate && path.origin==="marker") return safeName+(language==="en" ? " (marker centers)" : "（标记中心）");
  if (!includeEstimate || path.origin !== "outline") return safeName;
  return safeName+(language === "en"
    ? path.partial ? " (estimated centerline; reliable fragments only; gaps unrecovered)" : " (estimated centerline)"
    : path.partial ? "（估计中心；仅可靠片段，缺口未恢复）" : "（估计中心）");
}

export function pairedSeries(paths, axes, names, assignments, language) {
  const mapperFor = exportProjection(paths,axes,assignments,language);
  const longest = paths.reduce((n,p) => Math.max(n,p.runs.reduce((sum,r) => sum+r.length,0)+
    (p.origin==="marker" ? 0 : Math.max(0,p.runs.length-1))),0);
  if (longest*paths.length > 1_500_000) {
    throw exportError(lang => lang === "en"
      ? "The paired CSV is too large. Export fewer curves or use the path details CSV."
      : "并列 CSV 过大，请减少同时导出的曲线，或改用路径明细 CSV。",language);
  }
  return paths.map((path,index) => {
    const mapPoint = mapperFor(path);
    const data = [];
    for (const run of path.runs) {
      if (data.length && path.origin!=="marker") data.push(null); // Keep true path gaps, not artificial gaps between data points.
      for (const point of run) {
        const [dataX,dataY] = mapPoint(point);
        data.push({dataX,dataY});
      }
    }
    return {label:exportLabel(path,index,names,language),data,
      yLabel:axes && assignments ? yColumn(yKeyForCurve(path,assignments)) : undefined};
  });
}

export function pairedCsv(series, physical = true) {
  const rows = physical ? buildPairedCurveRows(series,"x","y") : buildPairedCurveRows(series,"page_x_pt","page_y_down_pt");
  return rows.map(row => row.map(csvEscape).join(",")).join("\n")+"\n";
}

export function exportCsv(paths, axes = null, names = new Map(), assignments = null, language = "zh") {
  return pairedCsv(pairedSeries(paths,axes,names,assignments,language),!!axes);
}

export function exportDetailedCsv(paths, axes = null, names = null, assignments = null, language = "zh") {
  const mapperFor = exportProjection(paths,axes,assignments,language);
  const includeAxis = !!axes && !!assignments;
  const coordinates = axes ? "x,y" : "page_x_pt,page_y_down_pt";
  const records = [`path_id,color,line_style,segment,${coordinates}${names ? ",curve_name" : ""}${includeAxis ? ",y_axis" : ""}`];
  const coordinate = n => String(Number(n.toPrecision(13)));
  const labels = names ? new Map(paths.map((p,i) => [p.id,csvEscape(exportLabel(p,i,names,language,false))])) : null;
  for (const p of [...paths].sort((a,b) => a.id-b.id)) {
    const mapPoint = mapperFor(p);
    const ySide = includeAxis ? yColumn(yKeyForCurve(p,assignments)).slice(2) : "";
    const lineStyle = p.origin==="marker" ? "marker-center" : p.origin === "outline"
      ? p.partial ? "outline-estimate-partial" : "outline-estimate" : p.dash.length ? "dashed" : "solid";
    p.runs.forEach((run,i) => {
      for (const point of run) {
        const [a,b] = mapPoint(point);
        records.push(`path-${p.id},${p.color},${lineStyle},${i+1},${coordinate(a)},${coordinate(b)}${labels ? ","+labels.get(p.id) : ""}${includeAxis ? ","+ySide : ""}`);
      }
    });
  }
  return records.join("\n")+"\n";
}
