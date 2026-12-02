import {
  constrainPathToInclusionMask,
  inclusionPathViolation,
  includeMandatoryParametricPoints,
  includeMandatoryPoints,
  inclusionMaskAllows,
  resamplePixelPath,
  resamplePixelPathArcLength,
  resamplePixelPathAdaptive,
  resamplePixelPathGeometry,
  resamplePixelPathRoughness,
} from "./core.js?v=0.21.0";

function outputError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function isDuplicateGuidePoint(anchors, point) {
  return anchors.some((anchor) => Math.hypot(anchor.x - point.x, anchor.y - point.y) < 0.5);
}

function transpose(point) {
  return { ...point, x: point.y, y: point.x };
}

/** Reduce a discrete series using only measured points, retaining every guide. */
export function selectExistingDataPoints(path, count) {
  if (!path?.length) return [];
  const requested = Number.isFinite(Number(count)) ? Math.max(1, Math.round(Number(count))) : path.length;
  const mandatory = new Set(path.flatMap((point, index) => point.anchor || point.userGuided ? [index] : []));
  const targetCount = Math.min(path.length, Math.max(requested, mandatory.size));
  const selected = new Set(Array.from({ length: targetCount }, (_, index) => (
    targetCount === 1 ? 0 : Math.round(index * (path.length - 1) / (targetCount - 1))
  )));
  for (const index of mandatory) {
    if (selected.has(index)) continue;
    const replaceable = [...selected].filter(candidate => !mandatory.has(candidate));
    const nearest = replaceable.reduce((best, candidate) => (
      best === null || Math.abs(candidate - index) < Math.abs(best - index) ? candidate : best
    ), null);
    if (nearest !== null) selected.delete(nearest);
    selected.add(index);
  }
  return [...selected].sort((a, b) => a - b).map(index => ({ ...path[index] }));
}

export function sampleTracePath(path, count, parameters = {}, orientation = "horizontal") {
  if (orientation === "parametric") {
    return resamplePixelPathArcLength(path, count, { closed: path.some((point) => point.closedPath) });
  }
  const source = orientation === "vertical" ? path.map(transpose) : path;
  let sampled;
  if (parameters.samplingMode === "peak") sampled = resamplePixelPathAdaptive(source, count, parameters);
  else if (parameters.samplingMode === "noise") sampled = resamplePixelPathRoughness(source, count, parameters);
  else if (parameters.samplingMode === "geometry") sampled = resamplePixelPathGeometry(source, count);
  else sampled = resamplePixelPath(source, count);
  return orientation === "vertical" ? sampled.map(transpose) : sampled;
}

export function retainTraceGuides(sampled, mandatory, count, orientation = "horizontal") {
  if (orientation === "parametric") return includeMandatoryParametricPoints(sampled, mandatory, count);
  if (orientation === "vertical") {
    return includeMandatoryPoints(sampled.map(transpose), mandatory.map(transpose), count).map(transpose);
  }
  return includeMandatoryPoints(sampled, mandatory, count);
}

/** Shared by tracing, density edits, restore and export. No DOM or state writes.
 * Only small raster-edge corrections (at most 1.5 px by default) are allowed;
 * large errors fail closed.
 * A failure never partially installs a new raw path in the application state.
 */
