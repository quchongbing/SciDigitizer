import { containsBounds, enclosedFrames, pointBounds } from "./outline.mjs";

const length=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
const midpoint=(a,b)=>[(a[0]+b[0])/2,(a[1]+b[1])/2];
const inside=([x,y],r)=>x>=r.left && x<=r.right && y>=r.top && y<=r.bottom;
const size=b=>Math.max(b.right-b.left,b.bottom-b.top);
const boundsCenter=b=>midpoint([b.left,b.top],[b.right,b.bottom]);
const sameCenter=.002; // PDF pt; distinct positions must not be merged.

function isClosed(subpath) {
  const first=subpath[0].slice(1), last=subpath.at(-1);
  return last[0]==="Z" || (last.length>1 && length(first,last.slice(-2))<.001);
}

function closedShape(subpath, filled, flatten) {
  if (!filled && !isClosed(subpath)) return null;
  const body=subpath.at(-1)[0]==="Z" ? subpath.slice(1,-1) : subpath.slice(1);
  if (body.length>=4 && body.length<=12 && body.every(c=>c[0]==="C") && isClosed(subpath)) {
    const [curve]=flatten(subpath);
    if (!curve) return null;
    const box=pointBounds([curve]), center=boundsCenter(box);
    const rx=(box.right-box.left)/2, ry=(box.bottom-box.top)/2;
    if (rx>0 && ry>0 && Math.max(rx,ry)/Math.min(rx,ry)<1.12 &&
        curve.every(([x,y])=>Math.abs(Math.hypot((x-center[0])/rx,(y-center[1])/ry)-1)<.07)) {
      return {kind:"circle",center,points:curve};
    }
  }
  if (body.length<3 || body.length>4 || !body.every(c=>c[0]==="L")) return null;
  const corners=[subpath[0],...body].map(c=>c.slice(1));
  if (length(corners[0],corners.at(-1))<.001) corners.pop();
  if (corners.length!==4) return null;
  const [a,b,c,d]=corners, center=midpoint(a,c), side=length(a,b);
  if (side<.15 || length(center,midpoint(b,d))>.03*side ||
      corners.some((v,i)=>Math.abs(length(v,corners[(i+1)%4])/side-1)>.09) ||
      Math.abs(length(a,c)/side-Math.SQRT2)>.12) return null;
  const axisAligned=Math.min(Math.abs(a[0]-b[0]),Math.abs(a[1]-b[1])) <= side*.1;
  return {kind:axisAligned ? "square" : "diamond",center,points:corners};
}

