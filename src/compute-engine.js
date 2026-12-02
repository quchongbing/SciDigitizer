import {
  discoverColoredSeries,
  compositedColorDistance,
  completePaintedTraceTails,
  extractMarkerCenters,
  fitInferredPathGaps,
  inferLineStyle,
  inferMarkerSeries,
  preferOrdinaryTraceFallback,
  refinePathCenterline,
  traceCurveThroughAnchors,
} from "./core.js?v=0.21.0";

import { traceParametricCurve, traceSteepTurn } from "./parametric-trace.js?v=0.21.0";
import { prepareTraceOutput } from "./trace-output.js?v=0.21.0";

function requireImage(image) {
  if (
    !image?.rgba
    || image.rgba.length !== image.width * image.height * 4
  ) throw new Error("compute image is unavailable or incomplete");
  return image;
}

function imageOptions(image, payload) {
  return {
    ...payload,
    exclusions: [...(payload.exclusions ?? []), ...plotFrameExclusions(image, payload)],
    rgba: image.rgba,
    width: image.width,
    height: image.height,
  };
}

// Only suppress confirmed, thin frame ink, not a generic inset of the plot.
// A curve ending near an axis must remain available. Explicit guides and Pen
// painting on an edge override this automatic protection for that edge.
function plotFrameExclusions(image, { rect, target, threshold = 42, seed, anchors = [], inclusionMask }) {
  if (!rect || !target || Math.max(target.r, target.g, target.b) - Math.min(target.r, target.g, target.b) > 18
    || rect.width < 40 || rect.height < 40) return [];
  const { width, height, rgba } = image;
  const left = Math.max(0, Math.ceil(rect.left)), right = Math.min(width - 1, Math.floor(rect.right));
  const top = Math.max(0, Math.ceil(rect.top)), bottom = Math.min(height - 1, Math.floor(rect.bottom));
  const edges = [
    { horizontal: true, coordinate: top, direction: 1 },
    { horizontal: true, coordinate: bottom, direction: -1 },
    { horizontal: false, coordinate: left, direction: 1 },
    { horizontal: false, coordinate: right, direction: -1 },
  ];
  for (const edge of edges) {
    const from = edge.horizontal ? left : top, to = edge.horizontal ? right : bottom;
    const matches = coordinate => {
      let ink = 0, samples = 0;
      for (let along = from; along <= to; along += Math.max(1, Math.floor((to - from) / 100))) {
        const x = edge.horizontal ? along : coordinate, y = edge.horizontal ? coordinate : along;
        const offset = (y * width + x) * 4;
        samples++;
        if (rgba[offset + 3] >= 32 && compositedColorDistance(rgba[offset], rgba[offset + 1], rgba[offset + 2], target) <= threshold) ink++;
      }
      return ink / samples >= 0.88;
    };
    // Plot detection includes the outer antialias fringe. It may not pass the
    // user's tight colour threshold although the next row is solid frame ink.
    let fringe = 0;
    while (fringe < 2 && !matches(edge.coordinate + edge.direction * fringe)) fringe++;
    edge.depth = 0;
    while (edge.depth < 6 && matches(edge.coordinate + edge.direction * (fringe + edge.depth))) edge.depth++;
    if (edge.depth) edge.depth += fringe;
  }
  // Two perpendicular strokes may themselves be a real L-shaped target.
  // All four long edges must agree before treating any ink as a plot frame.
  if (!edges.every(edge => edge.depth)) return [];
  const guides = seed ? [...anchors, seed] : anchors;
  return edges.flatMap(edge => {
    if (!edge.depth || guides.some(point => Math.abs((edge.horizontal ? point.y : point.x) - edge.coordinate) <= edge.depth + 1)) return [];
    // Include the adjacent antialias row. Its lighter pixels can still be
    // picked by stroke refinement even when they fail the strict colour gate.
    const inner = edge.coordinate + edge.direction * edge.depth;
    const area = edge.horizontal
      ? { left, right, top: Math.min(inner, edge.coordinate), bottom: Math.max(inner, edge.coordinate) }
      : { top, bottom, left: Math.min(inner, edge.coordinate), right: Math.max(inner, edge.coordinate) };
    if (inclusionMask?.data) {
      for (let y = area.top; y <= area.bottom; y++) for (let x = area.left; x <= area.right; x++) {
        if (inclusionMask.data[y * width + x]) return [];
      }
    }
    return [area];
  });
}

