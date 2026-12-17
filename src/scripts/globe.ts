import landDots from '../assets/land-dots.json';

const container = document.querySelector<HTMLElement>('#network-globe');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

if (container) {
  const element = container;
  const nodes = [
    { text: 'Việt Nam', lat: 10.82, lng: 106.63 },
    { text: 'Tokyo', lat: 35.68, lng: 139.69 },
    { text: 'Singapore', lat: 1.35, lng: 103.82 },
    { text: 'London', lat: 51.51, lng: -0.13 },
    { text: 'Virginia', lat: 39.04, lng: -77.49 },
    { text: 'Oregon', lat: 45.52, lng: -122.68 },
    { text: 'Sydney', lat: -33.87, lng: 151.21 },
    { text: 'Mumbai', lat: 19.08, lng: 72.88 },
    { text: 'Frankfurt', lat: 50.11, lng: 8.68 },
    { text: 'Seoul', lat: 37.57, lng: 126.98 },
    { text: 'Hong Kong', lat: 22.32, lng: 114.17 },
  ];
  const links = [[0, 1], [0, 2], [0, 10], [1, 9], [1, 5], [2, 6], [2, 7], [7, 8], [8, 3], [8, 4], [4, 5]];
  const routes = links.map(([from, to], index) => ({
    startLat: nodes[from].lat, startLng: nodes[from].lng,
    endLat: nodes[to].lat, endLng: nodes[to].lng,
    phase: index * 0.37,
  }));

  async function start() {
    const { default: Globe } = await import('globe.gl');
    const texture = document.createElement('canvas');
    texture.width = 2048;
    texture.height = 1024;
    const context = texture.getContext('2d');
    if (!context) return;
    context.fillStyle = '#0a1f4b';
    context.fillRect(0, 0, texture.width, texture.height);
    context.fillStyle = '#A5A5A5';
    for (const [lat, lng] of [...landDots, [16.5, 112.0], [10.0, 114.0]]) {
      const x = (lng + 180) / 360 * texture.width;
      const y = (90 - lat) / 180 * texture.height;
      context.beginPath();
      context.ellipse(x, y, 2.7 / Math.max(Math.cos(lat * Math.PI / 180), 0.15), 2.7, 0, 0, Math.PI * 2);
      context.fill();
    }

    const globe = new Globe(element, { animateIn: false })
      .backgroundColor('rgba(0,0,0,0)')
      .showAtmosphere(true)
      .atmosphereColor('#17479d')
      .atmosphereAltitude(0.16)
      .globeImageUrl(texture.toDataURL())
      .pointsData(nodes)
      .pointColor((point) => (point as { text?: string }).text === 'Việt Nam' ? '#68adff' : '#e4e8ef')
      .pointRadius(0.9)
      .pointAltitude(0.035)
      .arcsData(routes)
      .arcColor(() => ['rgba(76, 145, 255, 0.9)', 'rgba(165, 165, 165, 0.82)'])
      .arcStroke(0.78)
      .arcAltitudeAutoScale(0.3)
      .arcDashLength(0.55)
      .arcDashGap(0.8)
      .arcDashInitialGap('phase')
      .arcDashAnimateTime(() => reducedMotion.matches ? 0 : 2400)
      .ringsData(reducedMotion.matches ? [] : nodes)
      .ringColor(() => (t: number) => `rgba(104,173,255,${0.72 * (1 - t)})`)
      .ringMaxRadius(2.5)
      .ringPropagationSpeed(1.4)
      .ringRepeatPeriod(reducedMotion.matches ? 0 : 1800);

    const controls = globe.controls();
    controls.enableZoom = false;
    controls.enablePan = false;
    controls.autoRotate = !reducedMotion.matches;
    controls.autoRotateSpeed = 0.12;
    globe.pointOfView({ lat: 23, lng: 106, altitude: 1.9 }, 0);
    const resize = () => globe.width(element.clientWidth).height(element.clientHeight);
    new ResizeObserver(resize).observe(element);
    resize();
    if (element.parentElement) element.parentElement.dataset.globeReady = 'true';
    new IntersectionObserver(([entry]) => entry.isIntersecting ? globe.resumeAnimation() : globe.pauseAnimation()).observe(element);
    reducedMotion.addEventListener('change', () => {
      controls.autoRotate = !reducedMotion.matches;
      globe.arcDashAnimateTime(() => reducedMotion.matches ? 0 : 2400);
      globe.ringsData(reducedMotion.matches ? [] : nodes);
      globe.ringRepeatPeriod(1800);
    });
  }

  const observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) return;
    observer.disconnect();
    start().catch((error) => console.error('globe:', error));
  }, { rootMargin: '200px' });
  observer.observe(element);
}