// Each result comes from a compact drawing object or a compatible pair of
// strokes in the same paint operation, never from vertices of a series line.
export function readMarkerShapes(commands,{filled,stroked,transform,flatten,paintContains}) {
  const result=new Map(), open=new Map(), contourBins=new Map();
  // Most scatter operators batch many disjoint symbols. Only ask the full
  // paint object about a hole if another compact contour covers this center.
  const cell=v=>Math.floor(v/25);
  function indexContour(box) {
    for (let x=cell(box.left);x<=cell(box.right);x++) for (let y=cell(box.top);y<=cell(box.bottom);y++) {
      const key=x+"/"+y;
      if (!contourBins.has(key)) contourBins.set(key,[]);
      const bucket=contourBins.get(key);
      if (bucket.length<=64) bucket.push(box);
    }
  }
  function overlapping(center) {
    const bucket=contourBins.get(cell(center[0])+"/"+cell(center[1]));
    if (!bucket) return false;
    if (bucket.length>64) return true;
    let count=0;
    return bucket.some(b=>inside(center,b) && ++count>1);
  }
  const add=({kind,center,points})=>{
    const box=pointBounds([points]);
    const diameter=size(box), small=Math.min(box.right-box.left,box.bottom-box.top);
    if (diameter>0 && diameter<=20 && small>0 && diameter/small<=1.9) {
      const key=(filled ? "paint" : kind)+"/"+center.map(v=>Math.round(v/sameCenter)).join("/");
      const prev=result.get(key);
      if (!prev || prev.diameter<diameter) {
        result.set(key,{kind,center,bounds:box,diameter,edge:points[0],compound:!!prev});
      } else prev.compound=true;
    }
  };
  function examine(subpath) {
    if (!subpath || subpath.length<2 || subpath.length>14) return;
    // Shape/orientation and Bézier tolerance belong to displayed page space.
    // The local path of a diamond (or a cross) can simply be a rotated square (or plus).
    subpath=subpath.map(c=>{
      const out=[c[0]];
      for (let i=1;i<c.length;i+=2) out.push(...transform([c[i],c[i+1]]));
      return out;
    });
    const controls=[];
    for (const c of subpath) for (let i=1;i<c.length;i+=2) controls.push([c[i],c[i+1]]);
    const probe=pointBounds([controls]);
    // Control handles may lie a little outside the actual painted outline.
    if (size(probe)>25) return;
    if (filled) indexContour(probe);
    const recognized=closedShape(subpath,filled,flatten);
    if (recognized) { add(recognized); return; }
    if (!stroked || subpath.length!==2 || subpath[1][0]!=="L") return;
    const [a,b]=subpath.map(c=>c.slice(1));
    const center=midpoint(a,b), distance=length(a,b);
    if (distance<.4) return;
    // Open x/+ markers are pairs of similarly sized perpendicular strokes.
    // Collect only pairs within the same operator; disconnected error bars
    // from other operators cannot be paired here.
    const key=center.map(v=>Math.round(v*100)).join("/");
    const group=open.get(key);
    if (group) {
      if (group.length<3) group.push({a,b,distance,center});
    } else open.set(key,[{a,b,distance,center}]);
  }
  let subpath=[];
  for (const command of commands) {
    if (command[0]==="M") { examine(subpath); subpath=[]; }
    if (subpath.length<=14) subpath.push(command);
  }
  examine(subpath);
  for (const entries of open.values()) {
    if (entries.length!==2) continue;
    const [p,q]=entries, dx=p.b[0]-p.a[0], dy=p.b[1]-p.a[1];
    if (Math.abs(q.distance/p.distance-1)>.14 ||
        Math.abs(dx*(q.b[0]-q.a[0])+dy*(q.b[1]-q.a[1]))>.12*p.distance*q.distance) continue;
    add({kind:Math.min(Math.abs(dx),Math.abs(dy))<=p.distance*.1 ? "plus" : "cross",
      center:midpoint(p.center,q.center),points:[p.a,p.b,q.a,q.b]});
  }
  return [...result.values()].flatMap(({edge,compound,...shape})=>{
    const {center,bounds,diameter}=shape;
    if (diameter<.7 || Math.min(bounds.right-bounds.left,bounds.bottom-bounds.top)<.42) return [];
    const closed=shape.kind!=="plus" && shape.kind!=="cross";
    let fromStroke=!filled || !closed, appearance=fromStroke ? "outline" : "filled";
    if (!fromStroke && (compound || overlapping(center)) && !paintContains(center)) {
      // Test slightly inside the outer boundary, not on it: an even-odd
      // double paint can cancel completely, leaving no visible marker.
      const rim=edge.map((v,i)=>v+(center[i]-v)*.0001);
      fromStroke=!paintContains(rim);
      if (fromStroke && !stroked) return [];
      appearance="outline";
    }
    return [{...shape,appearance,fromStroke}];
  });
}

export function markerTextBoxes(items, viewport) {
  return items.flatMap(item=>{
    if (!item.str?.trim() || !item.transform || !(item.width>0)) return [];
    const [a,b,,,x,y]=item.transform, norm=Math.hypot(a,b);
    if (!norm) return [];
    const [left,baseline]=viewport.convertToViewportPoint(x,y);
    const [right,endY]=viewport.convertToViewportPoint(x+a*item.width/norm,y+b*item.width/norm);
    const height=norm*Math.abs(viewport.scale*viewport.userUnit);
    if (right<=left || Math.abs(endY-baseline)>.5 || !(height>=3 && height<=28)) return [];
    return [{left,right,top:baseline-height,bottom:baseline,baseline,height,
      meaningful:/\p{L}/u.test(item.str)}];
  });
}

