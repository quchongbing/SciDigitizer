import test from "node:test";
import assert from "node:assert/strict";

import {
  assessCalibrationQuality,
  calibrationUncertaintyAtPixel,
  calibrationError,
  assessPathQuality,
  buildPairedCurveRows,
  compositedColorDistance,
  constrainPathToInclusionMask,
  detectPlotRect,
  discoverColoredSeries,
  estimateColorThreshold,
  extractMarkerCenters,
  findMostInformativeAmbiguity,
  findPathReviewRegions,
  fitInferredPathGaps,
  fitCalibrationModel,
  includeMandatoryParametricPoints,
  includeMandatoryPoints,
  inferLineStyle,
  inferMarkerSeries,
  normalizeRect,
  pathToData,
  prepareInclusionMask,
  inclusionPathViolation,
  pixelAt,
  pixelToValue,
  preferOrdinaryTraceFallback,
  refinePathCenterline,
  resamplePath,
  resamplePixelPath,
  resamplePixelPathArcLength,
  resamplePixelPathAdaptive,
  resamplePixelPathGeometry,
  resamplePixelPathRoughness,
  sampleRepresentativeColor,
  snapCalibrationPoint,
  snapTargetPoint,
  suggestInterferenceMasks,
  traceCurve,
  traceCurveThroughAnchors,
  validateCalibration,
  valueStepForPixelNudge,
  valueToPixel,
} from "../src/core.js";

import {
  alignmentCorrectionDegrees,
  composeRotationDegrees,
  normalizeLineAngleDegrees,
  normalizeRotationDegrees,
  rotateImageDataQuarterTurn,
  rotatedCanvasBounds,
  splitRotationDegrees,
} from "../src/image-transform.js";

import {
  createEditSession,
  fingerprintImageData,
} from "../src/edit-session.js";

import {
  destinationToSourceHomography,
  detectFrameQuadrilateral,
  detectPerspectiveFrame,
  estimateAxisSkew,
  projectHomography,
  warpPerspectiveRgba,
} from "../src/image-geometry.js";

function whiteImage(width, height) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < rgba.length; index += 4) {
    rgba[index] = 255;
    rgba[index + 1] = 255;
    rgba[index + 2] = 255;
    rgba[index + 3] = 255;
  }
  return rgba;
}

function setPixel(rgba, width, x, y, color = { r: 20, g: 90, b: 210 }) {
  const index = (y * width + x) * 4;
  rgba[index] = color.r;
  rgba[index + 1] = color.g;
  rgba[index + 2] = color.b;
  rgba[index + 3] = 255;
}

function drawLine(rgba, width, height, start, end, color = { r: 8, g: 8, b: 8 }, thickness = 1) {
  const steps = Math.max(Math.abs(end.x - start.x), Math.abs(end.y - start.y), 1);
  for (let step = 0; step <= steps; step += 1) {
    const x = Math.round(start.x + (step / steps) * (end.x - start.x));
    const y = Math.round(start.y + (step / steps) * (end.y - start.y));
    for (let offsetY = -Math.floor(thickness / 2); offsetY <= Math.floor(thickness / 2); offsetY += 1) {
      for (let offsetX = -Math.floor(thickness / 2); offsetX <= Math.floor(thickness / 2); offsetX += 1) {
        if (x + offsetX >= 0 && x + offsetX < width && y + offsetY >= 0 && y + offsetY < height) {
          setPixel(rgba, width, x + offsetX, y + offsetY, color);
        }
      }
    }
  }
}

function blendWithWhite(color, coverage) {
  return {
    r: Math.round(255 - (255 - color.r) * coverage),
    g: Math.round(255 - (255 - color.g) * coverage),
    b: Math.round(255 - (255 - color.b) * coverage),
  };
}

test("normalizeRect orders and clamps coordinates", () => {
  assert.deepEqual(
    normalizeRect({ x: 18.8, y: 17.2 }, { x: -3, y: 4.4 }, { width: 16, height: 20 }),
    { left: 0, top: 4, right: 15, bottom: 17, width: 16, height: 14 },
  );
});

test("linear calibration maps in both directions", () => {
  const calibration = { scale: "linear", point1: 10, point2: 110, value1: -2, value2: 8 };
  assert.equal(validateCalibration(calibration), true);
  assert.equal(pixelToValue(60, calibration), 3);
  assert.equal(valueToPixel(3, calibration), 60);
});

test("coordinate spinner step corresponds to one tenth of a local pixel", () => {
  const linear = { scale: "linear", point1: 10, point2: 110, value1: -2, value2: 8 };
  assert.ok(Math.abs(valueStepForPixelNudge(60, linear) - 0.01) < 1e-12);

  const logarithmic = { scale: "log", point1: 0, point2: 100, value1: 1, value2: 100 };
  const logarithmicStep = valueStepForPixelNudge(50, logarithmic);
  assert.ok(logarithmicStep > 0.04 && logarithmicStep < 0.05);

  const piecewise = {
    scale: "piecewise",
    points: [
      { pixel: 0, value: 0 },
      { pixel: 50, value: 5 },
      { pixel: 100, value: 25 },
    ],
  };
  assert.ok(Math.abs(valueStepForPixelNudge(50, piecewise) - 0.01) < 1e-12);
  assert.equal(Number.isNaN(valueStepForPixelNudge(50, null)), true);
});

test("calibration diagnostics explain equal values and incomplete axes", () => {
  assert.equal(
    calibrationError({ scale: "linear", point1: 10, point2: 80, value1: 2, value2: 2 }, "X 轴"),
    "X 轴两个端点的刻度值不能相同",
  );
  assert.equal(
    calibrationError({ scale: "linear", point1: 10, point2: undefined, value1: 0, value2: 1 }, "Y 轴"),
    "Y 轴需要点击 2 个已知刻度位置",
  );
  assert.equal(
    calibrationError({ scale: "log", point1: 10, point2: 80, value1: 0, value2: 10 }, "X 轴"),
    "X 轴为 Log10 时，两个刻度值都必须大于 0",
  );
  assert.equal(
    calibrationError({ scale: "linear", point1: 10, point2: 10.5, value1: 0, value2: 10 }, "X 轴"),
    "X 轴两个刻度位置至少需要相距 1 px",
  );
});

test("manual calibration quality reports pixel sensitivity and short reference spans", () => {
  const wide = assessCalibrationQuality({
    scale: "linear",
    point1: 10,
    point2: 90,
    value1: 0,
    value2: 8,
  }, 100);
  assert.equal(wide.grade, "good");
  assert.equal(wide.sensitivity, 0.1);
  assert.deepEqual(wide.warnings, []);

  const narrow = assessCalibrationQuality({
    scale: "linear",
    point1: 40,
    point2: 55,
    value1: 0,
    value2: 3,
  }, 100);
  assert.equal(narrow.grade, "poor");
  assert.ok(narrow.warnings.some((warning) => warning.includes("15%")));

  const logarithmic = assessCalibrationQuality({
    scale: "log",
    point1: 0,
    point2: 100,
    value1: 1,
    value2: 100,
  }, 100);
  assert.equal(logarithmic.sensitivityKind, "ratio");
  assert.ok(Math.abs(logarithmic.sensitivity - 10 ** 0.02) < 1e-12);
});

test("multi-point linear calibration resists one misplaced reference and reports it", () => {
  const calibration = {
    scale: "linear",
    points: [
      { key: "x1", pixel: 0, value: 0, uncertaintyPx: 0.25 },
      { key: "x2", pixel: 100, value: 10, uncertaintyPx: 0.25 },
      { key: "x3", pixel: 205, value: 20, uncertaintyPx: 0.25 },
      { key: "x4", pixel: 300, value: 30, uncertaintyPx: 0.25 },
      { key: "x5", pixel: 400, value: 40, uncertaintyPx: 0.25 },
    ],
  };
  const model = fitCalibrationModel(calibration);
  const quality = assessCalibrationQuality(calibration, 400);

  assert.equal(validateCalibration(calibration), true);
  assert.ok(Math.abs(pixelToValue(250, calibration) - 25) < 0.08);
  assert.ok(Math.abs(valueToPixel(25, calibration) - 250) < 0.8);
  assert.ok(model.outliers.some((point) => point.key === "x3"));
  assert.ok(quality.warnings.some((warning) => warning.includes("x3")));
  assert.ok(quality.residualRmsPx > 1);
});

test("multi-point Log10 calibration fits in logarithmic value space", () => {
  const calibration = {
    scale: "log",
    points: [
      { pixel: 0, value: 1 },
      { pixel: 100, value: 10 },
      { pixel: 200, value: 100 },
      { pixel: 300, value: 1000 },
    ],
  };
  assert.ok(Math.abs(pixelToValue(150, calibration) - Math.sqrt(1000)) < 1e-10);
  assert.ok(Math.abs(valueToPixel(100, calibration) - 200) < 1e-10);
});

test("calibration uncertainty includes reference placement and curve inference", () => {
  const calibration = {
    scale: "linear",
    points: [
      { pixel: 0, value: 0, uncertaintyPx: 0.2 },
      { pixel: 100, value: 10, uncertaintyPx: 0.2 },
      { pixel: 200, value: 20, uncertaintyPx: 0.2 },
      { pixel: 300, value: 30, uncertaintyPx: 0.2 },
    ],
  };
  const calibrationOnly = calibrationUncertaintyAtPixel(150, calibration);
  const withInference = calibrationUncertaintyAtPixel(150, calibration, 3);
  assert.ok(calibrationOnly.pixelSigma > 0 && calibrationOnly.pixelSigma < 0.2);
  assert.ok(withInference.pixelSigma > 3);
  assert.ok(withInference.valueSigma > calibrationOnly.valueSigma * 10);
});

test("tick snapping centres a user click on a nearby vertical tick", () => {
  const width = 40;
  const height = 30;
  const rgba = whiteImage(width, height);
  const ink = { r: 20, g: 20, b: 20 };
  for (let y = 10; y <= 24; y += 1) {
    setPixel(rgba, width, 17, y, ink);
    setPixel(rgba, width, 18, y, ink);
  }
  const result = snapCalibrationPoint({
    rgba,
    width,
    height,
    point: { x: 20.4, y: 17 },
    axis: "x",
  });
  assert.equal(result.snapped, true);
  assert.ok(result.point.x > 17 && result.point.x < 18);
  assert.ok(result.confidence > 0.2);
  assert.ok(result.uncertaintyPx < 0.5);
});

test("paired curve export uses two columns per curve and pads shorter series", () => {
  const rows = buildPairedCurveRows([
    {
      label: "red solid",
      data: [
        { dataX: 0, dataY: 1.25 },
        { dataX: 1, dataY: 2.5 },
      ],
    },
    {
      label: "red dashed",
      data: [{ dataX: 0.5, dataY: 0.75 }],
    },
  ], "k [Å⁻¹]", "S(k)");
  assert.deepEqual(rows, [
    ["red solid", "", "red dashed", ""],
    ["k [Å⁻¹]", "S(k)", "k [Å⁻¹]", "S(k)"],
    ["0", "1.25", "0.5", "0.75"],
    ["1", "2.5", "", ""],
  ]);
});

test("paired curve export falls back to x and y labels", () => {
  assert.deepEqual(
    buildPairedCurveRows([{ label: "", data: [{ dataX: 2, dataY: 3 }] }], "", " "),
    [["Curve 1", ""], ["x", "y"], ["2", "3"]],
  );
});

test("paired curve export preserves per-curve axis labels", () => {
  const rows = buildPairedCurveRows([
    { label: "left axis", xLabel: "time", yLabel: "pressure", data: [] },
    { label: "offset axis", xLabel: "time", yLabel: "temperature", data: [] },
  ]);
  assert.deepEqual(rows[1], ["time", "pressure", "time", "temperature"]);
});

test("log calibration interpolates in logarithmic space", () => {
  const calibration = { scale: "log", point1: 0, point2: 300, value1: 0.01, value2: 10 };
  assert.ok(Math.abs(pixelToValue(100, calibration) - 0.1) < 1e-12);
  assert.ok(Math.abs(valueToPixel(1, calibration) - 200) < 1e-12);
});

test("log calibration rejects non-positive reference values", () => {
  assert.equal(validateCalibration({ scale: "log", point1: 0, point2: 10, value1: 0, value2: 1 }), false);
});

test("piecewise calibration maps a broken axis in both directions", () => {
  const calibration = {
    scale: "piecewise",
    points: [
      { pixel: 300, value: 0 },
      { pixel: 180, value: 10 },
      { pixel: 60, value: 50 },
    ],
  };
  assert.equal(validateCalibration(calibration), true);
  assert.equal(pixelToValue(240, calibration), 5);
  assert.equal(pixelToValue(120, calibration), 30);
  assert.equal(valueToPixel(30, calibration), 120);
});

test("piecewise calibration rejects a value reversal in pixel order", () => {
  const calibration = {
    scale: "piecewise",
    points: [
      { pixel: 10, value: 0 },
      { pixel: 50, value: 10 },
      { pixel: 90, value: 5 },
    ],
  };
  assert.equal(validateCalibration(calibration), false);
  assert.match(calibrationError(calibration, "X 轴"), /保持单调/);
});

test("black ink is distinguished from shaded neutral backgrounds without losing dark antialias pixels", () => {
  const black = { r: 0, g: 0, b: 0 };
  assert.equal(compositedColorDistance(0, 0, 0, black), 0);
  assert.ok(compositedColorDistance(40, 42, 46, black) <= 9);
  assert.ok(compositedColorDistance(96, 103, 121, black) > 15);
  assert.ok(compositedColorDistance(110, 110, 110, black) > 15);
});

test("neutral ink keeps its luminance identity across black, grey and pale targets", () => {
  for (const level of [0, 40, 79, 80, 100, 160, 200, 220]) {
    const target = { r: level, g: level, b: level };
    const antialias = Math.round(level + (255 - level) * 0.12);
    assert.ok(compositedColorDistance(level, level, level, target) < 1e-4);
    assert.ok(compositedColorDistance(antialias, antialias, antialias, target) <= 9,
      `must retain a mostly covered antialias pixel for grey ${level}`);
  }
  for (const level of [100, 160, 200]) {
    const target = { r: level, g: level, b: level };
    assert.ok(compositedColorDistance(240, 240, 240, target) > 15, `grey ${level} matched pale background`);
    assert.ok(compositedColorDistance(0, 0, 0, target) > 15, `grey ${level} matched a black grid`);
  }
  assert.ok(compositedColorDistance(220, 220, 220, { r: 100, g: 100, b: 100 }) > 15);
});

test("neutral luminance matching has no abrupt cutoff at grey 80", () => {
  const before = compositedColorDistance(160, 160, 160, { r: 79, g: 79, b: 79 });
  const after = compositedColorDistance(160, 160, 160, { r: 80, g: 80, b: 80 });
  assert.ok(before > 15 && after > 15);
  assert.ok(Math.abs(before - after) < 1);
});

