// Only refine a user's click near the plot edge. Never infer the tick value.
const tickIndexes = new WeakMap();

function indexTicks(paths) {
  if (tickIndexes.has(paths)) return tickIndexes.get(paths);
  const byAxis = {x:[],y:[]};
  for (const path of paths) for (const run of path.runs) {
    if (run.length < 2 || run.length > 12) continue;
    const a = run[0], b = run.at(-1);
    for (const [axis,along] of [["x",0],["y",1]]) {
      const across = 1-along;
      const length = Math.abs(b[across]-a[across]);
      if (length < 1.2 || length > 16 || Math.abs(b[along]-a[along]) > .15) continue;
      const coordinate = (a[along]+b[along])/2;
      if (run.some(p => Math.abs(p[along]-coordinate) > .15)) continue;
      byAxis[axis].push({coordinate,min:Math.min(a[across],b[across]),max:Math.max(a[across],b[across])});
    }
  }
  for (const list of Object.values(byAxis)) list.sort((a,b) => a.coordinate-b.coordinate);
  tickIndexes.set(paths,byAxis);
  return byAxis;
}

export function snapVectorTick(paths, point, axis, box, radius = 2.4) {
  if (!box || !["x","y","yl","yr"].includes(axis)) return null;
  const along = axis === "x" ? 0 : 1, across = 1-along;
  const edges = axis === "x" ? [box.top,box.bottom] : axis === "yl" ? [box.left]
    : axis === "yr" ? [box.right] : [box.left,box.right];
  const edgeDistance = p => Math.min(...edges.map(edge => Math.abs(p-edge)));
  if (edgeDistance(point[across]) > 10) return null;
  const hits = [];
  const list = indexTicks(paths)[axis === "x" ? "x" : "y"];
  let low = 0, high = list.length;
  while (low < high) {
    const mid = (low+high) >> 1;
    if (list[mid].coordinate < point[along]-radius) low = mid+1;
    else high = mid;
  }
  for (let i=low; i<list.length; i++) {
    const {coordinate,min,max} = list[i];
    const gap = Math.max(min-point[across],point[across]-max,0);
    const shift = coordinate-point[along];
    if (shift > radius) break;
    if (gap > radius || Math.min(edgeDistance(min),edgeDistance(max)) > 4) continue;
    hits.push({coordinate,shift,score:Math.hypot(shift,gap)+.08*Math.min(edgeDistance(min),edgeDistance(max))});
  }
  hits.sort((a,b) => a.score-b.score);
  if (!hits.length) return null;
  const best = hits[0];
  // Do not choose arbitrarily between two different nearby ticks.
  if (hits.some(h => Math.abs(h.coordinate-best.coordinate) > .3 && h.score-best.score < .3)) return null;
  const snapped = [...point];
  snapped[along] = best.coordinate;
  return {point:snapped,shift:best.shift};
}
