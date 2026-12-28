/**
 * Shared chart geometry — sine-like smooth curves, honest to the data.
 *
 * User preference (2026-12-26): smooth sine-shaped curves over sawtooth
 * polylines and square/step or bar shapes for time series. The smoothing
 * must never invent data: monotone cubic interpolation (Fritsch–Carlson)
 * passes through every data point and, on each segment, stays between the
 * two endpoint values — no overshoot peaks or valleys that never happened.
 */

export interface ChartPoint {
  x: number;
  y: number;
}

const fmt = (n: number) => Number(n.toFixed(1)).toString();

/**
 * Monotone cubic (Fritsch–Carlson) SVG path through `points`.
 * Points must be sorted by ascending x. Returns '' for no points and a
 * plain move for a single point.
 */
export function smoothPath(points: ChartPoint[]): string {
  // Non-finite samples (NaN/Infinity from a broken telemetry read) must
  // never reach the path: one NaN coordinate invalidates the whole line
  // in browsers (bughunt14 M4). Callers that know a sample is *missing*
  // should use smoothSegmentedPath so the gap stays a gap.
  points = points.filter((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y));
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${fmt(points[0].x)} ${fmt(points[0].y)}`;

  const n = points.length;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const h = points[i + 1].x - points[i].x;
    dx.push(h);
    slope.push(h === 0 ? 0 : (points[i + 1].y - points[i].y) / h);
  }

  // Tangents: zero at local extrema / flat segments, weighted harmonic
  // mean of neighbouring slopes otherwise (Fritsch–Carlson).
  const m: number[] = new Array(n).fill(0);
  m[0] = slope[0];
  m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slope[i - 1] === 0 || slope[i] === 0 || Math.sign(slope[i - 1]) !== Math.sign(slope[i])) {
      m[i] = 0;
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      m[i] = (w1 + w2) / (w1 / slope[i - 1] + w2 / slope[i]);
    }
  }

  let d = `M ${fmt(points[0].x)} ${fmt(points[0].y)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    // Hermite -> Bezier control points, clamped into the segment's y-range
    // as a belt-and-braces guard so the curve can never leave the data band.
    const yLo = Math.min(p1.y, p2.y);
    const yHi = Math.max(p1.y, p2.y);
    const clampY = (y: number) => Math.min(yHi, Math.max(yLo, y));
    const cp1x = p1.x + h / 3;
    const cp1y = clampY(p1.y + (m[i] * h) / 3);
    const cp2x = p2.x - h / 3;
    const cp2y = clampY(p2.y - (m[i + 1] * h) / 3);
    d += ` C ${fmt(cp1x)} ${fmt(cp1y)}, ${fmt(cp2x)} ${fmt(cp2y)}, ${fmt(p2.x)} ${fmt(p2.y)}`;
  }
  return d;
}

/** Area path: smooth line closed down to `baselineY`. */
export function smoothAreaPath(points: ChartPoint[], baselineY: number): string {
  // Hunt72: filter like smoothPath first — a non-finite first/last
  // point used to leak NaN into the closing segment and kill the area.
  const finite = points.filter((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y));
  if (finite.length < 2 || !Number.isFinite(baselineY)) return '';
  const line = smoothPath(finite);
  return `${line} L ${fmt(finite[finite.length - 1].x)} ${fmt(baselineY)} L ${fmt(finite[0].x)} ${fmt(baselineY)} Z`;
}

/**
 * Equal date slots: each point sits at the centre of its own slot, so the
 * curve point, its tick and its date label share one x. (The old layout
 * spread points edge-to-edge with extra inner padding, which made bars
 * look shifted right of their labels with dead space on the left.)
 */
export function slotCenters(count: number, left: number, width: number): number[] {
  if (count <= 0) return [];
  const slot = width / count;
  return Array.from({ length: count }, (_, i) => left + slot * (i + 0.5));
}

/** Show every label while they fit; thin by a fixed stride beyond that. */
export function labelStride(count: number, maxLabels = 15): number {
  if (count <= maxLabels) return 1;
  return Math.ceil(count / maxLabels);
}

export function showLabel(index: number, count: number, maxLabels = 15): boolean {
  const stride = labelStride(count, maxLabels);
  if (stride === 1) return true;
  if (index === count - 1) return true;
  // Keep the last label from crowding its neighbour.
  if (count - 1 - index < stride) return false;
  return index % stride === 0;
}

/** Round a chart maximum up to a readable 1 / 2 / 2.5 / 5 × 10^k value. */
export function niceCeil(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(value));
  const scaled = value / pow;
  for (const step of [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (scaled <= step) return step * pow;
  }
  return 10 * pow;
}

/**
 * Smooth path for a series with missing samples: `null` (or a non-finite
 * point) breaks the line into separate segments instead of plunging to
 * zero or bridging the gap with invented data (bughunt14 M4). A lone
 * sample between gaps renders as a bare move — pair with dot markers if
 * it should be visible.
 */
export function smoothSegmentedPath(points: Array<ChartPoint | null>): string {
  const segments: ChartPoint[][] = [];
  let current: ChartPoint[] = [];
  for (const pt of points) {
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      current.push(pt);
    } else if (current.length) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length) segments.push(current);
  return segments.map((seg) => smoothPath(seg)).filter(Boolean).join(' ');
}

/**
 * X positions scaled by real timestamps (not sample index), so missing
 * time buckets keep their width instead of compressing the axis.
 * Returns positions in [0, width]; a single/degenerate range centres.
 */
export function timeScaledX(times: number[], width: number): number[] {
  const finite = times.filter((t) => Number.isFinite(t));
  if (!finite.length) return times.map(() => width / 2);
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  if (max <= min) return times.map(() => width / 2);
  return times.map((t) => (Number.isFinite(t) ? ((t - min) / (max - min)) * width : width / 2));
}
