import { isCatalogProductOrderable, isCheckoutAvailable, listCatalogProducts, type CatalogProduct } from '../../server/shop';
import { isVpsEnabled } from './features';

/**
 * Homepage plan selection shared by `/` (SSR first slice of the
 * default category) and `/plan-cards/[category]` (lazy fragment for
 * the rest), perf 2026-12-27: rendering every plan of every category
 * was 338KB HTML at 96 published plans, most of it hidden cards.
 * Code/bot plans have no homepage filter tab and are not rendered
 * here at all (they live on /code/).
 */
export type HomePlanCategory = 'hosting' | 'vps' | 'game';
export const HOME_PLAN_CATEGORIES: HomePlanCategory[] = ['hosting', 'vps', 'game'];
export const HOME_PLAN_SSR_COUNT = 12;
export const HOME_PLAN_PAGE_SIZE = 24;

export function homePlanCategory(plan: CatalogProduct): HomePlanCategory | null {
  if (plan.panel_type === 'game') return 'game';
  if (plan.panel_type === 'code') return null;
  return plan.kind === 'vps' ? 'vps' : 'hosting';
}

export function loadHomePlans() {
  const vpsEnabled = isVpsEnabled();
  const publishedPlans = listCatalogProducts(true);
  const plans = publishedPlans.filter(
    (plan) => isCatalogProductOrderable(plan) && (vpsEnabled || plan.panel_type !== 'vps'),
  );
  const byCategory: Record<HomePlanCategory, CatalogProduct[]> = {
    hosting: plans.filter((plan) => homePlanCategory(plan) === 'hosting'),
    vps: vpsEnabled ? plans.filter((plan) => homePlanCategory(plan) === 'vps') : [],
    game: plans.filter((plan) => homePlanCategory(plan) === 'game'),
  };
  const gameUnavailable = publishedPlans.some((plan) => plan.panel_type === 'game')
    && byCategory.game.length === 0;
  // Hero sells game servers first: catalog opens on game plans.
  const defaultCategory: HomePlanCategory = byCategory.game.length
    ? 'game'
    : byCategory.hosting.length ? 'hosting' : 'vps';
  return {
    vpsEnabled,
    publishedPlans,
    plans,
    byCategory,
    gameUnavailable,
    defaultCategory,
    checkoutAvailable: isCheckoutAvailable(),
  };
}