function legendMarkers(symbols, text, paths, rect) {
  if (!text.some(t=>t.meaningful) || !symbols.length) return new Set();
  const buckets=new Map(), step=16;
  for (const t of text) {
    if (!inside([t.left,t.baseline],rect)) continue;
    const key=Math.floor(t.baseline/step);
    if (buckets.has(key)) buckets.get(key).push(t); else buckets.set(key,[t]);
  }
  const rows=[];
  for (const marker of symbols) {
    const [x,y]=marker.center, row=Math.floor(y/step);
    let label=null;
    for (let i=row-1;i<=row+2;i++) {
      const entries=buckets.get(i);
      if (!entries || entries.length>160) continue;
      for (const t of entries) {
        const dx=t.left-x;
        if (!t.meaningful || dx<marker.diameter*.5+.5 || dx>34 ||
            y<t.top-1 || y>t.baseline+1.5) continue;
        if (!label || t.left<label.left) label=t;
      }
    }
    if (label) rows.push({marker,label});
  }
  const excluded=new Set();
  const boxSize=(rect.right-rect.left)*(rect.bottom-rect.top);
  const frameCandidates=[];
  const swatches=[];
  for (const p of paths) {
    if (p.runs.length!==1) continue;
    const [run]=p.runs;
    if (run.length>12) continue;
    const box=pointBounds([run]);
    if (!containsBounds(rect,box,.8)) continue;
    const w=box.right-box.left,h=box.bottom-box.top;
    if (w>=8 && w<=42 && h<.35) swatches.push({box,color:p.color});
    if (run.length!==5 || length(run[0],run[4])>.1 || w<22 || h<8 || w*h>boxSize*.22 || w<h*1.35) continue;
    if (run.slice(0,4).every(([x,y],i)=>{
      const [u,v]=run[i+1];
      return (Math.abs(x-u)<.1 && Math.abs(y-v)>.9*h) || (Math.abs(y-v)<.1 && Math.abs(x-u)>.9*w);
    })) frameCandidates.push(box);
  }
  // A single row needs extra evidence: a sample line, or a tight frame
  // containing labels and matching symbols only. For unframed scatter
  // legends, require two aligned label/symbol rows.
  for (const {marker,label} of swatches.length<=500 ? rows : []) {
    const [x,y]=marker.center;
    if (swatches.some(({box,color})=>color===marker.color && x>=box.left-1 && x<=box.right+1 &&
      Math.abs(y-box.top)<.8 && label.left>box.right-1 && label.left-box.right<16)) excluded.add(marker.id);
  }
  const byMarker=new Map(rows.map(row=>[row.marker,row.label]));
  for (const frame of frameCandidates.length<=100 ? frameCandidates : []) {
    const contained=symbols.filter(s=>inside(s.center,frame));
    if (!contained.length || !contained.every(s=>byMarker.has(s) &&
      containsBounds(frame,byMarker.get(s),1.2))) continue;
    if (text.some(t=>!t.meaningful && inside([t.left,t.baseline],frame))) continue;
    for (const s of contained) excluded.add(s.id);
  }
  // Bin by label position to bound comparisons for densely annotated plots.
  const aligned=new Map();
  for (const row of rows) {
    const k=Math.round(row.label.left/3);
    if (aligned.has(k)) aligned.get(k).push(row); else aligned.set(k,[row]);
  }
  for (const row of rows) {
    const {marker,label}=row, k=Math.round(label.left/3), [x,y]=marker.center;
    for (let i=k-1;i<=k+1;i++) {
      const group=aligned.get(i);
      if (!group || group.length>70) continue;
      if (group.some(other=>{
        const [u,v]=other.marker.center, dy=Math.abs(y-v);
        return dy>=.85*label.height && dy<=label.height*2.7 && Math.abs(x-u)<1.3 &&
          Math.abs(other.label.left-label.left)<1.8 && Math.abs(other.label.height-label.height)<2;
      })) { excluded.add(marker.id); break; }
    }
  }
  return excluded;
}