test("composited color distance treats antialias shades as one ink color", () => {
  const blue = { r: 0, g: 0, b: 255 };
  assert.ok(compositedColorDistance(168, 168, 255, blue) < 1e-4);
  assert.ok(compositedColorDistance(255, 40, 40, blue) > 40);
  assert.equal(compositedColorDistance(255, 255, 255, blue), Infinity);
});

test("adaptive color threshold stays below a nearby palette color", () => {
  const width = 25;
  const height = 25;
  const rgba = whiteImage(width, height);
  const red = { r: 217, g: 55, b: 69 };
  const orange = { r: 242, g: 142, b: 43 };
  for (let x = 7; x <= 17; x += 1) {
    setPixel(rgba, width, x, 12, red);
    setPixel(rgba, width, x, 16, orange);
  }
  const threshold = estimateColorThreshold(rgba, width, height, { x: 12, y: 12 }, red);
  assert.ok(threshold <= 15);
  assert.ok(compositedColorDistance(orange.r, orange.g, orange.b, red) > threshold);
});

test("representative color prefers a colored antialias stroke over a darker gray grid", () => {
  const width = 21;
  const height = 21;
  const rgba = whiteImage(width, height);
  for (let x = 3; x <= 17; x += 1) setPixel(rgba, width, x, 12, { r: 100, g: 100, b: 100 });
  for (let x = 7; x <= 13; x += 1) setPixel(rgba, width, x, 10, { r: 150, g: 210, b: 212 });
  const sampled = sampleRepresentativeColor(rgba, width, height, { x: 10, y: 10 });
  assert.ok(compositedColorDistance(sampled.r, sampled.g, sampled.b, { r: 0, g: 159, b: 166 }) < 8);
});

test("representative color recovers a clean edge when the click pixel is grid-contaminated", () => {
  const width = 21;
  const height = 21;
  const rgba = whiteImage(width, height);
  setPixel(rgba, width, 10, 10, { r: 130, g: 171, b: 165 });
  setPixel(rgba, width, 11, 9, { r: 188, g: 227, b: 222 });
  setPixel(rgba, width, 12, 9, { r: 194, g: 229, b: 225 });
  for (let x = 4; x <= 16; x += 1) setPixel(rgba, width, x, 11, { r: 120, g: 120, b: 120 });
  const sampled = sampleRepresentativeColor(rgba, width, height, { x: 10, y: 10 });
  assert.ok(compositedColorDistance(sampled.r, sampled.g, sampled.b, { r: 0, g: 159, b: 166 }) < 15);
});

test("representative color preserves a black cross over a blue curve", () => {
  const width = 21;
  const height = 21;
  const rgba = whiteImage(width, height);
  const blue = { r: 31, g: 119, b: 180 };
  const black = { r: 3, g: 3, b: 3 };
  for (let x = 3; x <= 17; x += 1) setPixel(rgba, width, x, 8, blue);
  for (let x = 7; x <= 13; x += 1) setPixel(rgba, width, x, 10, black);
  for (let y = 7; y <= 13; y += 1) setPixel(rgba, width, 10, y, black);

  const sampled = sampleRepresentativeColor(rgba, width, height, { x: 10, y: 10 });
  assert.ok(Math.max(sampled.r, sampled.g, sampled.b) <= 10);
  assert.ok(Math.max(sampled.r, sampled.g, sampled.b) - Math.min(sampled.r, sampled.g, sampled.b) <= 3);
});

test("representative color finds a black cross when scaling lands the click on an adjacent blue pixel", () => {
  const width = 21;
  const height = 21;
  const rgba = whiteImage(width, height);
  const blue = { r: 31, g: 119, b: 180 };
  const black = { r: 2, g: 2, b: 2 };
  for (let x = 3; x <= 17; x += 1) setPixel(rgba, width, x, 8, blue);
  for (let x = 7; x <= 13; x += 1) setPixel(rgba, width, x, 10, black);
  for (let y = 8; y <= 14; y += 1) setPixel(rgba, width, 10, y, black);

  assert.deepEqual(pixelAt(rgba, width, 11, 8), { ...blue, a: 255 });
  const sampled = sampleRepresentativeColor(rgba, width, height, { x: 11, y: 8 });
  assert.ok(Math.max(sampled.r, sampled.g, sampled.b) <= 10);
  const snapped = snapTargetPoint({
    rgba,
    width,
    height,
    rect: { left: 0, top: 0, right: width - 1, bottom: height - 1 },
    point: { x: 11, y: 8 },
    target: sampled,
    threshold: estimateColorThreshold(rgba, width, height, { x: 11, y: 8 }, sampled),
  });
  assert.ok(Math.hypot(snapped.x - 10, snapped.y - 10) < 2.5,
    `black cross snapped to the wrong stroke: ${JSON.stringify(snapped)}`);
});

test("representative color does not let a nearby black annotation line steal a colored click", () => {
  const width = 21;
  const height = 21;
  const rgba = whiteImage(width, height);
  const red = { r: 220, g: 35, b: 45 };
  for (let x = 5; x <= 15; x += 1) setPixel(rgba, width, x, 10, red);
  for (let x = 6; x <= 14; x += 1) setPixel(rgba, width, x, 8, { r: 0, g: 0, b: 0 });

  const sampled = sampleRepresentativeColor(rgba, width, height, { x: 10, y: 10 });
  assert.ok(compositedColorDistance(sampled.r, sampled.g, sampled.b, red) < 1);
});

test("target selection snaps a near miss to the center of a steep stroke", () => {
  const width = 32;
  const height = 32;
  const rgba = whiteImage(width, height);
  const green = { r: 0, g: 139, b: 0 };
  for (let offset = -8; offset <= 8; offset += 1) {
    const centerX = 16 + Math.round(offset / 3);
    const centerY = 16 + offset;
    for (let x = centerX - 1; x <= centerX + 1; x += 1) {
      setPixel(rgba, width, x, centerY, green);
    }
  }
  const point = { x: 12, y: 16 };
  const snapped = snapTargetPoint({
    rgba,
    width,
    height,
    rect: { left: 0, top: 0, right: width - 1, bottom: height - 1 },
    point,
    target: green,
    threshold: 5,
  });
  assert.ok(snapped.x >= 14.5 && snapped.x <= 16.5, `unexpected snapped x: ${snapped.x}`);
  assert.ok(snapped.y >= 13 && snapped.y <= 19, `unexpected snapped y: ${snapped.y}`);
  assert.notDeepEqual(snapped, point);
});

test("target selection centers a vertical stroke without moving along it", () => {
  const width = 24;
  const height = 40;
  const rgba = whiteImage(width, height);
  const blue = { r: 31, g: 119, b: 180 };
  for (let y = 2; y <= 37; y += 1) {
    for (let x = 10; x <= 12; x += 1) setPixel(rgba, width, x, y, blue);
  }
  const snapped = snapTargetPoint({
    rgba,
    width,
    height,
    rect: { left: 0, top: 0, right: width - 1, bottom: height - 1 },
    point: { x: 8, y: 29 },
    target: blue,
    threshold: 5,
  });
  assert.ok(Math.abs(snapped.x - 11) < 0.1, `unexpected snapped x: ${snapped.x}`);
  assert.ok(Math.abs(snapped.y - 29) < 0.1, `unexpected snapped y: ${snapped.y}`);
});

test("traceCurve follows a solid diagonal and ignores a parallel curve", () => {
  const width = 80;
  const height = 60;
  const rgba = whiteImage(width, height);
  const color = { r: 20, g: 90, b: 210 };
  for (let x = 5; x <= 74; x += 1) {
    const y = Math.round(12 + x * 0.25);
    setPixel(rgba, width, x, y, color);
    setPixel(rgba, width, x, y + 20, color);
  }
  const path = traceCurve({
    rgba,
    width,
    height,
    rect: { left: 5, top: 0, right: 74, bottom: 59 },
    seed: { x: 40, y: 22 },
    target: color,
    threshold: 5,
    maxJump: 3,
    maxGap: 0,
  });
  assert.equal(path.length, 70);
  assert.ok(path.every((point) => Math.abs(point.y - Math.round(12 + point.x * 0.25)) <= 0.5));
});

test("a later guide resolves a globally ambiguous same-color overlap", () => {
  const width = 150;
  const height = 82;
  const rgba = whiteImage(width, height);
  const blue = { r: 25, g: 75, b: 220 };
  const targetY = (x) => {
    if (x < 55) return 20 + (x - 5) * 0.4;
    if (x <= 75) return 40;
    return 40 + (x - 75) * 0.4;
  };
  const otherY = (x) => {
    if (x < 55) return 60 - (x - 5) * 0.4;
    if (x <= 75) return 40;
    return 40 - (x - 75) * 0.4;
  };
  for (let x = 5; x <= 144; x += 1) {
    setPixel(rgba, width, x, Math.round(otherY(x)), blue);
    setPixel(rgba, width, x, Math.round(targetY(x)), blue);
  }
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 3, right: 144, bottom: 78 },
    anchors: [
      { x: 22, y: targetY(22) },
      { x: 130, y: targetY(130) },
    ],
    target: blue,
    threshold: 5,
    maxJump: 5,
    maxGap: 2,
    targetStyle: "line",
  });
  assert.equal(path.at(0).x, 5);
  assert.equal(path.at(-1).x, 144);
  assert.ok(Math.abs(path.find((point) => point.x === 110).y - targetY(110)) <= 1);
  assert.ok(Math.abs(path.find((point) => point.x === 110).y - otherY(110)) >= 20);
  const branchEvidence = path.filter((point) => point.ambiguityAlternatives?.length);
  assert.ok(branchEvidence.some((point) => point.x > 75 && point.x < 100));
});

test("a partial Pen inclusion mask selects the intended branch only in painted columns", () => {
  const width = 81;
  const height = 41;
  const rgba = whiteImage(width, height);
  const color = { r: 22, g: 92, b: 205 };
  const maskData = new Uint8Array(width * height);
  const maskColumns = new Uint8Array(width);
  for (let x = 5; x <= 75; x += 1) {
    const rising = Math.round(10 + x * 0.25);
    const falling = Math.round(30 - x * 0.25);
    setPixel(rgba, width, x, rising, color);
    setPixel(rgba, width, x, falling, color);
    if (x < 42) continue;
    maskColumns[x] = 1;
    for (let y = falling - 1; y <= falling + 1; y += 1) maskData[y * width + x] = 1;
  }

  const path = traceCurve({
    rgba,
    width,
    height,
    rect: { left: 5, top: 0, right: 75, bottom: 40 },
    seed: { x: 20, y: 15 },
    target: color,
    threshold: 5,
    maxJump: 3,
    maxGap: 2,
    inclusionMask: { data: maskData, columns: maskColumns },
  });

  const beforePaint = path.find((point) => point.x === 25);
  const afterCrossing = path.find((point) => point.x === 70);
  assert.ok(Math.abs(beforePaint.y - Math.round(10 + beforePaint.x * 0.25)) <= 0.5);
  assert.ok(Math.abs(afterCrossing.y - Math.round(30 - afterCrossing.x * 0.25)) <= 0.5);
});

test("the final Pen constraint flags distant inferred points instead of fabricating a boundary location", () => {
  const width = 42;
  const height = 32;
  const maskData = new Uint8Array(width * height);
  const maskColumns = new Uint8Array(width);
  for (let x = 12; x <= 30; x += 1) {
    maskColumns[x] = 1;
    for (let y = 10; y <= 15; y += 1) maskData[y * width + x] = 1;
  }
  const path = [
    { x: 7, y: 24, observed: false, confidence: 0.4 },
    { x: 18, y: 25, observed: false, confidence: 0.4, occlusionInferred: true },
    { x: 22, y: 12.5, observed: true, confidence: 0.9 },
    { x: 26, y: 24, anchor: true, userGuided: true, confidence: 1 },
  ];

  const constrained = constrainPathToInclusionMask(path, {
    inclusionMask: { data: maskData, columns: maskColumns },
    width,
    rect: { left: 4, top: 3, right: 36, bottom: 28 },
  });

  assert.equal(constrained[0].y, 24, "unpainted columns remain unconstrained");
  assert.equal(constrained[1].y, 25);
  assert.equal(constrained[1].corridorOutside, true);
  assert.equal(constrained[2].y, 12.5, "points already inside the corridor stay unchanged");
  assert.equal(constrained[3].y, 24, "an exact user guide always wins over the Pen mask");
});

test("the final Pen constraint rejects distant vertical points and preserves guides", () => {
  const width = 28;
  const height = 36;
  const data = new Uint8Array(width * height);
  const columns = new Uint8Array(width);
  const rows = new Uint8Array(height);
  for (let y = 8; y <= 28; y += 1) {
    rows[y] = 1;
    for (let x = 16; x <= 19; x += 1) {
      data[y * width + x] = 1;
      columns[x] = 1;
    }
  }
  const path = [
    { x: 9, y: 12, observed: false, traceOrientation: "vertical" },
    { x: 25, y: 22, observed: false, traceOrientation: "vertical" },
    { x: 7, y: 4, observed: true, traceOrientation: "vertical" },
    { x: 10, y: 18, anchor: true, userGuided: true, traceOrientation: "vertical" },
  ];
  const constrained = constrainPathToInclusionMask(path, {
    inclusionMask: { data, columns, rows },
    width,
    height,
    rect: { left: 0, top: 0, right: width - 1, bottom: height - 1 },
    orientation: "vertical",
  });
  assert.equal(constrained[0].x, 9);
  assert.equal(constrained[1].x, 25);
  assert.equal(constrained[2].x, 7);
  assert.equal(constrained[3].x, 10);
  assert.ok(constrained[0].corridorOutside);
  assert.ok(constrained[1].corridorOutside);
});

test("the final Pen constraint refuses distant parametric projections while keeping exact guides", () => {
  const width = 44;
  const height = 42;
  const data = new Uint8Array(width * height);
  const columns = new Uint8Array(width);
  const rows = new Uint8Array(height);
  const paint = (x, y) => {
    data[y * width + x] = 1;
    columns[x] = 1;
    rows[y] = 1;
  };
  for (let x = 6; x <= 30; x += 1) {
    for (let y = 10; y <= 14; y += 1) paint(x, y);
  }
  for (let x = 28; x <= 32; x += 1) {
    for (let y = 12; y <= 36; y += 1) paint(x, y);
  }
  const path = [
    { x: 18, y: 23, observed: false },
    { x: 37, y: 27, observed: false },
    { x: 12, y: 30, anchor: true, userGuided: true },
  ];
  const constrained = constrainPathToInclusionMask(path, {
    inclusionMask: { data, columns, rows },
    width,
    height,
    rect: { left: 2, top: 2, right: 40, bottom: 39 },
    orientation: "parametric",
  });
  assert.deepEqual([constrained[0].x, constrained[0].y], [18, 23]);
  assert.deepEqual([constrained[1].x, constrained[1].y], [37, 27]);
  assert.ok(constrained[0].corridorOutside);
  assert.ok(constrained[1].corridorOutside);
  assert.deepEqual(
    { x: constrained[2].x, y: constrained[2].y },
    { x: 12, y: 30 },
    "an exact guide remains authoritative even outside the Pen corridor",
  );
});

