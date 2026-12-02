// A filled outline has no original centerline. Recover only local midpoints
// where a thin contour gives one unambiguous cross-section; never bridge dashes.
export function pointBounds(runs) {
  let left=Infinity, top=Infinity, right=-Infinity, bottom=-Infinity;
  for (const run of runs) for (const [x,y] of run) {
    left=Math.min(left,x); top=Math.min(top,y); right=Math.max(right,x); bottom=Math.max(bottom,y);
  }
  return {left,top,right,bottom};
}

export function containsBounds(outer, inner, tolerance = 0) {
  return outer.left <= inner.left+tolerance && outer.top <= inner.top+tolerance &&
    outer.right >= inner.right-tolerance && outer.bottom >= inner.bottom-tolerance;
}

export function overlaps(a,b) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

export function plausibleFillColor(color) {
  if (!/^#[\da-f]{6}$/i.test(color ?? "")) return false;
  const rgb = [1,3,5].map(i => parseInt(color.slice(i,i+2),16));
  return Math.min(...rgb)<225 && (Math.max(...rgb)>=55 || rgb.every(v=>v===rgb[0]));
}

export const grayFill = color => color.slice(1,3) === color.slice(3,5) && color.slice(3,5) === color.slice(5,7);

// Compound PDF objects stay intact. Distinct objects may be grouped only
// when the curve fragments have nearby, direction-compatible endpoints.
export function relatedOutlines(items, reach=4) {
  if (items.length<2) return items.map(item=>[item]);
  const parent=items.map((_,i)=>i), bins=new Map();
  const root=i=>{ while (i!==parent[i]) { parent[i]=parent[parent[i]]; i=parent[i]; } return i; };
  const endpoints=[];
  items.forEach(({runs},i) => {
    for (const run of runs) for (const [a,b] of [[run[0],run[1]],[run.at(-1),run.at(-2)]]) {
      const n=Math.hypot(a[0]-b[0],a[1]-b[1]);
      if (n<1e-7) continue;
      const entry={i,a,dx:(a[0]-b[0])/n,dy:(a[1]-b[1])/n};
      const key=Math.floor(a[0]/reach)+":"+Math.floor(a[1]/reach);
      const list=bins.get(key);
      if (list) list.push(entry); else bins.set(key,[entry]);
      endpoints.push(entry);
    }
  });
  let comparisons=0;
  for (const e of endpoints) {
    const x=Math.floor(e.a[0]/reach), y=Math.floor(e.a[1]/reach);
    let best=null, score=Infinity, alternate=Infinity;
    for (let u=x-1;u<=x+1;u++) for (let v=y-1;v<=y+1;v++)
      for (const f of bins.get(u+":"+v) ?? []) {
        if (++comparisons>500_000) return items.map(item=>[item]);
        if (e.i===f.i) continue;
        const dx=f.a[0]-e.a[0], dy=f.a[1]-e.a[1], d=Math.hypot(dx,dy);
        if (d<.01 || d>reach) continue;
        const a=(e.dx*dx+e.dy*dy)/d, b=-(f.dx*dx+f.dy*dy)/d;
        if (a<.48 || b<.48 || e.dx*f.dx+e.dy*f.dy>-.15) continue;
        const quality=d*(2-(a+b)/2);
        if (quality<score) {
          if (best?.i!==f.i) alternate=score;
          best=f; score=quality;
        } else if (best?.i!==f.i) alternate=Math.min(alternate,quality);
      }
    if (best && alternate>score*1.22) e.best=best;
  }
  for (const e of endpoints) if (e.best?.best===e) parent[root(e.i)]=root(e.best.i);
  const groups=new Map();
  for (let i=0;i<items.length;i++) {
    const key=root(i), list=groups.get(key);
    if (list) list.push(items[i]); else groups.set(key,[items[i]]);
  }
  return [...groups.values()];
}

// Trace one boundary of a long thin filled stroke. Intersect its inward
// normal with the opposite boundary instead of taking vertical slices
// through an entire peak. Never bridge failed cross-sections.
function longOutline(p, box, area, thickness, axis, onLimit) {
  let start=0, end=0;
  for (let i=0;i<p.length;i++) {
    if (p[i][axis]<p[start][axis]) start=i;
    if (p[i][axis]>p[end][axis]) end=i;
  }
  if (start===end) return [];
  const range=Math.min(2,thickness*2.5), size=Math.max(.25,range/2), side=Math.sign(area);
  const bins=new Map(), edges=[];
  let cells=0;
  for (let i=0;i<p.length;i++) {
    const a=p[i], b=p[(i+1)%p.length], dx=b[0]-a[0], dy=b[1]-a[1], len=Math.hypot(dx,dy);
    if (len<1e-7) continue;
    const edge={a,dx,dy,len,i};
    edges[i]=edge;
    const bounds=[Math.floor(Math.min(a[0],b[0])/size),Math.floor(Math.min(a[1],b[1])/size),
      Math.floor(Math.max(a[0],b[0])/size),Math.floor(Math.max(a[1],b[1])/size)];
    cells+=(bounds[2]-bounds[0]+1)*(bounds[3]-bounds[1]+1);
    if (cells>80_000) { onLimit(); return []; }
    for (let x=bounds[0];x<=bounds[2];x++) for (let y=bounds[1];y<=bounds[3];y++) {
      const key=x+":"+y, list=bins.get(key);
      if (list) list.push(edge);
      else bins.set(key,[edge]);
    }
  }
  const onFirst = i => start<end ? i>=start && i<end : i>=start || i<end;
  let work=0;
  function trace(first) {
    const runs=[];
    let run=[], length=0;
    const flush=() => { if (run.length>=2) runs.push(run); run=[]; };
    const a=first ? start : end, b=first ? end : start;
    const seen=new Set();
    for (let i=a;i!==b;i=(i+1)%p.length) {
      const e=edges[i];
      if (!e) continue;
      const count=Math.ceil(e.len/.22);
      if ((work+=count)>2_500_000) return null;
      for (let j=0;j<count;j++) {
        const s=(j+.5)/count, x=e.a[0]+e.dx*s, y=e.a[1]+e.dy*s;
        const nx=-e.dy/e.len*side, ny=e.dx/e.len*side;
        const xx=x+nx*range, yy=y+ny*range;
        let hit=null, reach=range;
        seen.clear();
        for (let u=Math.floor(Math.min(x,xx)/size);u<=Math.floor(Math.max(x,xx)/size);u++)
          for (let v=Math.floor(Math.min(y,yy)/size);v<=Math.floor(Math.max(y,yy)/size);v++) {
            for (const other of bins.get(u+":"+v) ?? []) {
              if (other===e || seen.has(other)) continue;
              if (++work>2_500_000) return null;
              seen.add(other);
              const det=nx*other.dy-ny*other.dx;
              if (Math.abs(det)<1e-9) continue;
              const dx=other.a[0]-x, dy=other.a[1]-y;
              const t=(dx*other.dy-dy*other.dx)/det, f=(dx*ny-dy*nx)/det;
              if (t>1e-6 && t<reach && f>=0 && f<1) { hit=other; reach=t; }
            }
          }
        if (!hit || onFirst(hit.i)===first || reach<thickness*.22 ||
            (e.dx*hit.dx+e.dy*hit.dy)>-.72*e.len*hit.len) { flush(); continue; }
        const point=[x+nx*reach/2,y+ny*reach/2], prev=run.at(-1);
        if (prev) {
          const gap=Math.hypot(prev[0]-point[0],prev[1]-point[1]);
          if (gap>Math.max(.55,thickness*2.5)) flush(); else length+=gap;
        }
        run.push(point);
      }
    }
    flush();
    return {runs,length};
  }
  const first=trace(true), second=first && trace(false);
  if (!second) { onLimit(); return []; }
  const best=first.length>=second.length ? first : second;
  const extent=axis ? box.bottom-box.top : box.right-box.left;
  if (best.length < extent*.55) return [];
  const far=pointBounds(best.runs);
  if ((axis ? far.bottom-far.top : far.right-far.left) < extent*.75) return [];
  return best===first ? best.runs : best.runs.reverse().map(run=>run.reverse());
}

export function outlineMidpoints(polygons,onLimit=()=>{}) {
  const runs = [];
  for (const p of polygons) {
    if (p.length>20_000) { onLimit(); continue; }
    if (p.length<4) continue;
    const box = pointBounds([p]);
    const width=box.right-box.left, height=box.bottom-box.top;
    const axis=width>=height ? 0 : 1, other=1-axis;
    const extent=Math.max(width,height);
    if (extent < .6) continue;
    let area=0,length=0;
    for (let i=0;i<p.length;i++) {
      const a=p[i], b=p[(i+1)%p.length];
      area+=(a[0]-box.left)*(b[1]-box.top)-(a[1]-box.top)*(b[0]-box.left);
      length+=Math.hypot(a[0]-b[0],a[1]-b[1]);
    }
    const thickness=Math.abs(area)/length; // 2*area/perimeter
    if (!(thickness >= .035 && thickness <= 1.65 && extent/thickness >= 2.4)) continue;
    if (extent>120 || p.length>5000) {
      runs.push(...longOutline(p,box,area,thickness,axis,onLimit));
      continue;
    }
    const start=axis ? box.top : box.left, count=Math.max(3,Math.min(220,Math.ceil(extent/.38)));
    let run=[], thin=0;
    const segments=[];
    for (let i=0;i<count;i++) {
      const t=start+(i+.5)*extent/count, crossings=[];
      for (let k=0;k<p.length;k++) {
        const a=p[k], b=p[(k+1)%p.length];
        if ((a[axis]>t)===(b[axis]>t)) continue;
        crossings.push(a[other]+(b[other]-a[other])*(t-a[axis])/(b[axis]-a[axis]));
      }
      if (crossings.length !== 2 || Math.abs(crossings[1]-crossings[0])>2.8) {
        if (run.length>=2) segments.push(run);
        run=[];
      } else {
        const middle=(crossings[0]+crossings[1])/2;
        run.push(axis ? [middle,t] : [t,middle]);
        thin++;
      }
    }
    if (run.length>=2) segments.push(run);
    if (thin/count >= .7) runs.push(...segments);
  }
  return runs;
}

export function enclosedFrames(paths, rect) {
  const horizontal=[], vertical=[];
  const near=(a,b) => Math.abs(a-b)<.7;
  for (const p of paths) {
    if (p.runs.length!==1 || p.dash.length) continue;
    const [run]=p.runs;
    const addEdge=([x,y],[u,v])=>{
      if (Math.abs(y-v)<.1 && Math.abs(x-u)>32) horizontal.push({y,left:Math.min(x,u),right:Math.max(x,u)});
      if (Math.abs(x-u)<.1 && Math.abs(y-v)>23) vertical.push({x,top:Math.min(y,v),bottom:Math.max(y,v)});
    };
    if (p.commands.length===2 && run.length===2) addEdge(...run);
    // A PDF exporter can use a single closed rectangle path for the frame.
    else if (run.length===5 && p.commands.length===5 && near(run[0][0],run[4][0]) && near(run[0][1],run[4][1])) {
      const sides=run.slice(0,4).map(([x,y],i)=>{
        const [u,v]=run[i+1];
        return Math.abs(x-u)<.1 && Math.abs(y-v)>23 ? "v" : Math.abs(y-v)<.1 && Math.abs(x-u)>32 ? "h" : "";
      }).join("");
      if (sides==="hvhv" || sides==="vhvh") for (let i=0;i<4;i++) addEdge(run[i],run[i+1]);
    }
  }
  if (horizontal.length>90 || vertical.length>90) return [];
  const frames=[];
  for (const a of horizontal) for (const b of horizontal) {
    if (b.y-a.y<23 || !near(a.left,b.left) || !near(a.right,b.right)) continue;
    const box={left:a.left,top:a.y,right:a.right,bottom:b.y};
    if (!containsBounds(rect,box,-2)) continue;
    const relativeWidth=(box.right-box.left)/(rect.right-rect.left);
    const relativeHeight=(box.bottom-box.top)/(rect.bottom-rect.top);
    if (relativeWidth*relativeHeight>.58) continue; // A little drag margin does not make the main frame an inset.
    if ([box.left,box.right].every(x => vertical.some(v => near(x,v.x) && near(v.top,box.top) && near(v.bottom,box.bottom)))) {
      if (!frames.some(frame=>["left","right","top","bottom"].every(key=>near(box[key],frame[key])))) frames.push(box);
    }
  }
  return frames;
}