function horizontalSpan(path, rect) {
  if (!path?.length) return 0;
  const xs = path.map((point) => point.x);
  return (Math.max(...xs) - Math.min(...xs)) / Math.max(1, rect.width);
}

function traceLineInFrame(image, payload) {
  const {
    autoPatternedStyle = false,
    autoStyleConfidence = 1,
    refinementMode = "full",
    ...tracePayload
  } = payload;
  const options = imageOptions(image, tracePayload);
  let targetStyle = options.targetStyle;
  let path = traceCurveThroughAnchors(options);
  let autoFallback = false;
  if (
    autoPatternedStyle
    && (horizontalSpan(path, options.rect) < 0.72 || autoStyleConfidence <= 0.65)
  ) {
    const ordinaryPath = traceCurveThroughAnchors({ ...options, targetStyle: "line" });
    if (preferOrdinaryTraceFallback(path, ordinaryPath, options.rect, {
      autoConfidence: autoStyleConfidence,
    })) {
      path = ordinaryPath;
      targetStyle = "line";
      autoFallback = true;
    }
  }
  if (refinementMode !== "off") {
    path = refinePathCenterline({ ...options, path, iterations: 2 });
  }
  if (refinementMode === "full") path = fitInferredPathGaps(path, {
    rect: options.rect, inclusionMask: options.inclusionMask, width: image.width, height: image.height,
  });
  // A painted solid-line tube may continue far beyond the last visible target
  // pixel. Continue through that tube or its short permitted local entrance,
  // labelling missing ink as estimated. No endpoint inference without a Pen.
  path = completePaintedTraceTails({ ...options, path, height: image.height, targetStyle });
  // Scan columns remain integral, but user guide coordinates do not. Restore
  // only an actually retained anchor, never manufacture a missing branch.
  path = path.map((point) => {
    if (!point.anchor) return point;
    const guide = (options.anchors ?? []).find((anchor) => (
      anchor.anchorId ? anchor.anchorId === point.anchorId
        : Math.round(anchor.x) === point.x && Math.abs(anchor.y - point.y) < 1e-7
    ));
    return guide ? { ...point, x: guide.x, y: guide.y } : point;
  });
  return { path, targetStyle, autoFallback };
}

function transposePoint(point) {
  if (!point) return point;
  return { ...point, x: point.y, y: point.x };
}

function transposeRect(rect) {
  if (!rect) return rect;
  return {
    ...rect,
    left: rect.top,
    top: rect.left,
    right: rect.bottom,
    bottom: rect.right,
    width: rect.height ?? rect.bottom - rect.top + 1,
    height: rect.width ?? rect.right - rect.left + 1,
  };
}

function transposeImage(image) {
  const rgba = new Uint8ClampedArray(image.rgba.length);
  const transposedWidth = image.height;
  const transposedHeight = image.width;
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const sourceIndex = (y * image.width + x) * 4;
      const destinationIndex = (x * transposedWidth + y) * 4;
      rgba[destinationIndex] = image.rgba[sourceIndex];
      rgba[destinationIndex + 1] = image.rgba[sourceIndex + 1];
      rgba[destinationIndex + 2] = image.rgba[sourceIndex + 2];
      rgba[destinationIndex + 3] = image.rgba[sourceIndex + 3];
    }
  }
  return { rgba, width: transposedWidth, height: transposedHeight };
}