test("centerline refinement finds the subpixel middle of a thick antialiased stroke", () => {
  const width = 64;
  const height = 46;
  const rgba = whiteImage(width, height);
  const color = { r: 18, g: 88, b: 205 };
  for (let x = 5; x <= 58; x += 1) {
    setPixel(rgba, width, x, 19, blendWithWhite(color, 0.25));
    for (let y = 20; y <= 24; y += 1) setPixel(rgba, width, x, y, color);
    setPixel(rgba, width, x, 25, blendWithWhite(color, 0.5));
  }
  const rawPath = Array.from({ length: 54 }, (_, index) => ({
    x: index + 5,
    y: 23,
    observed: true,
    confidence: 1,
    thickness: 7,
    anchor: index === 25,
  }));
  const refined = refinePathCenterline({
    rgba,
    width,
    height,
    path: rawPath,
    target: color,
    threshold: 5,
    rect: { left: 5, top: 5, right: 58, bottom: 40 },
  });
  const automaticPoints = refined.filter((point) => !point.anchor);
  const averageY = automaticPoints.reduce((sum, point) => sum + point.y, 0) / automaticPoints.length;
  assert.ok(Math.abs(averageY - 22.15) < 0.4, `unexpected refined center ${averageY}`);
  assert.equal(refined[25].y, 23);
  assert.ok(automaticPoints.every((point) => point.centerRefined));
});

test("adaptive gap fitting follows curved reliable neighborhoods without moving boundaries", () => {
  const trueY = (x) => 30 + 0.018 * (x - 50) ** 2;
  const path = Array.from({ length: 81 }, (_, index) => {
    const x = index + 10;
    const hidden = x > 40 && x < 60;
    return {
      x,
      y: hidden ? trueY(40) : trueY(x),
      observed: !hidden,
      confidence: hidden ? 0.25 : 0.95,
      thickness: hidden ? 0 : 3,
      anchor: x === 40 || x === 60,
    };
  });
  // A single bad but nominally observed neighbor should not dominate the
  // Theil-Sen slope estimate used for the hidden interval.
  path.find((point) => point.x === 34).y += 8;
  const fitted = fitInferredPathGaps(path, {
    rect: { left: 10, top: 0, right: 90, bottom: 80 },
  });
  const middle = fitted.find((point) => point.x === 50);
  assert.ok(Math.abs(middle.y - trueY(50)) < Math.abs(trueY(40) - trueY(50)) * 0.65);
  assert.equal(middle.observed, false);
  assert.equal(middle.inferenceMethod, "adaptive-local-ensemble");
  assert.ok(["linear", "regularized-smooth", "hermite", "quadratic"].includes(middle.inferenceModel));
  assert.ok(Object.keys(middle.inferenceModelWeights).length >= 2);
  assert.ok(Number.isFinite(middle.modelDisagreement));
  assert.ok(Number.isFinite(middle.inferenceUncertainty) && middle.inferenceUncertainty >= 1);
  assert.equal(fitted.find((point) => point.x === 40).y, trueY(40));
  assert.equal(fitted.find((point) => point.x === 60).y, trueY(60));
});

test("adaptive gap fitting reconstructs a peak hidden entirely by a long occlusion", () => {
  const trueY = (x) => 24 - 0.03 * (x - 50) ** 2;
  const path = Array.from({ length: 81 }, (_, index) => {
    const x = index + 10;
    const hidden = x > 35 && x < 65;
    return {
      x,
      y: hidden ? trueY(35) : trueY(x),
      observed: !hidden,
      confidence: hidden ? 0.2 : 0.96,
      thickness: hidden ? 0 : 2.5,
    };
  });
  const linearError = Math.abs(path.find((point) => point.x === 50).y - trueY(50));
  const fitted = fitInferredPathGaps(path, {
    rect: { left: 10, top: 0, right: 90, bottom: 50 },
  });
  const middle = fitted.find((point) => point.x === 50);
  assert.ok(Math.abs(middle.y - trueY(50)) < linearError * 0.45);
  assert.equal(middle.inferenceMethod, "adaptive-local-ensemble");
  assert.ok((middle.inferenceModelWeights.quadratic ?? 0) > 0);
});

test("gap fitting retains a valid Pen route when its smooth model would leave the paint", () => {
  const width = 101, height = 81;
  const trueY = x => 60 - 0.03 * (x - 50) ** 2;
  const path = Array.from({ length: 81 }, (_, index) => {
    const x = index + 10, hidden = x > 35 && x < 65;
    return { x, y: hidden ? trueY(35) : trueY(x), observed: !hidden,
      confidence: hidden ? 0.2 : 0.96, thickness: hidden ? 0 : 2.5 };
  });
  const data = new Uint8Array(width * height);
  for (const p of path) for (let y = Math.floor(p.y); y <= Math.ceil(p.y); y++) data[y * width + p.x] = 1;
  const contract = { width, height, rect: { left: 10, top: 0, right: 90, bottom: 80 },
    inclusionMask: prepareInclusionMask(data, width, height, "strict") };
  const ordinary = fitInferredPathGaps(path, { rect: contract.rect });
  assert.ok(ordinary.find(p => p.x === 50).y > 57, "fixture must exercise a real curved model");
  assert.ok(inclusionPathViolation(ordinary, contract), "the unconstrained fit must actually violate Pen");
  const bounded = fitInferredPathGaps(path, contract);
  assert.equal(inclusionPathViolation(bounded, contract), null);
  assert.deepEqual(bounded, path, "reject the optional fit, not the valid extraction or boundary contract");
});

test("Pen estimate uncertainty follows the scan's uncertain coordinate", () => {
  const calibration = { scale: "linear", point1: 0, point2: 100, value1: 0, value2: 10 };
  for (const traceOrientation of ["horizontal", "vertical"]) {
    const [data] = pathToData([{ x: 50, y: 40, observed: false, penInferred: true,
      inferenceUncertainty: 8, traceOrientation }], calibration, calibration);
    const uncertain = traceOrientation === "vertical" ? data.calibrationXPixelUncertainty : data.calibrationYPixelUncertainty;
    const measured = traceOrientation === "vertical" ? data.calibrationYPixelUncertainty : data.calibrationXPixelUncertainty;
    assert.ok(uncertain >= 8 && measured < 1);
  }
});

test("a guide inside an occlusion remains exact and splits model recovery", () => {
  const trueY = (x) => 18 + 0.006 * (x - 52) ** 2;
  const path = Array.from({ length: 91 }, (_, index) => {
    const x = index + 5;
    const hidden = x > 30 && x < 74;
    const anchor = x === 52;
    return {
      x,
      y: hidden && !anchor ? trueY(30) : trueY(x),
      observed: !hidden || anchor,
      confidence: hidden && !anchor ? 0.2 : 1,
      thickness: hidden && !anchor ? 0 : 3,
      anchor,
    };
  });
  const fitted = fitInferredPathGaps(path, {
    rect: { left: 5, top: 0, right: 95, bottom: 60 },
  });
  const anchor = fitted.find((point) => point.x === 52);
  assert.equal(anchor.y, trueY(52));
  assert.equal(anchor.anchor, true);
  assert.ok(fitted.find((point) => point.x === 45).inferenceMethod === "adaptive-local-ensemble");
  assert.ok(fitted.find((point) => point.x === 60).inferenceMethod === "adaptive-local-ensemble");
  assert.equal(fitted.find((point) => point.x === 45).boundedByGuide, true);
  assert.equal(fitted.find((point) => point.x === 60).boundedByGuide, true);
});

test("occlusion uncertainty grows with distance from observed or guided boundaries", () => {
  const path = Array.from({ length: 101 }, (_, x) => ({
    x,
    y: 20 + x * 0.08,
    observed: x <= 20 || x >= 80,
    confidence: x <= 20 || x >= 80 ? 0.98 : 0.2,
    thickness: x <= 20 || x >= 80 ? 2.5 : 0,
    anchor: x === 20 || x === 80,
  }));
  const fitted = fitInferredPathGaps(path, {
    rect: { left: 0, top: 0, right: 100, bottom: 60 },
  });
  const nearBoundary = fitted.find((point) => point.x === 22);
  const middle = fitted.find((point) => point.x === 50);

  assert.equal(nearBoundary.unsupportedDistance, 2);
  assert.equal(middle.unsupportedDistance, 30);
  assert.ok(middle.inferenceUncertainty > nearBoundary.inferenceUncertainty + 0.5);
  assert.ok(middle.confidence < nearBoundary.confidence);
  assert.equal(middle.boundedByGuide, true);
});

test("a long gap gives the regularized model more influence when support is noisy", () => {
  const makePath = (noiseAmplitude) => Array.from({ length: 101 }, (_, x) => {
    const hidden = x > 30 && x < 70;
    return {
      x,
      y: 20 + x * 0.12 + (hidden ? 0 : noiseAmplitude * Math.sin(x * 1.7)),
      observed: !hidden,
      confidence: hidden ? 0.2 : 0.95,
      thickness: hidden ? 0 : 2.5,
    };
  });
  const cleanMiddle = fitInferredPathGaps(makePath(0)).find((point) => point.x === 50);
  const noisyMiddle = fitInferredPathGaps(makePath(4)).find((point) => point.x === 50);

  assert.ok((noisyMiddle.inferenceModelWeights["regularized-smooth"] ?? 0) > 0.2);
  assert.ok(
    noisyMiddle.inferenceModelWeights["regularized-smooth"]
      > cleanMiddle.inferenceModelWeights["regularized-smooth"] * 10,
  );
  assert.ok(noisyMiddle.inferenceUncertainty > cleanMiddle.inferenceUncertainty + 4);
});

test("local fitting replaces a continuous low-confidence crossing fragment", () => {
  const trueY = (x) => 18 + 0.012 * (x - 45) ** 2;
  const path = Array.from({ length: 71 }, (_, index) => {
    const x = index + 10;
    const crossed = x >= 41 && x <= 49;
    return {
      x,
      y: trueY(x) + (crossed ? 3.5 : 0),
      observed: true,
      confidence: crossed ? 0.32 : 0.95,
      candidateCount: crossed ? 2 : 1,
      thickness: 3,
    };
  });
  const fitted = fitInferredPathGaps(path);
  const middle = fitted.find((point) => point.x === 45);
  assert.ok(Math.abs(middle.y - trueY(45)) < 1);
  assert.equal(middle.imageObserved, true);
  assert.equal(middle.observed, false);
  assert.equal(middle.occlusionInferred, true);
});

test("noisy-line tracing follows rapid experimental fluctuations without switching branches", () => {
  const width = 130;
  const height = 85;
  const rgba = whiteImage(width, height);
  const color = { r: 35, g: 90, b: 205 };
  const expectedY = (x) => 29 + Math.round(4 * Math.sin(x * 1.55) + 2 * Math.sin(x * 0.31));
  for (let x = 5; x <= 124; x += 1) {
    setPixel(rgba, width, x, expectedY(x), color);
    setPixel(rgba, width, x, 57, color);
  }
  const seedX = 44;
  const path = traceCurve({
    rgba,
    width,
    height,
    rect: { left: 5, top: 5, right: 124, bottom: 78 },
    seed: { x: seedX, y: expectedY(seedX) },
    target: color,
    threshold: 5,
    maxJump: 6,
    maxGap: 1,
    targetStyle: "noisy",
  });
  assert.equal(path.at(0).x, 5);
  assert.equal(path.at(-1).x, 124);
  assert.ok(path.every((point) => Math.abs(point.y - expectedY(point.x)) < 0.1));
});

test("traceCurve bridges dashed gaps and labels inferred points", () => {
  const width = 90;
  const height = 50;
  const rgba = whiteImage(width, height);
  const color = { r: 210, g: 35, b: 40 };
  for (let x = 5; x <= 84; x += 1) {
    if (x % 12 < 7) setPixel(rgba, width, x, 25, color);
  }
  const path = traceCurve({
    rgba,
    width,
    height,
    rect: { left: 5, top: 5, right: 84, bottom: 45 },
    seed: { x: 40, y: 25 },
    target: color,
    threshold: 5,
    maxJump: 2,
    maxGap: 7,
  });
  assert.equal(path.at(0).x, 5);
  assert.equal(path.at(-1).x, 84);
  assert.ok(path.some((point) => !point.observed));
  assert.ok(path.every((point) => point.y === 25));
});

test("automatic line-style inference distinguishes solid and dashed strokes", () => {
  const width = 150;
  const height = 40;
  const blue = { r: 20, g: 90, b: 210 };
  const rect = { left: 5, top: 3, right: 144, bottom: 36 };
  const solid = whiteImage(width, height);
  const dashed = whiteImage(width, height);
  for (let x = rect.left; x <= rect.right; x += 1) {
    setPixel(solid, width, x, 20, blue);
    if ((x - rect.left) % 14 < 8) setPixel(dashed, width, x, 20, blue);
  }
  assert.equal(inferLineStyle({
    rgba: solid, width, height, rect, seed: { x: 75, y: 20 }, target: blue, threshold: 5,
  }).style, "line");
  const inferredDash = inferLineStyle({
    rgba: dashed, width, height, rect, seed: { x: 75, y: 20 }, target: blue, threshold: 5,
  });
  assert.equal(inferredDash.style, "dashed");
  assert.ok(inferredDash.confidence >= 0.55);
});

test("traceCurve excludes a legend region and records the bridge as inferred", () => {
  const width = 70;
  const height = 40;
  const rgba = whiteImage(width, height);
  const color = { r: 180, g: 30, b: 40 };
  for (let x = 3; x <= 66; x += 1) setPixel(rgba, width, x, 20, color);
  const path = traceCurve({
    rgba,
    width,
    height,
    rect: { left: 3, top: 3, right: 66, bottom: 36 },
    seed: { x: 15, y: 20 },
    target: color,
    threshold: 10,
    maxJump: 3,
    maxGap: 15,
    exclusions: [{ left: 30, top: 10, right: 40, bottom: 30 }],
  });
  assert.equal(path.at(0).x, 3);
  assert.equal(path.at(-1).x, 66);
  assert.ok(path.filter((point) => point.x >= 30 && point.x <= 40).every((point) => !point.observed));
});

