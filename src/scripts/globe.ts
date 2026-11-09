const canvas = document.querySelector<HTMLCanvasElement>('#network-globe');
const ctx = canvas?.getContext('2d');

if (canvas && ctx) {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const points: [number, number, number][] = [];
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < 1000; i++) {
    const y = 1 - (i / 999) * 2;
    const r = Math.sqrt(1 - y * y);
    points.push([Math.cos(i * goldenAngle) * r, y, Math.sin(i * goldenAngle) * r]);
  }

  const nodes: [number, number, number][] = [
    [0.84, 0.23, 0.49], [-0.48, 0.5, 0.72], [0.07, -0.55, 0.83],
    [0.56, 0.76, 0.32], [-0.83, -0.25, 0.49], [0.35, -0.2, -0.91],
  ];
  const routes = [[0, 1], [0, 2], [1, 3], [2, 4], [3, 5], [4, 5]];
  let width = 0;
  let height = 0;
  let frame = 0;
  let visible = true;

  function draw(time: number) {
    if (!canvas || !ctx) return;
    const angle = reducedMotion.matches ? 0.25 : time * 0.00008 + 0.25;
    const radius = Math.min(width, height) * 0.34;
    const cx = width / 2;
    const cy = height / 2;
    const project = ([x, y, z]: number[]) => {
      const rx = x * Math.cos(angle) + z * Math.sin(angle);
      const rz = z * Math.cos(angle) - x * Math.sin(angle);
      const ry = y * 0.96 - rz * 0.28;
      const depth = y * 0.28 + rz * 0.96;
      return [cx + rx * radius, cy - ry * radius, depth];
    };
    ctx.clearRect(0, 0, width, height);
    const glow = ctx.createRadialGradient(cx, cy, radius * 0.15, cx, cy, radius * 1.4);
    glow.addColorStop(0, '#17477488');
    glow.addColorStop(0.7, '#0e355d44');
    glow.addColorStop(1, '#0e355d00');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 1.4, 0, Math.PI * 2);
    ctx.fill();

    for (const point of points) {
      const [x, y, depth] = project(point);
      if (depth < -0.08) continue;
      ctx.fillStyle = `rgba(104, 179, 255, ${0.18 + Math.max(depth, 0) * 0.62})`;
      ctx.beginPath();
      ctx.arc(x, y, 0.75 + Math.max(depth, 0) * 1.05, 0, Math.PI * 2);
      ctx.fill();
    }

    routes.forEach(([from, to], route) => {
      const a = nodes[from];
      const b = nodes[to];
      const path: number[][] = [];
      for (let i = 0; i <= 50; i++) {
        const t = i / 50;
        const x = a[0] * (1 - t) + b[0] * t;
        const y = a[1] * (1 - t) + b[1] * t;
        const z = a[2] * (1 - t) + b[2] * t;
        const length = Math.hypot(x, y, z);
        const lift = 1 + Math.sin(Math.PI * t) * 0.3;
        path.push(project([x / length * lift, y / length * lift, z / length * lift]));
      }
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#6bb9ff78';
      ctx.beginPath();
      path.forEach(([x, y, depth], i) => {
        if (depth < 0) return;
        if (i === 0 || path[i - 1][2] < 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      const position = reducedMotion.matches ? 25 : Math.floor((time * 0.012 + route * 9) % 51);
      const [x, y, depth] = path[position];
      if (depth > 0) {
        ctx.fillStyle = '#dcf4ff';
        ctx.shadowColor = '#55b7ff';
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.arc(x, y, 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
      }
    });
    if (visible && !reducedMotion.matches) frame = requestAnimationFrame(draw);
  }

  function resize() {
    if (!canvas || !ctx) return;
    const rect = canvas.getBoundingClientRect();
    const scale = Math.min(devicePixelRatio || 1, 2);
    width = rect.width;
    height = rect.height;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    cancelAnimationFrame(frame);
    draw(performance.now());
  }

  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    cancelAnimationFrame(frame);
    if (visible) draw(performance.now());
  }).observe(canvas);
  reducedMotion.addEventListener('change', resize);
}