function transposeInclusionMask(mask, width, height) {
  if (!mask?.data) return null;
  const data = new Uint8Array(width * height);
  const allowed = mask.allowed ? new Uint8Array(width * height) : null;
  const erased = mask.erased ? new Uint8Array(width * height) : null;
  const columns = new Uint8Array(height);
  for (let y = 0; y < height; y += 1) {
    let rowPainted = false;
    for (let x = 0; x < width; x += 1) {
      const painted = Boolean(mask.data[y * width + x]);
      data[x * height + y] = painted ? 1 : 0;
      if (allowed) allowed[x * height + y] = mask.allowed[y * width + x];
      if (erased) erased[x * height + y] = mask.erased[y * width + x];
      rowPainted ||= painted;
    }
    columns[y] = rowPainted ? 1 : 0;
  }
  return { data, columns, allowed, erased, mode: mask.mode,
    gates: (mask.gates ?? []).map(gate => ({ ...gate, x: gate.y, y: gate.x, nx: gate.ny, ny: gate.nx })) };
}

function transposeTracePayload(payload, width, height) {
  return {
    ...payload,
    rect: transposeRect(payload.rect),
    anchors: (payload.anchors ?? []).map(transposePoint),
    exclusions: (payload.exclusions ?? []).map(transposeRect),
    avoidPaths: (payload.avoidPaths ?? []).map((path) => path.map(transposePoint)),
    inclusionMask: transposeInclusionMask(payload.inclusionMask, width, height),
  };
}

function directionSpan(path, rect, orientation) {
  if (!path?.length || !rect) return 0;
  const values = path.map((point) => orientation === "vertical" ? point.y : point.x);
  const dimension = orientation === "vertical" ? rect.height : rect.width;
  return (Math.max(...values) - Math.min(...values) + 1) / Math.max(1, dimension);
}

function traceEvidence(result, rect, orientation) {
  const path = result.path ?? [];
  if (!path.length) return 0;
  const observedFraction = path.filter((point) => point.observed).length / path.length;
  const meanConfidence = path.reduce((sum, point) => sum + Number(point.confidence ?? 0), 0) / path.length;
  return directionSpan(path, rect, orientation) * 0.64
    + observedFraction * 0.23
    + meanConfidence * 0.13;
}

function penTraceEvidence(path, mask, width, rect) {
  if (!path?.length) return { score: 0, support: 0, span: 0 };
  const height = mask.data.length / width;
  let total = 0, observed = 0, confidence = 0, support = 0;
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (let index = 0; index < path.length; index++) {
    const point = path[index];
    left = Math.min(left, point.x); right = Math.max(right, point.x);
    top = Math.min(top, point.y); bottom = Math.max(bottom, point.y);
    // Compare image distances, not numbers of X columns versus Y rows. Cap
    // endpoint weights so a long inferred jump cannot count as observed ink.
    const step = neighbor => neighbor ? Math.min(8, Math.hypot(point.x - neighbor.x, point.y - neighbor.y)) : 0;
    const weight = (step(path[index - 1]) + step(path[index + 1])) / 2;
    total += weight;
    confidence += weight * Number(point.confidence ?? 0);
    if (!point.observed || point.anchor || point.userGuided) continue;
    observed += weight;
    const x = Math.round(point.x), y = Math.round(point.y);
    if (x >= 0 && x < width && y >= 0 && y < height && mask.data[y * width + x]) support += weight;
  }
  const span = Math.hypot(right - left, bottom - top);
  const coverage = span / Math.max(1, Math.hypot(rect.width, rect.height));
  return { support, span, score: coverage * 0.64 + (observed * 0.23 + confidence * 0.13) / Math.max(1, total) };
}

function pathArcLength(path, closed = false) {
  if (!path?.length || path.length < 2) return 0;
  let length = 0;
  for (let index = 1; index < path.length; index += 1) {
    length += Math.hypot(path[index].x - path[index - 1].x, path[index].y - path[index - 1].y);
  }
  if (closed) length += Math.hypot(path[0].x - path.at(-1).x, path[0].y - path.at(-1).y);
  return length;
}