test("an explicit occlusion mask reconnects a continuous curve beyond maxGap", () => {
  const width = 120;
  const height = 60;
  const rgba = whiteImage(width, height);
  const color = { r: 22, g: 146, b: 62 };
  const expectedY = (x) => 18 + Math.round(5 * Math.sin(x / 22));
  for (let x = 5; x <= 114; x += 1) {
    setPixel(rgba, width, x, expectedY(x), color);
    if (x > 75) setPixel(rgba, width, x, expectedY(x) + 18, color);
  }
  // Dragged masks preserve subpixel edges in real projects. The integer
  // candidate columns covered by this mask are x=40 through x=75.
  const exclusion = { left: 39.6, right: 75.7, top: 4, bottom: 54 };
  const path = traceCurve({
    rgba,
    width,
    height,
    rect: { left: 5, top: 4, right: 114, bottom: 54 },
    seed: { x: 20, y: expectedY(20) },
    target: color,
    threshold: 5,
    maxJump: 4,
    maxGap: 5,
    exclusions: [exclusion],
    targetStyle: "line",
  });

  assert.equal(path.at(0).x, 5);
  assert.equal(path.at(-1).x, 114);
  const hidden = path.filter((point) => point.x >= 40 && point.x <= 75);
  assert.ok(hidden.length >= 34);
  assert.ok(hidden.every((point) => point.observed === false && point.occlusionMasked));
  assert.ok(path.some((point) => point.reconnectedAfterOcclusion));
  assert.ok(path.filter((point) => point.x > 75).every((point) => Math.abs(point.y - expectedY(point.x)) < 1));
});

test("an unexplained long blank still stops instead of inventing a continuation", () => {
  const width = 120;
  const height = 60;
  const rgba = whiteImage(width, height);
  const color = { r: 22, g: 146, b: 62 };
  for (let x = 5; x <= 114; x += 1) {
    if (x < 40 || x > 75) setPixel(rgba, width, x, 24, color);
  }
  const path = traceCurve({
    rgba,
    width,
    height,
    rect: { left: 5, top: 4, right: 114, bottom: 54 },
    seed: { x: 20, y: 24 },
    target: color,
    threshold: 5,
    maxJump: 4,
    maxGap: 5,
    targetStyle: "line",
  });

  assert.ok(path.at(-1).x < 45);
  assert.equal(path.some((point) => point.reconnectedAfterOcclusion), false);
});

test("pathToData preserves provenance fields", () => {
  const path = [{ x: 10, y: 90, observed: true, confidence: 0.9 }];
  const xCalibration = { scale: "linear", point1: 10, point2: 110, value1: 0, value2: 5 };
  const yCalibration = { scale: "linear", point1: 90, point2: 10, value1: 0, value2: 2 };
  const [result] = pathToData(path, xCalibration, yCalibration);
  assert.deepEqual(
    { x: result.x, y: result.y, observed: result.observed, confidence: result.confidence },
    path[0],
  );
  assert.equal(result.dataX, 0);
  assert.equal(result.dataY, 0);
  assert.ok(result.dataXUncertainty > 0);
  assert.ok(result.dataYUncertainty > 0);
});

test("resamplePath is uniform in displayed x coordinate and honors log axes", () => {
  const path = [
    { x: 0, y: 100, observed: true, confidence: 1 },
    { x: 100, y: 50, observed: true, confidence: 0.8 },
    { x: 200, y: 0, observed: true, confidence: 1 },
  ];
  const xCalibration = { scale: "log", point1: 0, point2: 200, value1: 0.01, value2: 1 };
  const yCalibration = { scale: "linear", point1: 100, point2: 0, value1: 0, value2: 10 };
  const result = resamplePath(path, xCalibration, yCalibration, 3);
  assert.deepEqual(result.map((point) => Number(point.dataX.toPrecision(8))), [0.01, 0.1, 1]);
  assert.deepEqual(result.map((point) => point.dataY), [0, 5, 10]);
});

test("resamplePixelPath returns the requested number of display points", () => {
  const path = Array.from({ length: 51 }, (_, x) => ({
    x,
    y: 2 * x,
    observed: true,
    confidence: 1,
  }));
  const result = resamplePixelPath(path, 100);
  assert.equal(result.length, 100);
  assert.equal(result[0].x, 0);
  assert.equal(result.at(-1).x, 50);
  assert.ok(result.every((point) => Math.abs(point.y - 2 * point.x) < 1e-9));
});

test("resampling preserves occlusion model provenance and uncertainty", () => {
  const path = [
    { x: 0, y: 10, observed: true, confidence: 0.96 },
    {
      x: 10,
      y: 13,
      observed: false,
      confidence: 0.36,
      occlusionInferred: true,
      inferenceMethod: "adaptive-local-ensemble",
      inferenceModel: "quadratic",
      inferenceModelWeights: { linear: 0.2, hermite: 0.3, quadratic: 0.5 },
      inferenceModelScore: 0.8,
      modelDisagreement: 2,
      fitBlend: 0.8,
      fitSupport: 16,
      unsupportedDistance: 10,
      boundedByGuide: true,
      occlusionMasked: true,
      inferenceUncertainty: 3,
    },
    {
      x: 20,
      y: 13,
      observed: false,
      confidence: 0.34,
      occlusionInferred: true,
      inferenceMethod: "adaptive-local-ensemble",
      inferenceModel: "quadratic",
      inferenceModelWeights: { linear: 0.1, hermite: 0.2, quadratic: 0.7 },
      inferenceModelScore: 0.9,
      modelDisagreement: 4,
      fitBlend: 0.7,
      fitSupport: 16,
      unsupportedDistance: 20,
      boundedByGuide: true,
      occlusionMasked: true,
      inferenceUncertainty: 5,
    },
    { x: 30, y: 10, observed: true, confidence: 0.96 },
  ];
  const result = resamplePixelPath(path, 7);
  const middle = result.find((point) => point.x === 15);
  assert.equal(result[0].observed, true);
  assert.equal(result.at(-1).observed, true);
  assert.equal(middle.occlusionInferred, true);
  assert.equal(middle.inferenceMethod, "adaptive-local-ensemble");
  assert.equal(middle.inferenceModel, "quadratic");
  assert.ok(Math.abs(middle.inferenceModelWeights.quadratic - 0.6) < 1e-9);
  assert.equal(middle.modelDisagreement, 3);
  assert.equal(middle.unsupportedDistance, 15);
  assert.equal(middle.boundedByGuide, true);
  assert.equal(middle.occlusionMasked, true);
  assert.equal(middle.inferenceUncertainty, 4);
});

test("arc-length resampling preserves patterned-gap provenance", () => {
  const path = [
    { x: 0, y: 0, observed: true, confidence: 0.95, traceOrientation: "parametric" },
    {
      x: 10,
      y: 0,
      observed: false,
      imageObserved: false,
      confidence: 0.45,
      patternInferred: true,
      origin: "pattern-gap-model",
      inferenceMethod: "parametric-pattern-gap",
      inferenceModel: "cubic-hermite-pattern",
      inferenceModelScore: 0.82,
      modelDisagreement: 1.2,
      unsupportedDistance: 5,
      inferenceUncertainty: 2.4,
      traceOrientation: "parametric",
    },
    { x: 20, y: 0, observed: true, confidence: 0.95, traceOrientation: "parametric" },
  ];
  const sampled = resamplePixelPathArcLength(path, 5);
  const inferred = sampled.filter((point) => point.patternInferred);
  assert.equal(sampled.length, 5);
  assert.equal(inferred.length, 3);
  assert.ok(inferred.every((point) => (
    point.observed === false
    && point.imageObserved === false
    && point.occlusionInferred !== true
    && point.inferenceMethod === "parametric-pattern-gap"
    && point.inferenceModel === "cubic-hermite-pattern"
    && Number.isFinite(point.inferenceUncertainty)
  )));
});

test("mandatory guide points survive display resampling exactly", () => {
  const rawPath = Array.from({ length: 101 }, (_, x) => ({
    x,
    y: 30 + Math.sin(x / 10),
    observed: true,
    confidence: 1,
  }));
  const guides = [
    { x: 23, y: 41, observed: false, confidence: 0.55 },
    { x: 77, y: 19, observed: true, confidence: 1 },
  ];
  const result = includeMandatoryPoints(resamplePixelPath(rawPath, 12), guides, 12);
  assert.equal(result.length, 12);
  assert.deepEqual(
    result.filter((point) => point.anchor).map((point) => [point.x, point.y, point.origin]),
    [[23, 41, "guide"], [77, 19, "guide"]],
  );
  assert.ok(result.every((point, index) => index === 0 || point.x >= result[index - 1].x));
});

test("mandatory guides can raise an undersized requested sample count", () => {
  const sampled = resamplePixelPath([
    { x: 0, y: 0 },
    { x: 100, y: 100 },
  ], 2);
  const guides = Array.from({ length: 4 }, (_, index) => ({
    x: 20 + index * 20,
    y: 10 + index,
  }));
  const result = includeMandatoryPoints(sampled, guides, 2);
  assert.equal(result.length, 4);
  assert.ok(result.every((point) => point.anchor));
});

test("closed parametric paths are resampled uniformly by arc length without duplicating the seam", () => {
  const path = Array.from({ length: 72 }, (_, index) => {
    const angle = (index / 72) * Math.PI * 2;
    return {
      x: 50 + Math.cos(angle) * 24,
      y: 40 + Math.sin(angle) * 13,
      observed: true,
      confidence: 0.95,
      traceOrientation: "parametric",
      closedPath: true,
      parametricOrder: index,
    };
  });
  const result = resamplePixelPathArcLength(path, 24, { closed: true });
  assert.equal(result.length, 24);
  assert.ok(Math.hypot(result[0].x - result.at(-1).x, result[0].y - result.at(-1).y) > 2);
  assert.ok(new Set(result.map((point) => Math.round(point.x))).size < result.length);
  const lengths = result.map((point, index) => {
    const next = result[(index + 1) % result.length];
    return Math.hypot(next.x - point.x, next.y - point.y);
  });
  assert.ok(Math.max(...lengths) / Math.min(...lengths) < 1.12);
  assert.ok(result.every((point, index) => point.parametricOrder >= index - 1));
});

test("manual guides remain exact after closed-path arc-length resampling", () => {
  const path = Array.from({ length: 80 }, (_, index) => {
    const angle = (index / 80) * Math.PI * 2;
    return {
      x: 60 + Math.cos(angle) * 30,
      y: 60 + Math.sin(angle) * 20,
      parametricOrder: index,
      traceOrientation: "parametric",
      closedPath: true,
    };
  });
  const guides = [
    { x: 60, y: 40, parametricOrder: 20, anchorId: "top" },
    { x: 30, y: 60, parametricOrder: 40, anchorId: "left" },
  ];
  const result = includeMandatoryParametricPoints(
    resamplePixelPathArcLength(path, 18, { closed: true }),
    guides,
    18,
  );
  assert.equal(result.length, 18);
  assert.deepEqual(
    result.filter((point) => point.anchor).map((point) => [point.x, point.y, point.anchorId]),
    [[60, 40, "top"], [30, 60, "left"]],
  );
  assert.ok(result.every((point, index) => point.parametricOrder === index));
});

test("geometry resampling adds points to a steep straight segment", () => {
  const path = Array.from({ length: 1001 }, (_, x) => ({
    x,
    y: x < 420 ? 40 : x <= 520 ? 40 + (x - 420) * 4 : 440,
    observed: true,
    confidence: 1,
  }));
  const uniform = resamplePixelPath(path, 100);
  const geometry = resamplePixelPathGeometry(path, 100);
  const steep = (point) => point.x >= 420 && point.x <= 520;
  assert.equal(geometry.length, 100);
  assert.equal(geometry[0].x, 0);
  assert.equal(geometry.at(-1).x, 1000);
  assert.ok(geometry.filter(steep).length > uniform.filter(steep).length * 2);
  assert.ok(geometry.every((point, index) => index === 0 || point.x > geometry[index - 1].x));
});

test("geometry resampling protects a sharp turn where slope passes through zero", () => {
  const path = Array.from({ length: 1001 }, (_, x) => ({
    x,
    y: Math.abs(x - 500) * 2,
    observed: true,
    confidence: 1,
  }));
  const uniform = resamplePixelPath(path, 100);
  const geometry = resamplePixelPathGeometry(path, 100);
  const nearTurn = (point) => Math.abs(point.x - 500) <= 30;
  assert.ok(geometry.filter(nearTurn).length >= uniform.filter(nearTurn).length);
});

test("adaptive pixel resampling places more points around a sharp peak", () => {
  const path = Array.from({ length: 1001 }, (_, x) => ({
    x,
    y: 200 - 120 * Math.exp(-(((x - 500) / 45) ** 2)),
    observed: true,
    confidence: 1,
  }));
  const uniform = resamplePixelPath(path, 100);
  const adaptive = resamplePixelPathAdaptive(path, 100, { peakDensity: 5, peakWidth: 8 });
  const nearPeak = (point) => Math.abs(point.x - 500) <= 70;
  assert.equal(adaptive.length, 100);
  assert.equal(adaptive[0].x, 0);
  assert.equal(adaptive.at(-1).x, 1000);
  assert.ok(adaptive.filter(nearPeak).length > uniform.filter(nearPeak).length * 1.6);
  assert.ok(adaptive.every((point, index) => index === 0 || point.x > adaptive[index - 1].x));
});

test("roughness resampling concentrates points in a locally noisy interval", () => {
  const path = Array.from({ length: 1001 }, (_, x) => ({
    x,
    y: x >= 430 && x <= 570 ? 80 + 12 * Math.sin((x - 430) * 0.55) : 80,
    observed: true,
    confidence: 1,
  }));
  const uniform = resamplePixelPath(path, 100);
  const roughness = resamplePixelPathRoughness(path, 100, { noiseDensity: 5, noiseWindow: 3 });
  const noisyInterval = (point) => point.x >= 430 && point.x <= 570;
  assert.equal(roughness.length, 100);
  assert.ok(roughness.filter(noisyInterval).length > uniform.filter(noisyInterval).length * 1.8);
  assert.ok(roughness.every((point, index) => index === 0 || point.x > roughness[index - 1].x));
});

test("assessPathQuality flags paths that follow an axis boundary", () => {
  const path = Array.from({ length: 80 }, (_, x) => ({
    x: x + 10,
    y: 5,
    observed: true,
    confidence: 1,
    candidateCount: 1,
  }));
  const quality = assessPathQuality(path, { left: 10, right: 89, top: 5, bottom: 65, width: 80, height: 61 });
  assert.equal(quality.grade, "poor");
  assert.ok(quality.warnings.some((warning) => warning.code === "boundary-following"));
});

test("assessPathQuality reports columns with many same-color candidates", () => {
  const path = Array.from({ length: 80 }, (_, x) => ({
    x: x + 10,
    y: 30,
    observed: true,
    confidence: 0.9,
    candidateCount: 3,
  }));
  const quality = assessPathQuality(path, { left: 10, right: 89, top: 5, bottom: 65, width: 80, height: 61 });
  assert.ok(quality.warnings.some((warning) => warning.code === "many-candidates"));
});

