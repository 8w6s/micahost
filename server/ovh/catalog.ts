/**
 * Danh mục nguồn OVHcloud cho node game server của Micahost.
 * Giá/spec kiểm chứng 2026-12-26 từ trang chính thức OVHcloud/Kimsufi
 * (chi tiết + URL trong docs/ovh-source.md). Giá ex. GST/VAT, cấu hình gốc.
 * Mục nào chưa kiểm chứng được đánh dấu verified=false — không dùng để
 * hứa với khách.
 */
export type OvhRegion = 'sgp' | 'syd' | 'ynm';

export interface OvhDedicatedPlan {
  /** Mã nội bộ Micahost, không phải planCode OVH (planCode thật lấy từ catalog API khi đặt). */
  id: string;
  name: string;
  family: 'rise-game' | 'sys-game' | 'vps';
  cpu: string;
  cores: number;
  threads: number;
  ramGb: number;
  ramMaxGb: number;
  storage: string;
  diskGb: number;
  bandwidthMbps: number;
  /** Quota traffic ra APAC (TB/tháng); null = chưa kiểm chứng. */
  apacTrafficTb: number | null;
  monthlyUsd: number;
  setupUsd: number;
  /** Region APAC xác nhận có bán dòng này; rỗng = chưa kiểm chứng. */
  apacRegions: OvhRegion[];
  verified: boolean;
  noteVi: string;
}

export const OVH_CATALOG_VERIFIED_AT = '2026-12-26';

export const OVH_DEDICATED_PLANS: OvhDedicatedPlan[] = [
  {
    id: 'rise-game-1', name: 'Rise-Game-1', family: 'rise-game',
    cpu: 'AMD Ryzen 5 5600X 3.7/4.6 GHz', cores: 6, threads: 12,
    ramGb: 32, ramMaxGb: 64, storage: '2×512 GB NVMe', diskGb: 512,
    bandwidthMbps: 1000, apacTrafficTb: 25,
    monthlyUsd: 72, setupUsd: 72, apacRegions: ['sgp', 'syd', 'ynm'],
    verified: true,
    noteVi: 'Ứng viên node đầu tiên: bán ở APAC, 1 Gbps, quota ra 25 TB/tháng rồi bị bóp băng thông (không tính phí vượt theo tài liệu APAC).',
  },
  {
    id: 'rise-game-2', name: 'Rise-Game-2', family: 'rise-game',
    cpu: 'AMD Ryzen 7 5800X 3.8/4.7 GHz', cores: 8, threads: 16,
    ramGb: 64, ramMaxGb: 128, storage: '2×960 GB NVMe', diskGb: 960,
    bandwidthMbps: 1000, apacTrafficTb: 25,
    monthlyUsd: 100, setupUsd: 100, apacRegions: ['sgp', 'syd', 'ynm'],
    verified: true,
    noteVi: 'RAM gốc 64 GB (một số trang ghi tới 128 GB). Giá USD từ trang Asia; trang Singapore niêm yết S$133.24–180.63 tùy cấu hình — kiểm tra lại ở configurator trước khi mua.',
  },
  {
    id: 'sys-game-1', name: 'SYS-GAME-1', family: 'sys-game',
    cpu: 'AMD Ryzen 5 3600X 3.8/4.4 GHz', cores: 6, threads: 12,
    ramGb: 32, ramMaxGb: 64, storage: '2×512 GB NVMe', diskGb: 512,
    bandwidthMbps: 500, apacTrafficTb: null,
    monthlyUsd: 55.3, setupUsd: 55.3, apacRegions: [],
    verified: false,
    noteVi: 'Rẻ hơn Rise-Game-1 nhưng trang bán chỉ hiện 1/6 region có hàng và chưa xác nhận được Singapore; phí cài đặt suy từ quy tắc Eco (=1 tháng) — chưa kiểm chứng riêng cho SYS-GAME ở APAC.',
  },
  {
    id: 'sys-game-2', name: 'SYS-GAME-2', family: 'sys-game',
    cpu: 'AMD Ryzen 7 3800X 3.9/4.5 GHz', cores: 8, threads: 16,
    ramGb: 64, ramMaxGb: 64, storage: '2×960 GB NVMe', diskGb: 960,
    bandwidthMbps: 500, apacTrafficTb: null,
    monthlyUsd: 72, setupUsd: 72, apacRegions: [],
    verified: false,
    noteVi: 'Chưa xác nhận bán ở Singapore/APAC; phí cài đặt suy từ quy tắc Eco — chưa kiểm chứng riêng.',
  },
];

/** VPS là phương án thay thế rẻ để test, không phải node game chính:
 *  quota APAC thấp (0.5–3 TB) rồi bóp xuống 10 Mbps. Giá "from" (kỳ hạn dài nhất). */
export const OVH_VPS_PLANS: OvhDedicatedPlan[] = [
  { id: 'vps-1', name: 'VPS-1', family: 'vps', cpu: '2 vCore', cores: 2, threads: 2, ramGb: 4, ramMaxGb: 4, storage: '40 GB NVMe', diskGb: 40, bandwidthMbps: 500, apacTrafficTb: 0.5, monthlyUsd: 4.54, setupUsd: 0, apacRegions: ['sgp', 'syd', 'ynm'], verified: true, noteVi: 'Giá from; quota APAC 500 GB rồi bóp 10 Mbps.' },
  { id: 'vps-2', name: 'VPS-2', family: 'vps', cpu: '4 vCore', cores: 4, threads: 4, ramGb: 8, ramMaxGb: 8, storage: '75 GB NVMe', diskGb: 75, bandwidthMbps: 1000, apacTrafficTb: 1, monthlyUsd: 8.5, setupUsd: 0, apacRegions: ['sgp', 'syd', 'ynm'], verified: true, noteVi: 'Giá from; quota APAC 1 TB rồi bóp 10 Mbps.' },
  { id: 'vps-3', name: 'VPS-3', family: 'vps', cpu: '6 vCore', cores: 6, threads: 6, ramGb: 12, ramMaxGb: 12, storage: '100 GB NVMe', diskGb: 100, bandwidthMbps: 2000, apacTrafficTb: 1, monthlyUsd: 12.32, setupUsd: 0, apacRegions: ['sgp', 'syd', 'ynm'], verified: true, noteVi: 'Giá from; quota APAC 1 TB rồi bóp 10 Mbps.' },
  { id: 'vps-4', name: 'VPS-4', family: 'vps', cpu: '8 vCore', cores: 8, threads: 8, ramGb: 24, ramMaxGb: 24, storage: '200 GB NVMe', diskGb: 200, bandwidthMbps: 3000, apacTrafficTb: 3, monthlyUsd: 23.37, setupUsd: 0, apacRegions: ['sgp', 'syd', 'ynm'], verified: true, noteVi: 'Giá from; quota APAC 3 TB rồi bóp 10 Mbps.' },
];

export function findOvhPlan(id: string): OvhDedicatedPlan | null {
  return [...OVH_DEDICATED_PLANS, ...OVH_VPS_PLANS].find((p) => p.id === id) ?? null;
}
