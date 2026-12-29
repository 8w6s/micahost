import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { labelStride, niceCeil, showLabel, slotCenters, smoothAreaPath, smoothPath, smoothSegmentedPath, timeScaledX } from './chart';

// Sample a cubic Bezier segment to verify the curve stays inside the
// segment's endpoint y-band (no invented peaks/valleys).
function cubicY(p0: number, c1: number, c2: number, p1: number, t: number) {
  const u = 1 - t;
  return u ** 3 * p0 + 3 * u ** 2 * t * c1 + 3 * u * t ** 2 * c2 + t ** 3 * p1;
}

function parseSegments(d: string) {
  const nums = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const segments: Array<{ p0: [number, number]; c1: [number, number]; c2: [number, number]; p1: [number, number] }> = [];
  let [x, y] = [nums[0], nums[1]];
  for (let i = 2; i + 5 < nums.length + 1 && i + 5 <= nums.length - 1; i += 6) {
    const seg = {
      p0: [x, y] as [number, number],
      c1: [nums[i], nums[i + 1]] as [number, number],
      c2: [nums[i + 2], nums[i + 3]] as [number, number],
      p1: [nums[i + 4], nums[i + 5]] as [number, number],
    };
    segments.push(seg);
    [x, y] = seg.p1;
  }
  return segments;
}

describe('smoothPath (monotone cubic, honest sine-like curve)', () => {
  test('passes through every data point', () => {
    const pts = [
      { x: 0, y: 100 }, { x: 50, y: 40 }, { x: 100, y: 90 },
      { x: 150, y: 10 }, { x: 200, y: 60 },
    ];
    const segs = parseSegments(smoothPath(pts));
    expect(segs.length).toBe(4);
    segs.forEach((seg, i) => {
      expect(seg.p0).toEqual([pts[i].x, pts[i].y]);
      expect(seg.p1).toEqual([pts[i + 1].x, pts[i + 1].y]);
    });
  });

  test('never overshoots segment endpoint band (no invented peaks/valleys)', () => {
    // Revenue-like series with zeros and spikes — the circled chart shape.
    const values = [0, 0, 49, 0, 99, 49, 0, 149, 99, 0, 49, 199, 99, 149];
    const pts = values.map((v, i) => ({ x: i * 48, y: 186 - v }));
    for (const seg of parseSegments(smoothPath(pts))) {
      const lo = Math.min(seg.p0[1], seg.p1[1]) - 0.6; // rounding to 0.1
      const hi = Math.max(seg.p0[1], seg.p1[1]) + 0.6;
      for (let t = 0; t <= 1.0001; t += 0.05) {
        const y = cubicY(seg.p0[1], seg.c1[1], seg.c2[1], seg.p1[1], t);
        expect(y).toBeGreaterThanOrEqual(lo);
        expect(y).toBeLessThanOrEqual(hi);
      }
    }
  });

  test('flat series stays flat; zero days stay at zero', () => {
    const pts = [{ x: 0, y: 186 }, { x: 50, y: 186 }, { x: 100, y: 186 }];
    for (const seg of parseSegments(smoothPath(pts))) {
      expect(seg.c1[1]).toBe(186);
      expect(seg.c2[1]).toBe(186);
    }
  });

  test('degenerate inputs', () => {
    expect(smoothPath([])).toBe('');
    expect(smoothPath([{ x: 3, y: 4 }])).toBe('M 3 4');
    expect(smoothAreaPath([{ x: 3, y: 4 }], 100)).toBe('');
    expect(smoothAreaPath([{ x: 0, y: 10 }, { x: 50, y: 20 }], 100)).toEndWith('L 50 100 L 0 100 Z');
  });
});

describe('slot alignment (circled misalignment fix)', () => {
  test('points are centred in equal slots across the full plot width', () => {
    const centers = slotCenters(14, 56, 680);
    expect(centers.length).toBe(14);
    const slot = 680 / 14;
    centers.forEach((x, i) => {
      expect(x).toBeCloseTo(56 + slot * (i + 0.5), 6);
      if (i > 0) expect(x - centers[i - 1]).toBeCloseTo(slot, 6);
    });
    // No dead space: first/last slots touch the plot edges symmetrically.
    expect(centers[0] - 56).toBeCloseTo(56 + 680 - centers[13], 6);
  });

  test('labels: every date at 14 days, sensibly thinned at 30', () => {
    expect(labelStride(14)).toBe(1);
    for (let i = 0; i < 14; i++) expect(showLabel(i, 14)).toBe(true);
    expect(labelStride(30)).toBe(2);
    const shown = Array.from({ length: 30 }, (_, i) => i).filter((i) => showLabel(i, 30));
    expect(shown).toContain(0);
    expect(shown).toContain(29);
    expect(shown.length).toBeLessThanOrEqual(16);
    // No two shown labels closer than the stride.
    for (let i = 1; i < shown.length; i++) expect(shown[i] - shown[i - 1]).toBeGreaterThanOrEqual(2);
  });
});

describe('niceCeil', () => {
  test('readable axis maximums', () => {
    expect(niceCeil(228_850)).toBe(250_000);
    expect(niceCeil(99_000)).toBe(100_000);
    expect(niceCeil(0)).toBe(1);
    expect(niceCeil(1)).toBe(1);
  });
});

describe('missing / non-finite samples (bughunt14 M4)', () => {
  test('NaN/Infinity points are filtered, line stays valid', () => {
    const d = smoothPath([{ x: 0, y: 10 }, { x: 50, y: NaN }, { x: 100, y: 20 }, { x: 150, y: Infinity }]);
    expect(d).not.toContain('NaN');
    expect(d).not.toContain('Infinity');
    expect(d.startsWith('M 0 10')).toBe(true);
    expect(smoothPath([{ x: 0, y: NaN }])).toBe('');
  });

  test('null samples break the path into segments, no plunge to zero', () => {
    const d = smoothSegmentedPath([
      { x: 0, y: 50 }, { x: 50, y: 40 }, null, null,
      { x: 200, y: 60 }, { x: 250, y: 55 },
    ]);
    // Two subpaths, each starting at its own first real sample.
    expect(d.match(/M /g)?.length).toBe(2);
    expect(d).toContain('M 0 50');
    expect(d).toContain('M 200 60');
    expect(d).not.toContain('148'); // baseline/zero y never invented
  });

  test('all-missing series renders nothing; lone sample is a bare move', () => {
    expect(smoothSegmentedPath([null, null])).toBe('');
    expect(smoothSegmentedPath([null, { x: 10, y: 20 }, null])).toBe('M 10 20');
    expect(smoothSegmentedPath([{ x: 0, y: NaN }, { x: 5, y: 5 }])).toBe('M 5 5');
  });

  test('x scales by timestamp so gaps keep their width', () => {
    // Samples at t=0,10 then a long gap to t=100: second point sits near
    // the left, not at the midpoint index spacing would give.
    const xs = timeScaledX([0, 10, 100], 640);
    expect(xs[0]).toBe(0);
    expect(xs[1]).toBe(64);
    expect(xs[2]).toBe(640);
    expect(timeScaledX([5, 5], 640)).toEqual([320, 320]);
  });
});