test("assessPathQuality evaluates a vertical trace by height without collapsing repeated x values", () => {
  const path = Array.from({ length: 81 }, (_, index) => ({
    x: 42 + Math.sin(index / 10) * 3,
    y: 10 + index,
    observed: true,
    confidence: 0.96,
    candidateCount: 1,
    traceOrientation: "vertical",
    parametricOrder: index,
  }));
  const quality = assessPathQuality(path, {
    left: 5, right: 95, top: 10, bottom: 90, width: 91, height: 81,
  });
  assert.equal(quality.metrics.traceOrientation, "vertical");
  assert.equal(quality.metrics.spanFraction, 1);
  assert.ok(!quality.warnings.some((warning) => warning.code === "short-span"));
  assert.ok(quality.score >= 90);
});

test("assessPathQuality recognises a complete parametric loop without requiring horizontal span", () => {
  const path = Array.from({ length: 80 }, (_, index) => {
    const angle = (index / 80) * Math.PI * 2;
    return {
      x: 50 + Math.cos(angle) * 18,
      y: 45 + Math.sin(angle) * 24,
      observed: true,
      confidence: 0.95,
      candidateCount: 2,
      traceOrientation: "parametric",
      closedPath: true,
      parametricOrder: index,
    };
  });
  const quality = assessPathQuality(path, {
    left: 0, right: 100, top: 0, bottom: 90, width: 101, height: 91,
  });
  assert.equal(quality.metrics.traceOrientation, "parametric");
  assert.equal(quality.metrics.spanFraction, 1);
  assert.ok(quality.metrics.parametricXSpan < 0.5);
  assert.ok(!quality.warnings.some((warning) => warning.code === "short-span"));
  assert.ok(quality.score >= 90);
});

test("assessPathQuality rejects a short open parametric fragment as complete coverage", () => {
  const fragment = Array.from({ length: 20 }, (_, index) => ({
    x: 100 + index,
    y: 120,
    observed: true,
    confidence: 0.95,
    traceOrientation: "parametric",
    closedPath: false,
  }));
  const report = assessPathQuality(fragment, {
    left: 0,
    top: 0,
    right: 399,
    bottom: 299,
    width: 400,
    height: 300,
  });
  assert.ok(report.metrics.spanFraction < 0.1);
  assert.ok(report.warnings.some((warning) => warning.code === "short-span"));
  assert.notEqual(report.grade, "good");
});

test("assessPathQuality keeps self-intersection routing visible for manual review", () => {
  const path = Array.from({ length: 90 }, (_, index) => {
    const angle = (index / 90) * Math.PI * 2;
    return {
      x: 50 + Math.sin(angle) * 30,
      y: 45 + Math.sin(angle * 2) * 24,
      observed: true,
      confidence: 0.9,
      candidateCount: 2,
      traceOrientation: "parametric",
      closedPath: true,
      topologyReview: true,
      parametricOrder: index,
    };
  });
  const quality = assessPathQuality(path, {
    left: 5, right: 95, top: 5, bottom: 85, width: 91, height: 81,
  });
  assert.equal(quality.metrics.topologyReviewRequired, true);
  assert.equal(quality.grade, "review");
  assert.ok(quality.warnings.some((warning) => warning.code === "topology-review"));
});

test("a weak patterned diagnosis falls back to a clearly better observed path", () => {
  const rect = { left: 0, right: 99, top: 0, bottom: 60, width: 100, height: 61 };
  const patterned = Array.from({ length: 100 }, (_, x) => ({
    x,
    y: 30,
    observed: x % 3 === 0,
    confidence: x % 3 === 0 ? 0.7 : 0.25,
    candidateCount: 1,
  }));
  const ordinary = Array.from({ length: 100 }, (_, x) => ({
    x,
    y: 30,
    observed: true,
    confidence: 0.95,
    candidateCount: 1,
  }));
  assert.equal(preferOrdinaryTraceFallback(patterned, ordinary, rect, { autoConfidence: 0.55 }), true);
  assert.equal(preferOrdinaryTraceFallback(patterned, ordinary, rect, { autoConfidence: 0.9 }), false);
});

test("review regions merge nearby questionable points and rank the strongest interval first", () => {
  const path = Array.from({ length: 24 }, (_, index) => ({
    x: 10 + index * 3,
    y: 30,
    observed: true,
    confidence: 0.95,
    candidateCount: 1,
  }));
  for (const index of [4, 5, 6, 8]) {
    path[index] = {
      ...path[index],
      observed: false,
      confidence: 0.25,
      inferenceUncertainty: 4,
      candidateCount: 5,
    };
  }
  path[18] = { ...path[18], confidence: 0.42, candidateCount: 4 };
  const regions = findPathReviewRegions(path, {
    left: 10, right: 79, top: 0, bottom: 60, width: 70, height: 61,
  });

  assert.equal(regions.length, 2);
  assert.deepEqual(regions[0].pointIndices, [4, 5, 6, 8]);
  assert.equal(regions[0].severity, "poor");
  assert.ok(regions[0].reasons.some((reason) => reason.code === "inferred" && reason.count === 4));
  assert.equal(regions[1].representativeIndex, 18);
});

test("review regions ignore protected guides and user-verified data points", () => {
  const path = [
    { x: 10, y: 20, observed: false, confidence: 0.1, anchor: true },
    { x: 20, y: 20, observed: false, confidence: 0.1, userEdited: true },
    { x: 30, y: 20, observed: false, confidence: 0.1, origin: "manual" },
  ];
  assert.deepEqual(findPathReviewRegions(path, {
    left: 0, right: 40, top: 0, bottom: 40, width: 41, height: 41,
  }), []);
});

test("review regions suppress isolated ordinary interpolation gaps", () => {
  const path = Array.from({ length: 12 }, (_, index) => ({
    x: index * 5,
    y: 20,
    observed: index !== 6,
    confidence: index === 6 ? 0.25 : 0.95,
    candidateCount: 1,
  }));
  assert.deepEqual(findPathReviewRegions(path, {
    left: 0, right: 55, top: 0, bottom: 40, width: 56, height: 41,
  }), []);
});

test("review regions surface isolated high disagreement between occlusion models", () => {
  const path = Array.from({ length: 12 }, (_, index) => ({
    x: index * 5,
    y: 20,
    observed: true,
    confidence: 0.9,
    candidateCount: 1,
    modelDisagreement: index === 6 ? 3 : 0,
  }));
  const regions = findPathReviewRegions(path, {
    left: 0, right: 55, top: 0, bottom: 40, width: 56, height: 41,
  });
  assert.equal(regions.length, 1);
  assert.ok(regions[0].reasons.some((reason) => reason.code === "model-disagreement"));
});

test("active disambiguation prefers a clear competing branch away from existing guides", () => {
  const path = Array.from({ length: 31 }, (_, index) => ({
    x: index * 4,
    y: 30,
    observed: true,
    confidence: index === 3 ? 0.1 : 0.82,
    candidateCount: index >= 10 && index <= 20 ? 2 : 1,
  }));
  path[11].ambiguityAlternatives = [33];
  path[11].ambiguitySeparation = 3;
  path[14].ambiguityAlternatives = [38];
  path[14].ambiguitySeparation = 8;
  path[18].ambiguityAlternatives = [42];
  path[18].ambiguitySeparation = 12;
  const rect = { left: 0, right: 120, top: 0, bottom: 60, width: 121, height: 61 };

  const target = findMostInformativeAmbiguity(path, rect, [{ x: 72, y: 30 }]);

  assert.equal(target.pointIndex, 14);
  assert.deepEqual(target.candidateYs, [30, 38]);
  assert.equal(target.kind, "branch");
});

test("active disambiguation returns no suggestion when guides already cover the split", () => {
  const path = [
    { x: 20, y: 18, ambiguityAlternatives: [26], confidence: 0.7 },
    { x: 24, y: 19, ambiguityAlternatives: [27], confidence: 0.7 },
  ];
  const rect = { left: 0, right: 60, top: 0, bottom: 40, width: 61, height: 41 };
  assert.equal(findMostInformativeAmbiguity(path, rect, [{ x: 22, y: 19 }]), null);
});

test("guided tracing uses a later anchor to select the intended branch", () => {
  const width = 100;
  const height = 70;
  const rgba = whiteImage(width, height);
  const color = { r: 25, g: 25, b: 25 };
  for (let x = 5; x <= 94; x += 1) {
    const upper = Math.round(12 + x * 0.35);
    const lower = Math.round(58 - x * 0.35);
    setPixel(rgba, width, x, upper, color);
    setPixel(rgba, width, x, lower, color);
  }
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 3, right: 94, bottom: 66 },
    anchors: [{ x: 12, y: 16 }, { x: 88, y: 43 }],
    target: color,
    threshold: 5,
    maxJump: 4,
    maxGap: 2,
  });
  assert.equal(path.at(0).x, 5);
  assert.equal(path.at(-1).x, 94);
  assert.ok(Math.abs(path.find((point) => point.x === 88).y - 43) < 0.1);
  assert.ok(path.filter((point) => point.anchor).length >= 2);
});

test("guided tracing does not switch between nearby red and orange curves", () => {
  const width = 120;
  const height = 80;
  const rgba = whiteImage(width, height);
  const red = { r: 217, g: 55, b: 69 };
  const orange = { r: 242, g: 142, b: 43 };
  for (let x = 5; x <= 114; x += 1) {
    const redY = Math.round(58 - x * 0.28);
    const orangeY = Math.round(16 + x * 0.22);
    setPixel(rgba, width, x, redY, red);
    setPixel(rgba, width, x, orangeY, orange);
  }
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 3, right: 114, bottom: 76 },
    anchors: [{ x: 20, y: 52 }, { x: 100, y: 30 }],
    target: red,
    threshold: 18,
    maxJump: 4,
    maxGap: 2,
  });
  assert.ok(path.every((point) => Math.abs(point.y - Math.round(58 - point.x * 0.28)) <= 1));
});

test("same-color competition automatically strengthens only the ambiguous guided segment", () => {
  const width = 240, height = 100;
  const rgba = whiteImage(width, height);
  const red = { r: 220, g: 30, b: 40 };
  for (let x = 5; x <= 234; x += 1) {
    if (x < 112 || x > 188) setPixel(rgba, width, x, 50, red);
    if (x >= 60 && x <= 200 && x % 12 < 7) setPixel(rgba, width, x, 65, red);
  }
  for (const xs of [[50, 210], [10, 50, 210]]) {
    const anchors = xs.map(x => ({ x, y: 50, anchorId: `guide-${x}` }));
    const path = traceCurveThroughAnchors({
      rgba, width, height, rect: { left: 5, top: 5, right: 234, bottom: 94 },
      anchors, target: red, threshold: 5, maxJump: 14, maxGap: 24,
      strictGuideCorridor: false, targetStyle: "line",
    });
    assert.ok(path.every(point => Math.abs(point.y - 50) < 0.1), "a dashed competitor must not replace the hidden solid line");
    assert.ok(path.some(point => point.automaticGuidance), "report the locally enhanced guidance");
    assert.ok(path.filter(point => point.x < 50 || point.x > 210).every(point => !point.automaticGuidance));
    assert.equal(path.find(point => point.x === 150).observed, false, "hidden pixels remain inferred");
    for (const anchor of anchors) assert.equal(path.find(point => point.anchorId === anchor.anchorId)?.y, anchor.y);
  }
});

test("automatic competition guidance does not flatten a fully visible sharp bend", () => {
  const width = 240, height = 100;
  const red = { r: 220, g: 30, b: 40 };
  const expected = x => x < 28 || x > 220 ? 50 : 50 - 32 * Math.sin((x - 28) / 192 * Math.PI);
  for (const shortGap of [false, true]) {
    const rgba = whiteImage(width, height);
    for (let x = 5; x <= 234; x += 1) {
      if (!shortGap || x < 130 || x > 133) setPixel(rgba, width, x, Math.round(expected(x)), red);
      if (x >= 50 && x <= 150) setPixel(rgba, width, x, 62, red);
    }
    const path = traceCurveThroughAnchors({
      rgba, width, height, rect: { left: 5, top: 5, right: 234, bottom: 94 },
      anchors: [10, 28, 220].map(x => ({ x, y: 50 })),
      target: red, threshold: 5, maxJump: 8, maxGap: 12, targetStyle: "line",
    });
    assert.ok(path.every(point => Math.abs(point.y - expected(point.x)) <= 1), "visible curvature must override a poor guide interpolation");
    assert.ok(path.every(point => !point.automaticGuidance));
  }
});

test("distant same-color labels do not activate automatic guidance", () => {
  const width = 160, height = 110;
  const rgba = whiteImage(width, height);
  const red = { r: 220, g: 30, b: 40 };
  for (let x = 5; x <= 154; x += 1) {
    if (x < 70 || x > 76) setPixel(rgba, width, x, 90, red);
    if (x >= 30 && x <= 115) setPixel(rgba, width, x, 10, red);
  }
  const path = traceCurveThroughAnchors({
    rgba, width, height, rect: { left: 5, top: 4, right: 154, bottom: 104 },
    anchors: [10, 60, 145].map(x => ({ x, y: 90 })), target: red,
    threshold: 5, maxJump: 8, maxGap: 12, targetStyle: "line",
  });
  assert.ok(path.every(point => point.y === 90));
  assert.ok(path.every(point => !point.automaticGuidance));
  assert.equal(path.find(point => point.x === 73).observed, false);
});

test("confirmed competition continues across a guide inside a hidden interval, then clears", () => {
  const width = 330, height = 110;
  const rgba = whiteImage(width, height), red = { r: 220, g: 30, b: 40 };
  const expected = x => x <= 210 ? 50 : 50 - 25 * Math.sin((x - 210) / 90 * Math.PI);
  for (let x = 5; x <= 300; x += 1) {
    if (x < 112 || x > 188) setPixel(rgba, width, x, Math.round(expected(x)), red);
    if (x >= 60 && x <= 188 && x % 12 < 7) setPixel(rgba, width, x, 65, red);
  }
  const options = {
    rgba, width, height, rect: { left: 5, top: 5, right: 300, bottom: 104 },
    anchors: [10, 50, 120, 210, 300].map(x => ({ x, y: 50, anchorId: `guide-${x}` })),
    target: red, threshold: 5, maxJump: 14, maxGap: 24, targetStyle: "line",
  };
  const path = traceCurveThroughAnchors(options);
  assert.ok(path.every(point => Math.abs(point.y - expected(point.x)) <= 1));
  assert.ok(path.some(point => point.x > 120 && point.x < 188 && point.automaticGuidance));
  assert.ok(path.filter(point => point.x >= 210).every(point => !point.automaticGuidance),
    "healthy neighboring bends must remain unconstrained");
  assert.deepEqual(traceCurveThroughAnchors({ ...options, anchors: [...options.anchors].reverse() }), path,
    "guide insertion order must not change ordinary-line geometry");
});