function maximumPathStep(path) {
  let maximum = 0;
  for (let index = 1; index < (path?.length ?? 0); index += 1) {
    maximum = Math.max(maximum, Math.hypot(
      path[index].x - path[index - 1].x,
      path[index].y - path[index - 1].y,
    ));
  }
  return maximum;
}

function retainsEveryGuide(path, anchors) {
  return (anchors ?? []).every((anchor) => path.some((point) => (
    anchor.anchorId
      ? point.anchorId === anchor.anchorId
      : Math.hypot(point.x - anchor.x, point.y - anchor.y) <= 1e-6
  )));
}

function guideMinimumTreeLength(anchors) {
  if ((anchors?.length ?? 0) < 2) return 0;
  const included = new Uint8Array(anchors.length);
  const distances = new Float64Array(anchors.length);
  distances.fill(Number.POSITIVE_INFINITY);
  distances[0] = 0;
  let length = 0;
  for (let count = 0; count < anchors.length; count += 1) {
    let current = -1;
    for (let index = 0; index < anchors.length; index += 1) {
      if (!included[index] && (current < 0 || distances[index] < distances[current])) current = index;
    }
    included[current] = 1;
    length += distances[current];
    for (let index = 0; index < anchors.length; index += 1) {
      if (included[index]) continue;
      distances[index] = Math.min(distances[index], Math.hypot(
        anchors[index].x - anchors[current].x,
        anchors[index].y - anchors[current].y,
      ));
    }
  }
  return length;
}

function guidesSuggestMixedDirectionPath(anchors, rect) {
  if ((anchors?.length ?? 0) < 3 || !rect) return false;
  const xValues = anchors.map((anchor) => anchor.x);
  const horizontalSpan = Math.max(...xValues) - Math.min(...xValues);
  if (horizontalSpan < Math.max(20, rect.width * 0.15)) return false;
  const nearVerticalPair = anchors.some((left, leftIndex) => anchors.some((right, rightIndex) => (
    rightIndex > leftIndex
    && Math.abs(right.x - left.x) <= Math.max(6, rect.width * 0.03)
    && Math.abs(right.y - left.y) >= Math.max(20, rect.height * 0.12)
  )));
  return nearVerticalPair;
}

function scanLineConnectsGuides(result, anchors, maxJump) {
  if (!result.path?.length || !retainsEveryGuide(result.path, anchors)) return false;
  // Guide geometry is only a hint. A steep y(x) peak can have close X guides
  // far apart in Y and still have a continuous, well-supported scan-line path.
  // Refinement can move both ends of a step; allow twice the scan jump budget,
  // but reject giant jumps between unrelated branches and dropped guide IDs.
  if (maximumPathStep(result.path) > Math.max(8, Number(maxJump ?? 8) * 2)) return false;
  return result.path.filter(point => point.observed && !point.anchor).length
    >= result.path.length * 0.5;
}

function ambiguityFraction(path) {
  if (!path?.length) return 0;
  return path.filter((point) => (
    (point.candidateCount ?? 0) > 1 || point.ambiguityAlternatives?.length
  )).length / path.length;
}

function markOrientation(path, orientation) {
  return path.map((point, index) => ({
    ...point,
    traceOrientation: orientation,
    parametricOrder: index,
  }));
}

function traceLineVertical(image, payload) {
  const transposedImage = transposeImage(image);
  const transposedPayload = transposeTracePayload(payload, image.width, image.height);
  const result = traceLineInFrame(transposedImage, transposedPayload);
  return {
    ...result,
    path: markOrientation(result.path.map((point) => {
      const restored = transposePoint(point);
      // Column alternatives in the transposed frame represent alternative X
      // positions. Keep them for diagnostics without exposing them to the
      // horizontal branch-click assistant as candidate Y coordinates.
      if (Array.isArray(restored.ambiguityAlternatives)) {
        restored.verticalAmbiguityAlternatives = [...restored.ambiguityAlternatives];
        delete restored.ambiguityAlternatives;
      }
      return restored;
    }), "vertical"),
    orientation: "vertical",
  };
}

