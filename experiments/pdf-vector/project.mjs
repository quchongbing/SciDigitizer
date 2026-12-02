// Project files are recipes, not trusted measurements. Geometry is re-read
// from the matching PDF; no derived X/Y values or PDF bytes are serialized.
export const MAX_PANELS=128, MAX_BYTES=8*1024*1024;
const format="scidigitizer-pdf-project";
const list=(v,max)=>Array.isArray(v) && v.length<=max;
const finite=Number.isFinite, integer=Number.isSafeInteger;
const label=(s,n)=>typeof s==="string" && s.length<=n;
const pair=v=>list(v,2) && v.length===2 && v.every(finite);
const coord=n=>finite(n) && n>=0 && n<=100000;
const box=r=>r && [r.left,r.right,r.top,r.bottom].every(coord) && r.right>r.left && r.bottom>r.top;
function entries(v,check) {
  return list(v,15000) && v.every(e=>list(e,2) && e.length===2 && integer(e[0]) && check(e[1])) &&
    new Set(v.map(([key])=>key)).size===v.length;
}
function validWork(w) {
  if (!w || !box(w.rect) || !["markers","paths"].includes(w.targetKind) ||
      !list(w.selected,15000) || !w.selected.every(integer) || new Set(w.selected).size!==w.selected.length ||
      !entries(w.curveNames,s=>label(s,120)) || !entries(w.curveAxes,s=>s==="y" || s==="yr") ||
      !list(w.excludedAreas,12) || !w.excludedAreas.every(box) || !["1","1.5","2","3"].includes(w.zoom) ||
      !pair(w.scroll) || ![null,"physical","page"].includes(w.csvPreference) ||
      ![w.dualY,w.autoLegend,w.showAll,w.calibrationOpen,w.snap].every(v=>typeof v==="boolean")) return false;
  const keys=["x","y","yr"];
  if (!keys.every(k=>{
    const a=w.axes?.[k];
    return a && ["linear","log"].includes(a.scale) && list(a.points,2) && a.points.length===2 &&
      a.points.every(p=>p && (p.value===null || finite(p.value)) && (p.pixel===null ? p.position==null :
        coord(p.pixel) && pair(p.position) && p.position.every(coord) && p.pixel===p.position[k==="x"?0:1]));
  })) return false;
  const tick=w.selectedTick;
  return tick===null || (keys.includes(tick?.axis) && [0,1].includes(tick.index));
}
export function projectRecord(source,panels,active) {
  return {format,version:1,source,panels,active};
}
export function readProject(value,source) {
  if (!value || value.format!==format || value.version!==1) throw Error("format");
  if (!source || !/^[a-f0-9]{64}$/.test(source.sha256) || value.source?.sha256!==source.sha256 ||
      value.source.pages!==source.pages) throw Error("source");
  const items=value.panels;
  if (!list(items,MAX_PANELS) || !items.length || !items.every(p=>p && integer(p.id) && p.id>0 && p.id<1e9 &&
      integer(p.page) && p.page>0 && p.page<=source.pages && label(p.name,100) && validWork(p.work)) ||
      new Set(items.map(p=>p.id)).size!==items.length || !items.some(p=>p.id===value.active)) throw Error("panels");
  return items;
}