test("automatic competitive guidance leaves single-click and noisy tracing unchanged", () => {
  const width = 240, height = 100;
  const rgba = whiteImage(width, height), red = { r: 220, g: 30, b: 40 };
  for (let x = 5; x <= 234; x += 1) {
    if (x < 112 || x > 188) setPixel(rgba, width, x, 50, red);
    if (x >= 60 && x <= 200 && x % 12 < 7) setPixel(rgba, width, x, 65, red);
  }
  const options = { rgba, width, height, rect: { left: 5, top: 5, right: 234, bottom: 94 },
    target: red, threshold: 5, maxJump: 14, maxGap: 24, targetStyle: "line" };
  const seed = { x: 50, y: 50 };
  assert.deepEqual(traceCurveThroughAnchors({ ...options, anchors: [seed] }), traceCurve({ ...options, seed }));
  const noisy = traceCurveThroughAnchors({ ...options, targetStyle: "noisy",
    anchors: [10, 50, 210].map(x => ({ x, y: 50 })) });
  assert.ok(noisy.every(point => !point.automaticGuidance));
  const strict = traceCurveThroughAnchors({ ...options, strictGuideCorridor: true,
    anchors: [10, 50, 210].map(x => ({ x, y: 50 })) });
  assert.ok(strict.every(point => point.y === 50 && !point.automaticGuidance),
    "manual strong guidance retains its own behavior and label");
});

test("two isolated same-color specks do not establish persistent competition", () => {
  const width = 240, height = 100;
  const rgba = whiteImage(width, height), red = { r: 220, g: 30, b: 40 };
  for (let x = 5; x <= 234; x += 1) {
    if (x < 112 || x > 188) setPixel(rgba, width, x, 50, red);
    if (x === 80 || x === 81) setPixel(rgba, width, x, 65, red);
  }
  const path = traceCurveThroughAnchors({
    rgba, width, height, rect: { left: 5, top: 5, right: 234, bottom: 94 },
    anchors: [10, 50, 210].map(x => ({ x, y: 50, anchorId: `guide-${x}` })),
    target: red, threshold: 5, maxJump: 14, maxGap: 24, targetStyle: "line",
  });
  assert.ok(path.every(point => !point.automaticGuidance));
  assert.equal(path.filter(point => point.anchor).length, 3);
});

test("guided tracing keeps a dashed branch instead of switching to a same-color solid branch", () => {
  const width = 130;
  const height = 70;
  const rgba = whiteImage(width, height);
  const red = { r: 220, g: 30, b: 40 };
  for (let x = 5; x <= 124; x += 1) {
    setPixel(rgba, width, x, 20, red);
    if (x % 14 < 7) setPixel(rgba, width, x, 48, red);
  }
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 3, right: 124, bottom: 66 },
    anchors: [{ x: 5, y: 48 }, { x: 45, y: 48 }, { x: 85, y: 48 }, { x: 124, y: 48 }],
    target: red,
    threshold: 5,
    maxJump: 5,
    maxGap: 10,
    strictGuideCorridor: true,
  });
  assert.equal(path.at(0).x, 5);
  assert.equal(path.at(-1).x, 124);
  assert.ok(path.every((point) => Math.abs(point.y - 48) < 0.1));
  assert.ok(path.some((point) => !point.observed));
});

test("dash fingerprint keeps a short-dash curve separate from a nearby same-color long-dash curve", () => {
  const width = 130;
  const height = 65;
  const rgba = whiteImage(width, height);
  const blue = { r: 25, g: 55, b: 225 };
  for (let x = 5; x <= 124; x += 1) {
    if (x % 8 < 3) setPixel(rgba, width, x, 28, blue);
    if (x % 14 < 10) setPixel(rgba, width, x, 33, blue);
  }
  const path = traceCurve({
    rgba,
    width,
    height,
    rect: { left: 5, top: 5, right: 124, bottom: 58 },
    seed: { x: 17, y: 28 },
    target: blue,
    threshold: 5,
    maxJump: 7,
    maxGap: 7,
    targetStyle: "dashed",
  });
  assert.ok(path.at(0).x <= 10);
  assert.ok(path.at(-1).x >= 120);
  assert.ok(path.filter((point) => point.x >= 10 && point.x <= 120)
    .every((point) => Math.abs(point.y - 28) < 0.1));
  assert.ok(path.some((point) => !point.observed));
});

test("dash-dot fingerprint rejects a phase-shifted same-color dashed branch", () => {
  const width = 150;
  const height = 70;
  const rgba = whiteImage(width, height);
  const red = { r: 220, g: 35, b: 45 };
  for (let x = 5; x <= 144; x += 1) {
    const phase = x % 16;
    if (phase < 7 || phase === 10) setPixel(rgba, width, x, 29, red);
    if ((x + 5) % 16 < 7) setPixel(rgba, width, x, 35, red);
  }
  const path = traceCurve({
    rgba,
    width,
    height,
    rect: { left: 5, top: 5, right: 144, bottom: 64 },
    seed: { x: 18, y: 29 },
    target: red,
    threshold: 5,
    maxJump: 8,
    maxGap: 10,
    targetStyle: "dashdot",
  });
  assert.ok(path.filter((point) => point.x >= 12 && point.x <= 138)
    .every((point) => Math.abs(point.y - 29) < 0.1));
  assert.ok(path.some((point) => !point.observed));
});

test("multiple guides automatically preserve dashed-series identity across an exact same-color overlap", () => {
  const width = 145;
  const height = 70;
  const rgba = whiteImage(width, height);
  const black = { r: 20, g: 20, b: 20 };
  for (let x = 5; x <= 139; x += 1) {
    const targetY = x <= 45 ? 20 : x < 82 ? 30 : 40;
    const otherY = x <= 45 ? 40 : x < 82 ? 30 : 20;
    if (x % 8 < 3) setPixel(rgba, width, x, targetY, black);
    if ((x + 2) % 14 < 9) setPixel(rgba, width, x, otherY, black);
  }
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 5, right: 139, bottom: 64 },
    anchors: [
      { x: 18, y: 20 },
      { x: 44, y: 20 },
      { x: 50, y: 30 },
      { x: 78, y: 30 },
      { x: 86, y: 40 },
      { x: 126, y: 40 },
    ],
    target: black,
    threshold: 5,
    maxJump: 8,
    maxGap: 9,
    targetStyle: "dashed",
  });
  assert.ok(Math.abs(path.find((point) => point.x === 30).y - 20) < 0.1);
  assert.ok(Math.abs(path.find((point) => point.x === 64).y - 30) < 0.1);
  assert.ok(Math.abs(path.find((point) => point.x === 105).y - 40) < 0.1);
});

test("automatic patterned guidance follows a curved dashed series without linearising it", () => {
  const width = 180;
  const height = 105;
  const rgba = whiteImage(width, height);
  const purple = { r: 125, g: 70, b: 190 };
  const expectedY = (x) => 52 + 25 * Math.sin((x - 8) / 164 * Math.PI * 2);
  for (let x = 8; x <= 172; x += 1) {
    if ((x - 8) % 11 < 6) setPixel(rgba, width, x, Math.round(expectedY(x)), purple);
  }
  const anchors = [18, 58, 108, 158].map((x) => ({ x, y: expectedY(x), anchorId: `guide-${x}` }));
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 8, top: 8, right: 172, bottom: 96 },
    anchors,
    target: purple,
    threshold: 5,
    maxJump: 7,
    maxGap: 9,
    targetStyle: "dashed",
  });
  for (const anchor of anchors) {
    const retained = path.find((point) => point.anchorId === anchor.anchorId);
    assert.ok(retained, `missing ${anchor.anchorId}`);
    assert.equal(retained.y, anchor.y);
  }
  const central = path.filter((point) => point.x >= anchors[0].x && point.x <= anchors.at(-1).x);
  const rmsError = Math.sqrt(central.reduce((sum, point) => (
    sum + (point.y - expectedY(point.x)) ** 2
  ), 0) / central.length);
  assert.ok(rmsError < 5, `curved patterned path RMSE ${rmsError.toFixed(3)} px`);
  assert.ok(central.filter((point) => point.observed).length / central.length > 0.15);
});

test("an explicit anchor bridges an occlusion longer than maxGap", () => {
  const width = 120;
  const height = 70;
  const rgba = whiteImage(width, height);
  const blue = { r: 30, g: 80, b: 220 };
  for (let x = 5; x <= 114; x += 1) {
    if (x < 38 || x > 86) setPixel(rgba, width, x, 12 + Math.round(x * 0.3), blue);
  }
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 3, right: 114, bottom: 66 },
    anchors: [{ x: 30, y: 21 }, { x: 92, y: 40 }],
    target: blue,
    threshold: 5,
    maxJump: 4,
    maxGap: 8,
    strictGuideCorridor: true,
  });
  assert.equal(path.at(0).x, 5);
  assert.equal(path.at(-1).x, 114);
  assert.ok(path.find((point) => point.x === 60).observed === false);
  assert.ok(Math.abs(path.find((point) => point.x === 60).y - 30) <= 1);
});

test("flexible anchors remain authoritative across a long occlusion", () => {
  const width = 120;
  const height = 70;
  const rgba = whiteImage(width, height);
  const blue = { r: 30, g: 80, b: 220 };
  for (let x = 5; x <= 114; x += 1) {
    if (x < 38 || x > 86) setPixel(rgba, width, x, 12 + Math.round(x * 0.3), blue);
  }
  const anchors = [{ x: 30, y: 21 }, { x: 92, y: 40 }];
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 3, right: 114, bottom: 66 },
    anchors,
    target: blue,
    threshold: 5,
    maxJump: 4,
    maxGap: 8,
    strictGuideCorridor: false,
  });
  assert.deepEqual(
    path.filter((point) => point.anchor).map((point) => point.x),
    anchors.map((point) => point.x),
  );
  assert.ok(Math.abs(path.find((point) => point.x === 92).y - 40) < 0.1);
  assert.equal(path.find((point) => point.x === 60).observed, false);
  assert.ok(Math.abs(path.find((point) => point.x === 60).y - 30) <= 1);
});

test("a guide placed inside an occlusion automatically constrains adjacent segments", () => {
  const width = 110;
  const height = 70;
  const rgba = whiteImage(width, height);
  const blue = { r: 30, g: 80, b: 220 };
  for (let x = 5; x <= 104; x += 1) {
    if (x <= 25 || x >= 75) setPixel(rgba, width, x, 40, blue);
    if (x >= 26 && x <= 74) {
      const coveringBranch = 40 - Math.round(15 * Math.sin(Math.PI * (x - 25) / 50));
      setPixel(rgba, width, x, coveringBranch, blue);
    }
  }
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 4, right: 104, bottom: 64 },
    anchors: [
      { x: 15, y: 40 },
      { x: 50, y: 40, occlusionGuide: true },
      { x: 85, y: 40 },
    ],
    target: blue,
    threshold: 5,
    maxJump: 4,
    maxGap: 6,
    strictGuideCorridor: false,
  });
  const hiddenGuide = path.find((point) => point.x === 50);
  const hiddenMiddle = path.find((point) => point.x === 40);
  assert.equal(hiddenGuide.anchor, true);
  assert.equal(hiddenGuide.observed, false);
  assert.equal(hiddenGuide.y, 40);
  assert.equal(hiddenMiddle.observed, false);
  assert.ok(hiddenMiddle.y > 35, `path was stolen by the covering branch: ${hiddenMiddle.y}`);
});

test("a saved same-color path is avoided while tracing an occluded series", () => {
  const width = 100;
  const height = 65;
  const rgba = whiteImage(width, height);
  const purple = { r: 105, g: 65, b: 175 };
  const savedPath = [];
  for (let x = 5; x <= 94; x += 1) {
    setPixel(rgba, width, x, 20, purple);
    savedPath.push({ x, y: 20 });
    if (x <= 35 || x >= 74) setPixel(rgba, width, x, 43, purple);
  }
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 4, right: 94, bottom: 60 },
    anchors: [{ x: 20, y: 43 }, { x: 82, y: 43 }],
    target: purple,
    threshold: 5,
    maxJump: 4,
    maxGap: 8,
    avoidPaths: [savedPath],
  });
  assert.ok(path.filter((point) => point.x >= 40 && point.x <= 70)
    .every((point) => Math.abs(point.y - 43) < 0.1 && !point.observed));
  assert.ok(path.every((point) => Math.abs(point.y - 20) > 5));
});

test("same-color avoidance keeps a genuine crossing observable", () => {
  const width = 100;
  const height = 60;
  const rgba = whiteImage(width, height);
  const purple = { r: 105, g: 65, b: 175 };
  const savedPath = [];
  for (let x = 5; x <= 94; x += 1) {
    setPixel(rgba, width, x, 30, purple);
    savedPath.push({ x, y: 30 });
    setPixel(rgba, width, x, Math.round(10 + x * 0.4), purple);
  }
  const path = traceCurveThroughAnchors({
    rgba,
    width,
    height,
    rect: { left: 5, top: 3, right: 94, bottom: 55 },
    anchors: [{ x: 10, y: 14 }, { x: 90, y: 46 }],
    target: purple,
    threshold: 5,
    maxJump: 4,
    maxGap: 6,
    avoidPaths: [savedPath],
  });
  const crossing = path.find((point) => point.x === 50);
  assert.ok(Math.abs(crossing.y - 30) <= 1);
  assert.equal(crossing.observed, true);
  assert.equal(crossing.sharedWithSavedCurve, true);
  assert.ok(Math.abs(path.find((point) => point.x === 80).y - 42) <= 1);
});

test("marker extraction separates compact dots from same-color dashed line segments", () => {
  const width = 110;
  const height = 70;
  const rgba = whiteImage(width, height);
  const red = { r: 220, g: 30, b: 40 };
  for (let x = 5; x <= 104; x += 1) {
    if (x % 16 < 9) setPixel(rgba, width, x, 18, red);
  }
  for (const centerX of [20, 50, 80]) {
    for (let y = 43; y <= 47; y += 1) {
      for (let x = centerX - 2; x <= centerX + 2; x += 1) setPixel(rgba, width, x, y, red);
    }
  }
  const markers = extractMarkerCenters({
    rgba,
    width,
    height,
    rect: { left: 5, top: 3, right: 104, bottom: 66 },
    target: red,
    threshold: 5,
    anchors: [
      { x: 20, y: 45, anchorId: "marker-guide-1" },
      { x: 50, y: 45, anchorId: "marker-guide-2" },
      { x: 80, y: 45, anchorId: "marker-guide-3" },
    ],
    strictGuideCorridor: true,
  });
  assert.deepEqual(markers.map((point) => Math.round(point.x)), [20, 50, 80]);
  assert.ok(markers.every((point) => Math.abs(point.y - 45) < 0.1 && point.marker));
  assert.deepEqual(
    markers.filter((point) => point.anchor).map((point) => point.anchorId),
    ["marker-guide-1", "marker-guide-2", "marker-guide-3"],
  );
});