export function prepareTraceOutput(path, {
  count = null,
  parameters = {},
  orientation = "horizontal",
  guides = [],
  markerData = false,
  requireCurveSegment = false,
  geometryPath = null,
  ...corridor
} = {}) {
  if (!path?.length) throw outputError("EMPTY_PATH", "未找到可用路径；请补充引导点或调整 Pen 后重新追踪");
  if ([...path, ...(geometryPath ?? [])].some((point) => !Number.isFinite(point?.x) || !Number.isFinite(point?.y))) {
    throw outputError("INVALID_PATH", "路径包含无效坐标；未替换上一次结果");
  }
  const geometry = geometryPath?.length ? geometryPath : path;
  if (requireCurveSegment && !markerData && !geometry.some(point => Math.hypot(
    point.x - geometry[0].x, point.y - geometry[0].y,
  ) > 1e-7)) {
    // An authoritative guide may be outside Pen, but the guide by itself is
    // not an extracted curve. Accepting it also overwrites the user's output
    // density with one point, so later successful retries appear empty.
    if (corridor.inclusionMask?.mode === "strict"
      && !inclusionMaskAllows(corridor.inclusionMask, corridor.width, geometry[0].x, geometry[0].y)) {
      throw outputError("PEN_SEED_OUTSIDE", "目标点不在 Pen 涂画区域内；请补涂目标点，或切换为局部辅助后重试");
    }
    throw outputError("NO_CURVE_SEGMENT", "只找到目标点，未提取到曲线区段；请在清晰曲线处重选目标或调整 Pen");
  }
  if (requireCurveSegment && !markerData && corridor.inclusionMask?.mode === "local"
    && !geometry.some(point => corridor.inclusionMask.data[Math.round(point.y) * corridor.width + Math.round(point.x)])) {
    // A valid but truncated unpainted prefix is not a successful Pen repair.
    // Keep the previous result rather than quietly ignoring the entire stroke.
    throw outputError("PEN_NOT_REACHED", "未能接入 Pen 涂画区段；请将笔迹起点与可见曲线稍有重叠，必要时在遮挡两侧添加引导点");
  }
  // Marker guides identify a measured centre by ID; the click need not equal
  // that centre. Continuous-line guides instead require exact coordinates.
  for (const guide of guides) {
    if (!path.some((point) => (
      (!guide.anchorId || point.anchorId === guide.anchorId)
      && ((markerData && guide.anchorId && (point.anchor || point.userGuided))
        || Math.hypot(point.x - guide.x, point.y - guide.y) < 1e-7)
    ))) throw outputError("MISSING_GUIDE", "路径未经过全部引导点；请调整走廊或切换二维追踪");
  }
  const constrain = (points) => {
    const result = constrainPathToInclusionMask(points, { ...corridor, orientation });
    if (result.some((point) => point.corridorOutside && !point.anchor && !point.userGuided)) {
      throw outputError("PEN_OUTSIDE", "路径超出 Pen 约束范围；请补涂走廊或调整引导点后重试");
    }
    return result;
  };
  // Reindex before sampling, so guide positions and interpolated positions use
  // the same parameter domain even after editing or loading a saved project.
  const rawPath = constrain((geometryPath?.length ? geometryPath : path)
    .map((point, index) => ({ ...point, parametricOrder: index })));
  if (!markerData && inclusionPathViolation(rawPath, corridor)) {
    throw outputError("PEN_OUTSIDE", "路径超出 Pen 约束范围；请补涂走廊或调整引导点后重试");
  }
  const displayed = geometryPath?.length ? constrain(path) : rawPath;
  for (const guide of displayed.filter(point => point.anchor || point.userGuided)) {
    if (!rawPath.some(point => point.x === guide.x && point.y === guide.y
      && (!guide.anchorId || point.anchorId === guide.anchorId))) {
      throw outputError("MISSING_GUIDE", "路径未经过全部引导点；请调整走廊或切换二维追踪");
    }
  }
  const mandatory = rawPath.filter((point) => point.anchor || point.userGuided);
  let sampled = displayed;
  // Manual series are an ordered list of clicks, not samples of a fitted
  // path. A global export density or a restored count must never add points.
  if (count !== null && !markerData && parameters.extractionMode !== "manual") {
    sampled = retainTraceGuides(
      sampleTracePath(rawPath, count, parameters, orientation), mandatory, count, orientation,
    );
    // Mandatory insertion is a sampling constraint, not a promotion of a
    // manually edited regular point to a permanent guide anchor.
    sampled = sampled.map((point) => {
      const original = mandatory.find((guide) => (
        point.anchor && point.x === guide.x && point.y === guide.y
        && (!guide.anchorId || point.anchorId === guide.anchorId)
      ));
      return original ? { ...point, ...original } : point;
    });
    sampled = constrain(sampled);
  }
  for (const guide of mandatory) {
    if (!sampled.some((point) => (
      point.x === guide.x && point.y === guide.y
      && (!guide.anchorId || point.anchorId === guide.anchorId)
    ))) throw outputError("MISSING_GUIDE", "路径未经过全部引导点；请调整走廊或切换二维追踪");
  }
  const marked = sampled.map((point, index) => ({
    ...point, traceOrientation: orientation, parametricOrder: index,
  }));
  return { rawPath, path: marked, orientation };
}

/** Migrate old projects/drafts without losing their data on validation errors. */
export function prepareRestoredTrace(curve, options = {}) {
  if (curve.traceStale || !curve.path?.length) return { ...curve };
  const restoreOptions = {
    ...options,
    guides: options.guides ?? (curve.anchors?.length ? curve.anchors : (curve.seed ? [curve.seed] : [])),
  };
  try {
    const rawPath = curve.rawPath?.length
      ? prepareTraceOutput(curve.rawPath, { ...restoreOptions, count: null }).path : (curve.rawPath ?? []);
    const path = prepareTraceOutput(curve.path, { ...restoreOptions, geometryPath: rawPath }).path;
    return { ...curve, path, rawPath, traceStale: false, traceError: null };
  } catch (error) {
    return { ...curve, traceStale: true, traceError: error.message };
  }
}