function traceLineParametric(image, payload, fallbackStyle = "line") {
  const options = imageOptions(image, payload);
  const parametric = traceParametricCurve(options);
  if (!parametric.path.length) {
    return {
      path: [],
      targetStyle: fallbackStyle,
      autoFallback: false,
      orientation: "parametric",
      parametricDiagnostics: parametric,
    };
  }
  return {
    path: parametric.path,
    targetStyle: fallbackStyle === "auto" ? "line" : fallbackStyle,
    autoFallback: false,
    orientation: "parametric",
    parametricDiagnostics: parametric,
  };
}

function traceLine(image, payload) {
  const orientationMode = ["horizontal", "vertical", "parametric"].includes(payload.orientationMode)
    ? payload.orientationMode
    : "auto";
  const tracePayload = { ...payload };
  delete tracePayload.orientationMode;
  let penFailure = null;
  const validateCandidate = (result) => {
    if (!result.path?.length) return result;
    if (!tracePayload.inclusionMask?.data && result.path.length > 1) return result;
    try {
      const prepared = prepareTraceOutput(result.path, {
        inclusionMask: tracePayload.inclusionMask, width: image.width, height: image.height,
        rect: tracePayload.rect, orientation: result.orientation ?? "horizontal",
        guides: tracePayload.anchors,
        requireCurveSegment: true,
      });
      return { ...result, path: prepared.rawPath };
    } catch (error) {
      penFailure ??= error;
      return { ...result, path: [], penRejected: true };
    }
  };
  const requireCandidate = (result) => {
    if (result.penRejected) throw penFailure;
    return result;
  };
  if (orientationMode === "parametric") {
    const forced = requireCandidate(validateCandidate(traceLineParametric(image, tracePayload, tracePayload.targetStyle)));
    if (!forced.path.length) {
      throw new Error("未找到可信的二维目标路径；请增加引导点、画 Pen 走廊，或改回自动判断");
    }
    return forced;
  }
  if (orientationMode === "vertical") return requireCandidate(validateCandidate(traceLineVertical(image, tracePayload)));

  const horizontal = traceLineInFrame(image, tracePayload);
  const horizontalResult = validateCandidate({
    ...horizontal,
    path: markOrientation(horizontal.path, "horizontal"),
    orientation: "horizontal",
  });
  if (orientationMode === "horizontal") return requireCandidate(horizontalResult);

  const horizontalCoverage = directionSpan(horizontalResult.path, tracePayload.rect, "horizontal");
  const horizontalObserved = horizontalResult.path.length
    ? horizontalResult.path.filter((point) => point.observed).length / horizontalResult.path.length
    : 0;
  const horizontalAmbiguity = ambiguityFraction(horizontalResult.path);
  const mixedDirectionHint = guidesSuggestMixedDirectionPath(tracePayload.anchors, tracePayload.rect);
  const horizontalConnectsGuides = mixedDirectionHint
    && scanLineConnectsGuides(horizontalResult, tracePayload.anchors, tracePayload.maxJump);
  const hasPen = Boolean(tracePayload.inclusionMask?.data);
  // A long run at a scan endpoint is not necessarily a thick stroke: an
  // edge-on limb can occupy hundreds of rows in a single image column.
  const thickEndpoint = p => p.thickness >= Math.max(20, tracePayload.rect.height * 0.045);
  if (horizontalResult.path.slice(0, 12).some(thickEndpoint) || horizontalResult.path.slice(-12).some(thickEndpoint)) {
    const turn = traceSteepTurn({ ...image, ...tracePayload, targetStyle: horizontalResult.targetStyle });
    // Do not buy vertical coverage by losing an already traced horizontal
    // tail (e.g. if a genuine gap split the selected component).
    const firstX = horizontalResult.path[0]?.x, lastX = horizontalResult.path.at(-1)?.x;
    if (turn && turn[0].x <= firstX + 6 && turn.at(-1).x >= lastX - 6
      && pathArcLength(turn) > pathArcLength(horizontalResult.path) * 1.15) {
      return { ...horizontalResult, path: turn, orientation: "parametric" };
    }
  }
  // A healthy ordinary curve returns immediately. The transposed fallback is
  // only evaluated when the x-column model fails or the user supplies a Pen,
  // keeping ordinary one-click tracing fast and byte-for-byte equivalent.
  if (
    horizontalCoverage >= 0.78
    && horizontalObserved >= 0.68
    && horizontalAmbiguity < 0.42
    && (!mixedDirectionHint || horizontalConnectsGuides)
    && !hasPen
    && retainsEveryGuide(horizontalResult.path, tracePayload.anchors)
  ) return horizontalResult;

  let selected = horizontalResult;
  if (hasPen || horizontalCoverage < 0.78 || horizontalObserved < 0.68
    || !retainsEveryGuide(horizontalResult.path, tracePayload.anchors)) {
    const verticalResult = validateCandidate(traceLineVertical(image, tracePayload));
    const horizontalScore = traceEvidence(horizontalResult, tracePayload.rect, "horizontal");
    const verticalScore = traceEvidence(verticalResult, tracePayload.rect, "vertical");
    const verticalCoverage = directionSpan(verticalResult.path, tracePayload.rect, "vertical");
    // A local Pen deliberately permits endwise extension, where same-colour
    // axes can dominate the global X span. Prefer substantially stronger pixel
    // support INSIDE the painted route instead of calling that axis a healthy
    // horizontal result. No extra scan is added to ordinary one-click tracing.
    const verticalPen = hasPen
      ? penTraceEvidence(verticalResult.path, tracePayload.inclusionMask, image.width, tracePayload.rect) : null;
    const horizontalPen = hasPen
      ? penTraceEvidence(horizontalResult.path, tracePayload.inclusionMask, image.width, tracePayload.rect) : null;
    const strongerVerticalPenSupport = hasPen
      && verticalPen.support > horizontalPen.support * 1.25 + 8
      && verticalPen.span >= horizontalPen.span * 0.85;
    const betterPenTrace = hasPen && verticalPen.score > horizontalPen.score + 0.035
      && verticalPen.support >= horizontalPen.support * 0.9;
    const verticalConnectsGuides = mixedDirectionHint
      && scanLineConnectsGuides(verticalResult, tracePayload.anchors, tracePayload.maxJump);
    const chooseVertical = retainsEveryGuide(verticalResult.path, tracePayload.anchors)
      && (!retainsEveryGuide(horizontalResult.path, tracePayload.anchors)
        || strongerVerticalPenSupport
        || betterPenTrace
        || (!hasPen && mixedDirectionHint && verticalConnectsGuides && !horizontalConnectsGuides)
        || (!hasPen && !mixedDirectionHint
          && verticalCoverage >= horizontalCoverage + 0.12 && verticalScore >= horizontalScore + 0.07));
    if (chooseVertical) selected = verticalResult;
  }

  const requireGuided2d = mixedDirectionHint
    && !scanLineConnectsGuides(selected, tracePayload.anchors, tracePayload.maxJump);
  const guideAssisted2d = requireGuided2d || (hasPen && (tracePayload.anchors?.length ?? 0) >= 3);
  const selectedAmbiguity = ambiguityFraction(selected.path);
  const shouldInspectParametric = horizontalAmbiguity >= 0.42
    || !retainsEveryGuide(selected.path, tracePayload.anchors)
    || selectedAmbiguity >= 0.42
    || directionSpan(selected.path, tracePayload.rect, selected.orientation) < 0.62
    || guideAssisted2d
    // A deliberate occlusion mask may split a loop into scan-line fragments
    // even when one visible branch still spans the X range. Inspect the 2D
    // graph after this explicit user signal; ordinary unmasked curves retain
    // the established early return and incur no extra work.
    || (tracePayload.exclusions?.length ?? 0) > 0;
  if (!shouldInspectParametric || ![
    "auto", "line", "noisy", "dashed", "dotted", "dashdot",
  ].includes(tracePayload.targetStyle)) {
    return requireCandidate(selected);
  }
  const parametric = validateCandidate(traceLineParametric(image, tracePayload, selected.targetStyle));
  const diagnostics = parametric.parametricDiagnostics;
  const selectedLength = pathArcLength(selected.path);
  const parametricLength = diagnostics?.arcLength ?? pathArcLength(parametric.path, true);
  const guideLength = guideMinimumTreeLength(tracePayload.anchors);
  const chooseSimpleParametric = parametric.path.length >= 24
    && (diagnostics?.simpleCycle || diagnostics?.simplePath)
    && diagnostics.topologyConfidence >= 0.9
    && retainsEveryGuide(parametric.path, tracePayload.anchors)
    && (parametricLength >= selectedLength * 1.35 || (requireGuided2d
      && maximumPathStep(parametric.path) <= Math.max(8, Number(tracePayload.maxJump ?? 8))
      && parametricLength >= guideLength * 0.9));
  // Three or more guides inside a painted Pen corridor are explicit
  // evidence for a mixed-orientation route. This covers curves that are
  // horizontal, turn vertical, and cross same-colour ink: neither a global
  // X nor Y scan can represent the full path. Keep the result review-required
  // and accept it only when the graph route retains every guide, is continuous,
  // and is not merely a short local shortcut.
  const chooseGuidedParametric = parametric.path.length >= 24
    && guideAssisted2d
    && diagnostics?.guidedBranchedPath
    && diagnostics.topologyConfidence >= 0.55
    && retainsEveryGuide(parametric.path, tracePayload.anchors)
    && maximumPathStep(parametric.path) <= Math.max(8, Number(tracePayload.maxJump ?? 8))
    // Use an order-independent lower bound. Guides may be added while panning
    // around the plot rather than in exact curve order; the Pen graph resolves
    // their geometric order. A wrong scan-line result can contain a giant jump
    // between unrelated black objects and has no useful length comparison.
    && parametricLength >= guideLength * 0.9
    && parametricLength <= guideLength * 4;
  if (chooseSimpleParametric || chooseGuidedParametric) return parametric;
  // Fail closed only when neither scan-line frame can continuously represent
  // the guides and the 2D graph also failed. A high slope alone is not failure.
  // Do not claim the user painted a Pen when none is active.
  if (requireGuided2d) {
    throw new Error(hasPen
      ? "二维 Pen 路径不连续；请沿目标曲线补涂完整走廊，并在转弯或交叉两侧保留引导点"
      : "无法连续连接全部引导点；请检查引导点位置，并在转弯或交叉两侧补充引导点");
  }
  return requireCandidate(selected);
}

/**
 * Execute one deterministic, DOM-free image operation. Both the Web Worker
 * and the synchronous fallback call this exact function so responsiveness can
 * improve without creating a second extraction algorithm.
 */
export function runComputeOperation(type, payload = {}, suppliedImage = null) {
  const image = requireImage(suppliedImage);
  if (type === "discover-colors") {
    return discoverColoredSeries({
      ...payload,
      rgba: image.rgba,
      width: image.width,
      height: image.height,
    });
  }
  if (type === "classify-target") {
    const options = imageOptions(image, payload);
    const strokeDiagnosis = inferLineStyle(options);
    const markerInference = inferMarkerSeries({ ...options, strokeDiagnosis });
    const lineInference = markerInference.detected ? null : strokeDiagnosis;
    return { markerInference, lineInference };
  }
  if (type === "trace-marker") {
    const { automatic = false, seed = null, ...markerPayload } = payload;
    const options = imageOptions(image, markerPayload);
    if (automatic) {
      const inference = inferMarkerSeries({ ...options, seed });
      return { path: inference.markers, inference };
    }
    return { path: extractMarkerCenters(options), inference: null };
  }
  if (type === "trace-line") return traceLine(image, payload);
  throw new Error(`unsupported compute operation: ${type}`);
}