test("marker extraction finds filled dots that are attached to a same-color solid curve", () => {
  const width = 140;
  const height = 78;
  const rgba = whiteImage(width, height);
  const black = { r: 8, g: 8, b: 8 };
  const centers = [18, 36, 54, 72, 90, 108, 126];
  for (let x = 5; x <= 134; x += 1) setPixel(rgba, width, x, 43, black);
  for (const centerX of centers) {
    for (let offsetY = -3; offsetY <= 3; offsetY += 1) {
      for (let offsetX = -3; offsetX <= 3; offsetX += 1) {
        if (offsetX ** 2 + offsetY ** 2 <= 10) {
          setPixel(rgba, width, centerX + offsetX, 43 + offsetY, black);
        }
      }
    }
  }
  const markers = extractMarkerCenters({
    rgba,
    width,
    height,
    rect: { left: 5, top: 5, right: 134, bottom: 72 },
    target: black,
    threshold: 5,
    anchors: [{ x: 10, y: 43 }, { x: 130, y: 43 }],
    strictGuideCorridor: true,
  });
  assert.deepEqual(markers.map((point) => Math.round(point.x)), centers);
  assert.ok(markers.every((point) => Math.abs(point.y - 43) <= 0.25 && point.marker));
  assert.ok(markers.every((point) => point.attachedMarker));
});

test("marker extraction does not turn an ordinary thick solid curve into markers", () => {
  const width = 140;
  const height = 78;
  const rgba = whiteImage(width, height);
  const black = { r: 8, g: 8, b: 8 };
  for (let x = 5; x <= 134; x += 1) {
    for (let offsetY = -1; offsetY <= 1; offsetY += 1) setPixel(rgba, width, x, 43 + offsetY, black);
  }
  const markers = extractMarkerCenters({
    rgba,
    width,
    height,
    rect: { left: 5, top: 5, right: 134, bottom: 72 },
    target: black,
    threshold: 5,
    anchors: [{ x: 10, y: 43 }, { x: 130, y: 43 }],
    strictGuideCorridor: true,
  });
  assert.deepEqual(markers, []);
});

test("one-click marker inference recognizes a repeated series and removes compact clutter", () => {
  const width = 180;
  const height = 105;
  const rgba = whiteImage(width, height);
  const black = { r: 8, g: 8, b: 8 };
  const truth = Array.from({ length: 9 }, (_, index) => ({
    x: 22 + index * 17,
    y: 74 - index * 4 + 5 * Math.sin(index * 0.7),
  }));
  for (const point of truth) {
    for (let offsetY = -4; offsetY <= 4; offsetY += 1) {
      for (let offsetX = -4; offsetX <= 4; offsetX += 1) {
        if (offsetX ** 2 + offsetY ** 2 <= 14) {
          setPixel(rgba, width, Math.round(point.x + offsetX), Math.round(point.y + offsetY), black);
        }
      }
    }
  }
  for (const point of [{ x: 45, y: 18 }, { x: 92, y: 90 }, { x: 150, y: 22 }]) {
    for (let offsetY = -2; offsetY <= 2; offsetY += 1) {
      for (let offsetX = -2; offsetX <= 2; offsetX += 1) {
        setPixel(rgba, width, point.x + offsetX, point.y + offsetY, black);
      }
    }
  }
  const inference = inferMarkerSeries({
    rgba,
    width,
    height,
    rect: { left: 6, top: 6, right: 173, bottom: 98, width: 168, height: 93 },
    seed: truth[2],
    target: black,
    threshold: 5,
  });
  assert.equal(inference.detected, true, JSON.stringify(inference));
  assert.ok(inference.confidence >= 0.78);
  assert.equal(inference.markers.length, truth.length);
  assert.ok(inference.markers.every((point, index) => (
    Math.hypot(point.x - truth[index].x, point.y - truth[index].y) <= 1
  )));
});

test("one-click marker inference leaves an ordinary thick curve in line mode", () => {
  const width = 150;
  const height = 82;
  const rgba = whiteImage(width, height);
  const blue = { r: 20, g: 90, b: 210 };
  for (let x = 8; x <= 142; x += 1) {
    const y = Math.round(42 - 15 * Math.sin(x / 25));
    for (let offset = -2; offset <= 2; offset += 1) setPixel(rgba, width, x, y + offset, blue);
  }
  const inference = inferMarkerSeries({
    rgba,
    width,
    height,
    rect: { left: 6, top: 5, right: 144, bottom: 76, width: 139, height: 72 },
    seed: { x: 65, y: Math.round(42 - 15 * Math.sin(65 / 25)) },
    target: blue,
    threshold: 5,
  });
  assert.equal(inference.detected, false);
  assert.deepEqual(inference.markers, []);
});

test("isolated circle inference accepts irregular sampling without joining a remote legend", () => {
  const width = 280, height = 180, rgba = whiteImage(width, height);
  const target = { r: 255, g: 165, b: 0 };
  const truth = [20, 30, 45, 65, 90, 120, 150, 185, 220, 255].map(x => ({ x, y: 160 - x * 0.38 }));
  for (const p of [...truth, { x: 150, y: 18 }]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      if (dx * dx + dy * dy <= 16) setPixel(rgba, width, Math.round(p.x + dx), Math.round(p.y + dy), target);
    }
  }
  // Small same-colour fragments must not shrink the clicked marker's size.
  for (let x = 35; x < 235; x += 12) for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) {
    setPixel(rgba, width, x + dx, 24 + dy, target);
  }
  for (const seed of [truth[5], truth[8]]) {
    const inferred = inferMarkerSeries({ rgba, width, height, target, threshold: 5,
      rect: { left: 5, top: 5, right: 274, bottom: 174, width: 270, height: 170 }, seed });
    assert.equal(inferred.detected, true, JSON.stringify(inferred));
    assert.equal(inferred.markers.length, truth.length);
    assert.ok(inferred.markers.every((point, index) => Math.hypot(point.x - truth[index].x, point.y - truth[index].y) < 0.6));
  }
});

test("circle inference does not auto-select a broad scattered cloud", () => {
  const width = 260, height = 180, rgba = whiteImage(width, height);
  const target = { r: 30, g: 100, b: 210 };
  const truth = [130, 35, 125, 45, 135, 40, 120, 30, 140, 50, 125].map((y, index) => ({ x: 20 + index * 21, y }));
  for (const p of truth) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    if (dx * dx + dy * dy <= 16) setPixel(rgba, width, p.x + dx, p.y + dy, target);
  }
  const inferred = inferMarkerSeries({ rgba, width, height, target, threshold: 5,
    rect: { left: 5, top: 5, right: 254, bottom: 174, width: 250, height: 170 }, seed: truth[4] });
  assert.equal(inferred.detected, false, JSON.stringify(inferred));
});

test("compact marker inference rejects a nearby same-sized dot on a second branch", () => {
  const width = 280, height = 180, rgba = whiteImage(width, height), target = { r: 255, g: 165, b: 0 };
  const truth = [20, 30, 45, 65, 90, 120, 150, 185, 220, 255].map(x => ({ x, y: 145 - x * 0.38 }));
  for (const p of [...truth, { x: 150, y: 18 }]) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    if (dx * dx + dy * dy <= 16) setPixel(rgba, width, Math.round(p.x + dx), Math.round(p.y + dy), target);
  }
  const inferred = inferMarkerSeries({ rgba, width, height, target, threshold: 5,
    rect: { left: 5, top: 5, right: 274, bottom: 174, width: 270, height: 170 }, seed: truth[5] });
  assert.equal(inferred.detected, false, JSON.stringify(inferred));
  assert.deepEqual(inferred.markers, []);
});

test("clear thin-line classification uses the local core gate, including steep slopes", () => {
  const width = 150, height = 120;
  for (const steep of [false, true]) {
    const rgba = whiteImage(width, height), target = { r: 20, g: 90, b: 210 };
    const seed = { x: 70, y: 55 };
    drawLine(rgba, width, height, steep ? { x: 60, y: 10 } : { x: 10, y: 45 },
      steep ? { x: 80, y: 100 } : { x: 130, y: 65 }, target, 1);
    const inferred = inferMarkerSeries({ rgba, width, height, target, seed, threshold: 5,
      rect: { left: 4, top: 4, right: 145, bottom: 115, width: 142, height: 112 } });
    assert.equal(inferred.detected, false);
    assert.equal(inferred.reason, "thin-continuous-stroke");
    assert.ok(inferred.evidence.coreFill <= 0.6);
  }
});

test("colour discovery finds persistent curves but ignores short legend swatches", () => {
  const width = 240;
  const height = 150;
  const rgba = whiteImage(width, height);
  const plotRect = { left: 12, top: 10, right: 228, bottom: 138, width: 217, height: 129 };
  const blue = { r: 30, g: 105, b: 205 };
  const red = { r: 215, g: 55, b: 45 };
  const green = { r: 35, g: 155, b: 70 };
  for (let x = 18; x <= 222; x += 1) {
    const progress = (x - 18) / 204;
    const blueY = Math.round(105 - 48 * progress + 6 * Math.sin(x / 19));
    const redY = Math.round(40 + 42 * progress + 5 * Math.cos(x / 23));
    for (let offset = -1; offset <= 1; offset += 1) {
      setPixel(rgba, width, x, blueY + offset, blue);
      setPixel(rgba, width, x, redY + offset, red);
    }
  }
  // A coloured legend sample has plenty of pixels locally, but not enough
  // horizontal persistence to become a curve suggestion.
  for (let y = 24; y <= 31; y += 1) {
    for (let x = 174; x <= 198; x += 1) setPixel(rgba, width, x, y, green);
  }
  const candidates = discoverColoredSeries({ rgba, width, height, plotRect });
  assert.equal(candidates.length, 2, JSON.stringify(candidates));
  assert.ok(candidates.every((candidate) => candidate.confidence >= 0.72));
  assert.ok(candidates.every((candidate) => candidate.horizontalSpan > 0.9));
  assert.ok(candidates.every((candidate) => candidate.seed.x > 12 && candidate.seed.x < 228));
  const colors = candidates.map((candidate) => candidate.color);
  assert.ok(colors.some((color) => compositedColorDistance(color.r, color.g, color.b, blue) < 45));
  assert.ok(colors.some((color) => compositedColorDistance(color.r, color.g, color.b, red) < 45));
  assert.ok(colors.every((color) => compositedColorDistance(color.r, color.g, color.b, green) > 45));
});

test("colour discovery excludes grayscale axes and respects accepted masks", () => {
  const width = 180;
  const height = 120;
  const rgba = whiteImage(width, height);
  const plotRect = { left: 10, top: 8, right: 170, bottom: 110, width: 161, height: 103 };
  const black = { r: 8, g: 8, b: 8 };
  const purple = { r: 135, g: 55, b: 185 };
  drawLine(rgba, width, height, { x: 10, y: 8 }, { x: 170, y: 8 }, black, 2);
  drawLine(rgba, width, height, { x: 10, y: 110 }, { x: 170, y: 110 }, black, 2);
  drawLine(rgba, width, height, { x: 14, y: 94 }, { x: 166, y: 30 }, purple, 2);
  const candidates = discoverColoredSeries({ rgba, width, height, plotRect });
  assert.equal(candidates.length, 1);
  assert.ok(compositedColorDistance(
    candidates[0].color.r,
    candidates[0].color.g,
    candidates[0].color.b,
    purple,
  ) < 45);
  assert.deepEqual(discoverColoredSeries({
    rgba,
    width,
    height,
    plotRect,
    exclusions: [{ left: 10, top: 8, right: 170, bottom: 110 }],
  }), []);
});

