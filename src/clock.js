import { ValidationError } from './errors.js';

const EPS = 1e-9;
const ROLLBACK_EPS_MS = 1e-6;
const EXTRAPOLATION_DRIFT_BOUND = 0.002;

/**
 * Least-squares line y = slope * x + intercept over sample points.
 * Returns residualMax so callers can widen the correction interval.
 */
export function leastSquaresLine(points) {
  const n = points.length;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (const point of points) {
    sumX += point.x;
    sumY += point.y;
    sumXX += point.x * point.x;
    sumXY += point.x * point.y;
  }
  const denominator = n * sumXX - sumX * sumX;
  if (Math.abs(denominator) < EPS) {
    const meanX = sumX / n;
    const meanY = sumY / n;
    return { slope: 1, intercept: meanY - meanX, residualMax: 0 };
  }
  const slope = (n * sumXY - sumX * sumY) / denominator;
  const intercept = (sumY - slope * sumX) / n;
  let residualMax = 0;
  for (const point of points) {
    const residual = Math.abs(point.y - (slope * point.x + intercept));
    if (residual > residualMax) residualMax = residual;
  }
  return { slope, intercept, residualMax };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Build a per-node clock model from offline samples.
 *
 * Samples are historical offline observations `{ node, local, reference,
 * uncertainty? }` where `local` is the node clock reading and `reference` is
 * the trusted timeline at the same instant. Samples are split into segments at
 * detected clock rollbacks (local reading decreases while reference advances),
 * because a single global fit is meaningless across a backward step.
 */
export function buildClockModels(clockSamples, nodeConfigs = []) {
  const configByNode = new Map(
    nodeConfigs.map((node) => [
      node.id,
      {
        clockBoundMs: Number.isFinite(node.clockBoundMs) ? node.clockBoundMs : 0,
        uncertaintyMs: Number.isFinite(node.uncertaintyMs) ? node.uncertaintyMs : 0,
      },
    ]),
  );

  const samplesByNode = new Map();
  clockSamples.forEach((sample, index) => {
    if (!samplesByNode.has(sample.node)) samplesByNode.set(sample.node, []);
    samplesByNode.get(sample.node).push({ ...sample, sourceIndex: index });
  });

  const models = [];
  for (const [nodeId, samples] of samplesByNode) {
    const sorted = [...samples].sort((a, b) =>
      a.reference === b.reference ? a.sourceIndex - b.sourceIndex : a.reference - b.reference,
    );
    const config = configByNode.get(nodeId) ?? { clockBoundMs: 0, uncertaintyMs: 0 };
    const rollbacks = [];
    const segmentGroups = [[]];

    for (const sample of sorted) {
      const currentGroup = segmentGroups[segmentGroups.length - 1];
      const previous = currentGroup[currentGroup.length - 1] ?? null;
      if (previous && previous.local - sample.local > ROLLBACK_EPS_MS) {
        rollbacks.push({
          node: nodeId,
          atReference: sample.reference,
          previousLocal: previous.local,
          rolledBackToLocal: sample.local,
          backwardsBy: previous.local - sample.local,
          previousReference: previous.reference,
        });
        segmentGroups.push([sample]);
      } else {
        currentGroup.push(sample);
      }
    }

    const segments = segmentGroups.map((group, segmentIndex) => {
      const fit = leastSquaresLine(group.map((sample) => ({ x: sample.local, y: sample.reference })));
      const locals = group.map((sample) => sample.local);
      const references = group.map((sample) => sample.reference);
      return {
        segmentIndex,
        sampleCount: group.length,
        slope: fit.slope,
        intercept: fit.intercept,
        residualMax: fit.residualMax,
        localMin: Math.min(...locals),
        localMax: Math.max(...locals),
        referenceMin: Math.min(...references),
        referenceMax: Math.max(...references),
        uncertaintyMax: Math.max(0, ...group.map((sample) => sample.uncertainty ?? 0)),
      };
    });

    models.push({
      node: nodeId,
      sampleCount: samples.length,
      clockBoundMs: config.clockBoundMs,
      uncertaintyMs: config.uncertaintyMs,
      samples: sorted.map(({ sourceIndex: _sourceIndex, ...sample }) => sample),
      segments,
      rollbacks,
      hasRollback: rollbacks.length > 0,
    });
  }

  return models;
}

function candidateForSegment(model, segment, timestamp) {
  const center = segment.slope * timestamp + segment.intercept;
  const inside = timestamp >= segment.localMin - EPS && timestamp <= segment.localMax + EPS;
  const half =
    segment.residualMax +
    segment.uncertaintyMax +
    model.clockBoundMs +
    model.uncertaintyMs;
  if (inside) {
    return { segmentIndex: segment.segmentIndex, center, half, lower: center - half, upper: center + half, extrapolated: false };
  }
  const distance = Math.abs(timestamp - clamp(timestamp, segment.localMin, segment.localMax));
  const extrapolationBand = distance * EXTRAPOLATION_DRIFT_BOUND;
  return {
    segmentIndex: segment.segmentIndex,
    center,
    half: half + extrapolationBand,
    lower: center - half - extrapolationBand,
    upper: center + half + extrapolationBand,
    extrapolated: true,
  };
}

/**
 * Map a raw node-local timestamp to a reference-time interval.
 * Returns an interval in the trusted reference timeline; when a rollback
 * makes the same local value match several segments the interval spans all
 * candidates and `ambiguous` is set.
 */
export function correctTimestamp(model, nodeId, timestamp) {
  if (!Number.isFinite(timestamp)) {
    throw new ValidationError(`节点 ${nodeId} 的时间戳不是有限数字`, ['timestamp']);
  }
  if (!model) {
    return {
      node: nodeId ?? null,
      raw: timestamp,
      center: timestamp,
      lower: timestamp,
      upper: timestamp,
      corrected: false,
      ambiguous: false,
      nodeRollback: false,
      candidates: [],
      reasons: ['no-clock-samples'],
    };
  }

  const insideCandidates = model.segments
    .map((segment) => candidateForSegment(model, segment, timestamp))
    .filter((candidate) => !candidate.extrapolated);

  let candidates = insideCandidates;
  if (candidates.length === 0) {
    const nearest = [...model.segments].sort((a, b) => {
      const distanceA = Math.abs(timestamp - clamp(timestamp, a.localMin, a.localMax));
      const distanceB = Math.abs(timestamp - clamp(timestamp, b.localMin, b.localMax));
      return distanceA - distanceB;
    })[0];
    candidates = [candidateForSegment(model, nearest, timestamp)];
  }

  if (candidates.length === 1) {
    const candidate = candidates[0];
    return {
      node: nodeId,
      raw: timestamp,
      center: candidate.center,
      lower: candidate.lower,
      upper: candidate.upper,
      corrected: true,
      ambiguous: false,
      nodeRollback: model.hasRollback,
      candidates,
      reasons: candidate.extrapolated ? ['clock-extrapolated'] : [],
    };
  }

  const lower = Math.min(...candidates.map((candidate) => candidate.lower));
  const upper = Math.max(...candidates.map((candidate) => candidate.upper));
  return {
    node: nodeId,
    raw: timestamp,
    center: (lower + upper) / 2,
    lower,
    upper,
    corrected: true,
    ambiguous: true,
    nodeRollback: model.hasRollback,
    candidates,
    reasons: model.hasRollback ? ['clock-rollback-reuse'] : ['overlapping-segments'],
  };
}

/** `before` means a is definitely earlier than b; `after` the reverse; else `overlap`. */
export function intervalRelation(a, b, eps = SAFE_EPS) {
  if (a.upper <= b.lower + eps) return 'before';
  if (b.upper <= a.lower + eps) return 'after';
  return 'overlap';
}

const SAFE_EPS = 1e-7;
