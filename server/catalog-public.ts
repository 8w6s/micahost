import type { CatalogProduct } from './shop';

/** Explicit allowlist so internal provisioning secrets, OVH source costs, and stock caps never leak on public endpoints. */
export function publicCatalogProduct(product: CatalogProduct) {
  return {
    id: product.id,
    kind: product.kind,
    panel_type: product.panel_type,
    name: product.name,
    cpu: product.cpu,
    ram: product.ram,
    disk: product.disk,
    use_case: product.use_case,
    monthly_price: product.monthly_price,
    locations: product.locations,
    // Bughunt46: legacy quotas are not delivered (comp16); never let a
    // stale row advertise databases/extra ports on the public catalog.
    ptero_databases: 0,
    ptero_allocations: 0,
    ptero_backups: product.ptero_backups,
    enabled: product.enabled,
    setup_fee: product.setup_fee,
    is_preorder: product.is_preorder,
    preorder_days: product.preorder_days,
    cpu_group: product.cpu_group,
    network_spec: product.network_spec,
    ram_type: product.ram_type,
    storage_spec: product.storage_spec,
    location_remaining: product.location_remaining,
  };
}
