const ART_TOP = 194;
const ART_BOTTOM = 1085;

export function setUploadProgress(
  container: HTMLElement | null,
  fileName: string,
  percent: number,
  detail: string,
): void {
  if (!container) return;

  const value = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
  const fill = container.querySelector<SVGRectElement>('#mh-progress-rect');
  const label = container.querySelector<HTMLElement>('[data-upload-file]');
  const valueLabel = container.querySelector<HTMLElement>('[data-upload-percent]');
  const nativeProgress = container.querySelector<HTMLProgressElement>('[data-upload-native]');
  const detailLabel = container.querySelector<HTMLElement>('[data-upload-detail]');

  container.hidden = false;
  container.dataset.percent = String(value);
  if (label) label.textContent = fileName;
  if (valueLabel) valueLabel.textContent = `${Math.round(value)}%`;
  if (nativeProgress) {
    nativeProgress.value = value;
    const isEn = document.documentElement.lang === 'en';
    const label = container.dataset.demo === 'true'
      ? (isEn ? 'UI preview' : 'Mẫu giao diện')
      : (isEn ? 'Uploaded' : 'Đã tải');
    nativeProgress.setAttribute('aria-label', `${label} ${Math.round(value)}%`);
  }
  if (detailLabel) detailLabel.textContent = detail;

  if (fill) {
    const height = (ART_BOTTOM - ART_TOP) * value / 100;
    fill.setAttribute('y', (ART_BOTTOM - height).toFixed(2));
    fill.setAttribute('height', height.toFixed(2));
  }
}