export function markerCandidates(symbols,paths,rect,{text=[],excluded=[]}={}) {
  const insets=enclosedFrames(paths,rect);
  const insetByClips=new Map();
  function insetIndex(clips) {
    if (!clips?.length || !insets.length) return -1;
    if (!insetByClips.has(clips)) {
      // Prefer the innermost matching PDF clip. Never discard observations
      // just because their centers happen to lie inside a rectangle.
      let index=-1, area=Infinity;
      for (const clip of clips) {
        const i=insets.findIndex(box=>["left","right","top","bottom"].every(k=>Math.abs(box[k]-clip[k])<.7));
        const a=(clip.right-clip.left)*(clip.bottom-clip.top);
        if (i>=0 && a<area) { area=a; index=i; }
      }
      insetByClips.set(clips,index);
    }
    return insetByClips.get(clips);
  }
  const cropped=symbols.filter(m=>inside(m.center,rect));
  const legend=legendMarkers(cropped,text,paths,rect);
  const geometryKey=s=>[insetIndex(s.clipBoxes),s.color,s.kind,...s.center.map(n=>Math.round(n/sameCenter)),Math.round(s.diameter*10)].join("/");
  const filled=new Set(cropped.filter(s=>s.appearance==="filled").map(geometryKey));
  // A separately painted, same-color rim around a filled marker isn't an
  // independent observation. Retain the fill once and keep genuinely open
  // symbols distinct from filled symbols elsewhere.
  const visible=cropped.filter(s=>s.appearance!=="outline" || !filled.has(geometryKey(s)));
  const omitted=new Set(visible.filter(m=>legend.has(m.id) || excluded.some(r=>inside(m.center,r))).map(m=>m.id));
  const styles=new Map();
  for (const s of visible) {
    const key=[insetIndex(s.clipBoxes),s.color,s.kind,s.appearance].join("/");
    if (styles.has(key)) styles.get(key).push(s); else styles.set(key,[s]);
  }
  const candidates=[];
  for (const list of styles.values()) {
    list.sort((a,b)=>a.styleDiameter-b.styleDiameter || a.id-b.id);
    let group=[];
    function flush() {
      const id=-1-group.reduce((n,m)=>Math.min(n,m.id),Infinity);
      const seen=new Map(), kept=[];
      // PDF generators may repaint one marker or draw its border separately.
      // Only collapse centers that coincide within numerical tolerance.
      for (const s of group.sort((a,b)=>a.id-b.id)) {
        if (omitted.has(s.id)) continue;
        const [x,y]=s.center.map(n=>Math.floor(n/sameCenter));
        let duplicate=false;
        for (let i=x-1;i<=x+1;i++) for (let j=y-1;j<=y+1;j++) {
          if (seen.get(i+"/"+j)?.some(other=>length(other.center,s.center)<sameCenter)) duplicate=true;
        }
        if (duplicate) continue;
        const key=x+"/"+y;
        if (seen.has(key)) seen.get(key).push(s); else seen.set(key,[s]);
        kept.push(s);
      }
      if (!kept.length) return;
      const {color,kind,appearance}=kept[0];
      const inset=insetIndex(kept[0].clipBoxes)>=0;
      candidates.push({id,color,kind,appearance,origin:"marker",dash:[],inset,
        likelyCurve:!inset && kept.length>=2,runs:kept.map(s=>[s.center]),symbols:kept});
    }
    for (const s of list) {
      if (group.length && s.styleDiameter-group[0].styleDiameter>Math.max(.16,group[0].styleDiameter*.13)) {
        flush(); group=[];
      }
      group.push(s);
    }
    if (group.length) flush();
  }
  candidates.sort((a,b)=>b.runs.length-a.runs.length || b.id-a.id);
  return {candidates,excludedCount:omitted.size};
}
