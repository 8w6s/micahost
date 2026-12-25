import type { OvhDedicatedPlan } from './catalog';

export interface OvhPricingConfig {
  /** Tỷ giá USD→VND admin tự cập nhật. */
  usdVndRate: number;
  /** Biên cộng trên chi phí nguồn (%). */
  marginPercent: number;
  /** Số tháng phân bổ phí cài đặt vào giá tháng. */
  setupAmortizationMonths: number;
  /** Tỷ lệ lấp đầy giả định để tính hòa vốn (0–1). */
  occupancy: number;
  /** RAM dự phòng cho OS + Docker + Mica Agent (GB). */
  hostReserveRamGb: number;
  /** Hệ số oversell RAM nhờ server ngủ (1 = không oversell). */
  ramOversell: number;
  roundStepVnd: number;
}

export const DEFAULT_OVH_PRICING: OvhPricingConfig = {
  usdVndRate: 26_500,
  marginPercent: 60,
  setupAmortizationMonths: 12,
  occupancy: 0.7,
  hostReserveRamGb: 4,
  ramOversell: 1,
  roundStepVnd: 5_000,
};

export function normalizeOvhPricing(partial: Partial<OvhPricingConfig> | null | undefined, fallback: OvhPricingConfig = DEFAULT_OVH_PRICING): OvhPricingConfig {
  const d = fallback;
  const num = (v: unknown, fallback: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  return {
    usdVndRate: num(partial?.usdVndRate, d.usdVndRate, 1_000, 1_000_000),
    marginPercent: num(partial?.marginPercent, d.marginPercent, -50, 1_000),
    setupAmortizationMonths: Math.trunc(num(partial?.setupAmortizationMonths, d.setupAmortizationMonths, 1, 60)),
    occupancy: num(partial?.occupancy, d.occupancy, 0.05, 1),
    hostReserveRamGb: num(partial?.hostReserveRamGb, d.hostReserveRamGb, 0, 64),
    ramOversell: num(partial?.ramOversell, d.ramOversell, 1, 4),
    roundStepVnd: [1_000, 5_000, 10_000].includes(Number(partial?.roundStepVnd)) ? Number(partial!.roundStepVnd) : d.roundStepVnd,
  };
}

/** Chi phí nguồn quy đổi VND/tháng, đã gồm phân bổ phí cài đặt. */
export function planMonthlyCostVnd(plan: OvhDedicatedPlan, cfg: OvhPricingConfig): number {
  const usd = plan.monthlyUsd + plan.setupUsd / cfg.setupAmortizationMonths;
  return Math.round(usd * cfg.usdVndRate);
}

/** RAM bán được sau khi trừ dự phòng host, nhân hệ số oversell. */
export function sellableRamGb(plan: OvhDedicatedPlan, cfg: OvhPricingConfig): number {
  return Math.max(0, (plan.ramGb - cfg.hostReserveRamGb) * cfg.ramOversell);
}

/** Số server game cỡ ramGb chứa được trên một node (theo RAM; CPU là trần mềm riêng). */
export function capacityForTier(plan: OvhDedicatedPlan, cfg: OvhPricingConfig, tierRamGb: number): number {
  if (tierRamGb <= 0) return 0;
  return Math.floor(sellableRamGb(plan, cfg) / tierRamGb);
}

export interface TierPriceSuggestion {
  tierRamGb: number;
  capacityPerNode: number;
  /** Chi phí nguồn cho 1 slot khi node đầy. */
  costPerSlotVnd: number;
  /** Giá gợi ý: chi phí slot / occupancy × (1+margin), làm tròn lên. */
  suggestedPriceVnd: number;
  /** Doanh thu tháng nếu lấp đầy theo occupancy ở giá gợi ý. */
  revenueAtOccupancyVnd: number;
  profitAtOccupancyVnd: number;
}

export function suggestTierPrice(plan: OvhDedicatedPlan, cfg: OvhPricingConfig, tierRamGb: number): TierPriceSuggestion {
  const capacity = capacityForTier(plan, cfg, tierRamGb);
  const nodeCost = planMonthlyCostVnd(plan, cfg);
  const costPerSlot = capacity > 0 ? nodeCost / capacity : nodeCost;
  const raw = (costPerSlot / cfg.occupancy) * (1 + cfg.marginPercent / 100);
  const suggested = Math.ceil(raw / cfg.roundStepVnd) * cfg.roundStepVnd;
  const revenue = Math.round(suggested * capacity * cfg.occupancy);
  return {
    tierRamGb,
    capacityPerNode: capacity,
    costPerSlotVnd: Math.round(costPerSlot),
    suggestedPriceVnd: suggested,
    revenueAtOccupancyVnd: revenue,
    profitAtOccupancyVnd: revenue - nodeCost,
  };
}

export const GAME_TIER_RAM_GB = [2, 4, 6, 8] as const;