test("detectPlotRect finds a dark rectangular frame", () => {
  const width = 160;
  const height = 110;
  const rgba = whiteImage(width, height);
  const black = { r: 10, g: 10, b: 10 };
  for (let x = 22; x <= 142; x += 1) {
    setPixel(rgba, width, x, 18, black);
    setPixel(rgba, width, x, 92, black);
  }
  for (let y = 18; y <= 92; y += 1) {
    setPixel(rgba, width, 22, y, black);
    setPixel(rgba, width, 142, y, black);
  }
  const rect = detectPlotRect(rgba, width, height);
  assert.deepEqual(
    { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    { left: 22, right: 142, top: 18, bottom: 92 },
  );
  assert.deepEqual(rect.edgeThickness, { top: 1, bottom: 1, left: 1, right: 1 });
  assert.ok(rect.confidence > 0.9);
});

test("detectPlotRect expands a thick frame to its outermost ink edges", () => {
  const width = 180;
  const height = 130;
  const rgba = whiteImage(width, height);
  const black = { r: 12, g: 12, b: 12 };
  for (let y = 16; y <= 20; y += 1) {
    for (let x = 24; x <= 154; x += 1) setPixel(rgba, width, x, y, black);
  }
  for (let y = 101; y <= 106; y += 1) {
    for (let x = 24; x <= 154; x += 1) setPixel(rgba, width, x, y, black);
  }
  for (let x = 24; x <= 28; x += 1) {
    for (let y = 16; y <= 106; y += 1) setPixel(rgba, width, x, y, black);
  }
  for (let x = 149; x <= 154; x += 1) {
    for (let y = 16; y <= 106; y += 1) setPixel(rgba, width, x, y, black);
  }
  const rect = detectPlotRect(rgba, width, height);
  assert.deepEqual(
    { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    { left: 24, right: 154, top: 16, bottom: 106 },
  );
  assert.deepEqual(rect.edgeThickness, { top: 5, bottom: 6, left: 5, right: 6 });
});

test("detectPlotRect keeps outer frame edges inside the image", () => {
  const width = 120;
  const height = 90;
  const rgba = whiteImage(width, height);
  const black = { r: 8, g: 8, b: 8 };
  for (let y = 0; y <= 2; y += 1) {
    for (let x = 0; x < width; x += 1) setPixel(rgba, width, x, y, black);
  }
  for (let y = height - 3; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) setPixel(rgba, width, x, y, black);
  }
  for (let x = 0; x <= 2; x += 1) {
    for (let y = 0; y < height; y += 1) setPixel(rgba, width, x, y, black);
  }
  for (let x = width - 3; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) setPixel(rgba, width, x, y, black);
  }
  const rect = detectPlotRect(rgba, width, height);
  assert.deepEqual(
    { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    { left: 0, right: width - 1, top: 0, bottom: height - 1 },
  );
});

test("detectPlotRect ignores a screenshot border when an inset axes frame exists", () => {
  const width = 180;
  const height = 128;
  const rgba = whiteImage(width, height);
  const black = { r: 8, g: 8, b: 8 };
  drawLine(rgba, width, height, { x: 0, y: 0 }, { x: width - 1, y: 0 }, black);
  drawLine(rgba, width, height, { x: 0, y: height - 1 }, { x: width - 1, y: height - 1 }, black);
  drawLine(rgba, width, height, { x: 0, y: 0 }, { x: 0, y: height - 1 }, black);
  drawLine(rgba, width, height, { x: width - 1, y: 0 }, { x: width - 1, y: height - 1 }, black);
  const expected = { left: 18, top: 14, right: 164, bottom: 108 };
  drawLine(rgba, width, height, { x: expected.left, y: expected.top }, { x: expected.right, y: expected.top }, black);
  drawLine(rgba, width, height, { x: expected.left, y: expected.bottom }, { x: expected.right, y: expected.bottom }, black);
  drawLine(rgba, width, height, { x: expected.left, y: expected.top }, { x: expected.left, y: expected.bottom }, black);
  drawLine(rgba, width, height, { x: expected.right, y: expected.top }, { x: expected.right, y: expected.bottom }, black);

  const rect = detectPlotRect(rgba, width, height);
  assert.deepEqual(
    { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    expected,
  );
  assert.ok(rect.confidence > 0.9);
});

test("a bold reference crossed by a coloured curve is not a shared panel edge", () => {
  const width = 320, height = 260;
  const image = crossing => {
    const rgba = whiteImage(width, height);
    const line = (x1,y1,x2,y2,color,thickness=1) =>
      drawLine(rgba,width,height,{x:x1,y:y1},{x:x2,y:y2},color,thickness);
    for (const y of [18,222]) line(35,y,290,y);
    for (const x of [35,290]) line(x,18,x,222);
    if (crossing) line(66,20,69,196,{r:40,g:150,b:50},3);
    line(35,112,290,112,undefined,5);
    return detectPlotRect(rgba,width,height);
  };
  const plot = image(true);
  assert.deepEqual([plot.left,plot.top,plot.right,plot.bottom],[35,18,290,222]);
  // With the same geometry but no crossing ink, retain separate panels.
  assert.ok(image(false).height < 150);
});

test("interference-mask suggestions find a boxed legend without applying it", () => {
  const width = 240;
  const height = 170;
  const rgba = whiteImage(width, height);
  const plotRect = { left: 18, top: 14, right: 222, bottom: 152, width: 205, height: 139 };
  drawLine(rgba, width, height, { x: 18, y: 14 }, { x: 222, y: 14 });
  drawLine(rgba, width, height, { x: 18, y: 152 }, { x: 222, y: 152 });
  drawLine(rgba, width, height, { x: 18, y: 14 }, { x: 18, y: 152 });
  drawLine(rgba, width, height, { x: 222, y: 14 }, { x: 222, y: 152 });
  drawLine(rgba, width, height, { x: 20, y: 130 }, { x: 220, y: 72 }, { r: 20, g: 120, b: 45 }, 2);
  const legend = { left: 142, top: 25, right: 212, bottom: 80 };
  drawLine(rgba, width, height, { x: legend.left, y: legend.top }, { x: legend.right, y: legend.top });
  drawLine(rgba, width, height, { x: legend.left, y: legend.bottom }, { x: legend.right, y: legend.bottom });
  drawLine(rgba, width, height, { x: legend.left, y: legend.top }, { x: legend.left, y: legend.bottom });
  drawLine(rgba, width, height, { x: legend.right, y: legend.top }, { x: legend.right, y: legend.bottom });
  for (const y of [37, 52, 67]) {
    drawLine(rgba, width, height, { x: 148, y }, { x: 160, y }, { r: 40, g: 70, b: 180 }, 2);
    for (let glyph = 0; glyph < 5; glyph += 1) {
      drawLine(rgba, width, height, { x: 166 + glyph * 7, y: y - 3 }, { x: 169 + glyph * 7, y: y + 3 });
    }
  }
  const suggestions = suggestInterferenceMasks({ rgba, width, height, plotRect });
  assert.ok(suggestions.length >= 1);
  const candidate = suggestions[0];
  assert.equal(candidate.kind, "legend");
  assert.ok(candidate.left <= legend.left && candidate.right >= legend.right);
  assert.ok(candidate.top <= legend.top && candidate.bottom >= legend.bottom);
  assert.ok(candidate.confidence >= 0.7);
});

test("interference-mask suggestions remain empty for an ordinary clean curve", () => {
  const width = 180;
  const height = 120;
  const rgba = whiteImage(width, height);
  const plotRect = { left: 12, top: 10, right: 168, bottom: 108, width: 157, height: 99 };
  drawLine(rgba, width, height, { x: 12, y: 10 }, { x: 168, y: 10 });
  drawLine(rgba, width, height, { x: 12, y: 108 }, { x: 168, y: 108 });
  drawLine(rgba, width, height, { x: 12, y: 10 }, { x: 12, y: 108 });
  drawLine(rgba, width, height, { x: 168, y: 10 }, { x: 168, y: 108 });
  drawLine(rgba, width, height, { x: 14, y: 92 }, { x: 166, y: 28 }, { r: 35, g: 110, b: 210 }, 2);
  assert.deepEqual(suggestInterferenceMasks({ rgba, width, height, plotRect }), []);
});


test("rotation angle helpers preserve quarter turns and split fine adjustment", () => {
  assert.equal(normalizeRotationDegrees(360), 0);
  assert.equal(normalizeRotationDegrees(180), -180);
  assert.deepEqual(splitRotationDegrees(90), { quarterTurns: 1, fineDegrees: 0 });
  assert.deepEqual(splitRotationDegrees(-135), { quarterTurns: 3, fineDegrees: -45 });
  assert.equal(composeRotationDegrees({ quarterTurns: 1, fineDegrees: 2.5 }), 92.5);
});

test("rotation bounds swap dimensions for exact quarter turns and expand fine angles", () => {
  assert.deepEqual(rotatedCanvasBounds(100, 50, 0), { width: 100, height: 50 });
  assert.deepEqual(rotatedCanvasBounds(100, 50, 90), { width: 50, height: 100 });
  const diagonal = rotatedCanvasBounds(100, 50, 15);
  assert.ok(diagonal.width > 100);
  assert.ok(diagonal.height > 50);
});

test("quarter-turn RGBA rotation maps pixels clockwise and is reversible", () => {
  const rgba = new Uint8ClampedArray([
    1, 0, 0, 255, 2, 0, 0, 255,
    3, 0, 0, 255, 4, 0, 0, 255,
    5, 0, 0, 255, 6, 0, 0, 255,
  ]);
  const clockwise = rotateImageDataQuarterTurn(rgba, 2, 3, 1);
  assert.equal(clockwise.width, 3);
  assert.equal(clockwise.height, 2);
  assert.deepEqual([...clockwise.rgba.filter((_, index) => index % 4 === 0)], [5, 3, 1, 6, 4, 2]);
  const roundTrip = rotateImageDataQuarterTurn(clockwise.rgba, clockwise.width, clockwise.height, 3);
  assert.deepEqual([...roundTrip.rgba], [...rgba]);
});

test("two-point alignment returns the correction needed for horizontal or vertical reference", () => {
  assert.equal(normalizeLineAngleDegrees(180), 0);
  assert.ok(Math.abs(alignmentCorrectionDegrees({ x: 0, y: 0 }, { x: 100, y: 3.4907 }, "horizontal") + 2) < 0.01);
  assert.ok(Math.abs(alignmentCorrectionDegrees({ x: 0, y: 100 }, { x: 0, y: 0 }, "vertical")) < 1e-9);
  assert.equal(alignmentCorrectionDegrees({ x: 4, y: 4 }, { x: 4, y: 4 }, "horizontal"), null);
});

test("image fingerprints are deterministic and react to raster changes", () => {
  const first = {
    width: 2,
    height: 1,
    data: new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255]),
  };
  const same = {
    ...first,
    data: new Uint8ClampedArray(first.data),
  };
  const changed = {
    ...first,
    data: new Uint8ClampedArray([10, 20, 31, 255, 40, 50, 60, 255]),
  };
  assert.equal(fingerprintImageData(first), fingerprintImageData(same));
  assert.notEqual(fingerprintImageData(first), fingerprintImageData(changed));
  assert.equal(fingerprintImageData(null), null);
});

test("edit sessions undo, redo, and restore an autosaved draft", () => {
  const stored = new Map();
  const storage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
    removeItem: (key) => stored.delete(key),
  };
  let value = 0;
  const session = createEditSession({
    capture: () => ({ value }),
    restore: (snapshot) => {
      value = snapshot.value;
      return true;
    },
    storageKey: () => "test-draft",
    storage,
    setTimer: null,
  });

  session.reset();
  value = 1;
  assert.equal(session.commit("设为 1"), true);
  assert.equal(session.historyStatus().canUndo, true);
  assert.deepEqual(session.navigate("undo"), { direction: "undo", label: "设为 1" });
  assert.equal(value, 0);
  assert.equal(session.historyStatus().canRedo, true);
  assert.deepEqual(session.navigate("redo"), { direction: "redo", label: "设为 1" });
  assert.equal(value, 1);

  value = 7;
  assert.equal(session.saveNow(), true);
  value = 0;
  assert.equal(session.restoreDraft(), true);
  assert.equal(value, 7);
  assert.deepEqual(session.historyStatus(), {
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
  });
  assert.equal(session.clearDraft(), true);
  assert.equal(stored.has("test-draft"), false);
  value = 0;
  assert.equal(session.restoreDraft(), false);
});

test("draft discovery is read-only and fresh baselines preserve the old draft", () => {
  const original = JSON.stringify({ savedAt: "2026-09-07", snapshot: { value: 42 } });
  let stored = original;
  let value = 0;
  const session = createEditSession({
    capture: () => ({ value }),
    restore: (snapshot) => { value = snapshot.value; return true; },
    storageKey: () => "draft",
    storage: { getItem: () => stored, setItem: () => assert.fail("fresh startup must not save") },
  });
  session.reset();
  assert.equal(session.readDraft().snapshot.value, 42);
  assert.equal(value, 0);
  value = 1; // An automatically detected frame becomes the initial baseline.
  session.reset();
  assert.equal(session.flushPendingSave(), false);
  assert.equal(stored, original);
  assert.equal(session.historyStatus().canUndo, false);
  assert.equal(session.restoreDraft(), true);
  assert.equal(value, 42);
  assert.equal(stored, original);
  for (stored of ["not JSON", "null", '{}', '{"snapshot":false}']) {
    assert.equal(session.readDraft(), null);
    assert.equal(session.restoreDraft(), false);
    assert.equal(value, 42);
  }
});

test("pending edits flush to the old image before switching and reset cancels stale timers", () => {
  const drafts = new Map();
  const timers = new Map();
  let timerId = 0;
  let key = "image-one";
  let value = 0;
  const session = createEditSession({
    capture: () => ({ value }),
    restore: (snapshot) => { value = snapshot.value; return true; },
    storageKey: () => key,
    storage: { getItem: (k) => drafts.get(k), setItem: (k, v) => drafts.set(k, v) },
    setTimer: (callback) => { timers.set(++timerId, callback); return timerId; },
    clearTimer: (id) => timers.delete(id),
  });
  session.reset();
  value = 3;
  session.commit("edit image one");
  assert.equal(session.flushPendingSave(), true);
  assert.equal(timers.size, 0);
  assert.equal(JSON.parse(drafts.get(key)).snapshot.value, 3);
  key = "image-two";
  value = 0;
  session.reset();
  assert.equal(session.flushPendingSave(), false);
  assert.equal(drafts.has(key), false);
  value = 7;
  session.commit("edit image two");
  assert.equal(timers.size, 1);
  session.reset();
  assert.equal(timers.size, 0);
  assert.equal(drafts.has(key), false);
});

test("inaccessible draft storage does not prevent a fresh session", () => {
  const session = createEditSession({
    capture: () => ({ value: 0 }),
    restore: () => assert.fail("no draft to restore"),
    storageKey: () => "draft",
    storage: { getItem: () => { throw new Error("storage denied"); } },
  });
  session.reset();
  assert.equal(session.readDraft(), null);
  assert.equal(session.restoreDraft(), false);
  assert.equal(session.flushPendingSave(), false);
});

test("edit sessions can absorb asynchronous derived results into the current undo step", () => {
  let value = { guide: 0, path: 0 };
  const session = createEditSession({
    capture: () => structuredClone(value),
    restore: (snapshot) => {
      value = structuredClone(snapshot);
      return true;
    },
    storageKey: () => null,
    storage: null,
    setTimer: null,
  });
  session.reset();
  value.guide = 1;
  assert.equal(session.commit("移动引导点"), true);
  value.path = 42;
  assert.equal(session.refreshCurrent(), true);
  assert.deepEqual(session.navigate("undo"), { direction: "undo", label: "移动引导点" });
  assert.deepEqual(value, { guide: 0, path: 0 });
  assert.deepEqual(session.navigate("redo"), { direction: "redo", label: "移动引导点" });
  assert.deepEqual(value, { guide: 1, path: 42 });
});

test("skew estimation recovers a rotated rectangular frame", () => {
  const width = 320;
  const height = 220;
  const rgba = whiteImage(width, height);
  const angle = 3;
  const tangent = Math.tan(angle * Math.PI / 180);
  drawLine(rgba, width, height, { x: 40, y: 45 }, { x: 285, y: 45 + tangent * 245 }, undefined, 3);
  drawLine(rgba, width, height, { x: 40, y: 175 }, { x: 285, y: 175 + tangent * 245 }, undefined, 3);
  drawLine(rgba, width, height, { x: 40, y: 45 }, { x: 40 - tangent * 130, y: 175 }, undefined, 3);
  drawLine(rgba, width, height, { x: 285, y: 45 + tangent * 245 }, { x: 285 - tangent * 130, y: 175 + tangent * 245 }, undefined, 3);
  const estimated = estimateAxisSkew({ rgba, width, height });
  assert.ok(Math.abs(estimated.angleDegrees - angle) <= 0.3);
  assert.ok(estimated.confidence >= 0.6);
});

test("frame diagnosis and homography expose measurable perspective distortion", () => {
  const width = 120;
  const height = 100;
  const rgba = whiteImage(width, height);
  const corners = [
    { x: 20, y: 14 },
    { x: 101, y: 19 },
    { x: 96, y: 82 },
    { x: 24, y: 78 },
  ];
  for (let index = 0; index < 4; index += 1) {
    drawLine(rgba, width, height, corners[index], corners[(index + 1) % 4], undefined, 3);
  }
  const diagnosis = detectFrameQuadrilateral({
    rgba,
    width,
    height,
    rect: { left: 22, top: 17, right: 98, bottom: 80, width: 77, height: 64 },
    band: 10,
  });
  assert.ok(diagnosis.confidence > 0.8);
  assert.ok(diagnosis.perspectivePixels > 2);
  const globalDiagnosis = detectPerspectiveFrame({ rgba, width, height });
  assert.ok(globalDiagnosis?.confidence > 0.6);
  assert.ok(globalDiagnosis.perspectivePixels > 2);

  const destination = [
    { x: 20, y: 15 }, { x: 100, y: 15 }, { x: 100, y: 80 }, { x: 20, y: 80 },
  ];
  const homography = destinationToSourceHomography(destination, corners);
  destination.forEach((point, index) => {
    const projected = projectHomography(homography, point);
    assert.ok(Math.hypot(projected.x - corners[index].x, projected.y - corners[index].y) < 1e-6);
  });
  const identity = warpPerspectiveRgba({
    rgba,
    width,
    height,
    sourceCorners: destination,
    destinationCorners: destination,
  });
  assert.deepEqual([...identity.rgba], [...rgba]);
});
