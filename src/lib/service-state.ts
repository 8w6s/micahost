export interface ServiceStateInput {
  id: string;
  kind?: string | null;
  panel_type?: string | null;
  status?: string | null;
  is_demo?: number | null;
  expires_at?: number | null;
  proxmox_node?: string | null;
  proxmox_vmid?: number | string | null;
  docker_container_id?: string | null;
  infra_node_id?: string | null;
  ip_address?: string | null;
  hostname?: string | null;
  management_url?: string | null;
}

/**
 * Single source of truth for whether a VPS has been linked to usable
 * infrastructure: Proxmox VM, managed Docker container, or a direct/NAT SSH host.
 */
export function isVpsProvisioned(service: Pick<
  ServiceStateInput,
  'proxmox_node' | 'proxmox_vmid' | 'docker_container_id' | 'infra_node_id' | 'ip_address'
>): boolean {
  return Boolean(
    (service.proxmox_node && service.proxmox_vmid) ||
    (service.docker_container_id && service.infra_node_id) ||
    service.ip_address?.trim()
  );
}

/** True when an active VPS still has no usable VM, container, or IP/host assigned. */
export function serviceNeedsInfrastructure(service: ServiceStateInput): boolean {
  const isVps = service.panel_type === 'vps' || (!service.panel_type && service.kind === 'vps');
  return isVps && service.status === 'active' && !isVpsProvisioned(service);
}

/** True when a non-demo service is active, unexpired, and ready to use. */
export function isServiceActiveReady(service: ServiceStateInput, now = Date.now()): boolean {
  return (
    service.is_demo !== 1 &&
    service.status === 'active' &&
    typeof service.expires_at === 'number' &&
    service.expires_at > now &&
    !serviceNeedsInfrastructure(service)
  );
}

/** True when a non-demo service is pending/provisioning or missing infrastructure. */
export function isServicePending(service: ServiceStateInput): boolean {
  return (
    service.is_demo !== 1 &&
    (['pending', 'provisioning'].includes(service.status ?? '') || serviceNeedsInfrastructure(service))
  );
}

/** Canonical link target for opening a service's management/control view. */
export function getServicePanelHref(
  service: Pick<ServiceStateInput, 'id' | 'panel_type' | 'management_url' | 'docker_container_id' | 'infra_node_id'> & { pterodactyl_identifier?: string | null },
): string {
  const externalUrl = service.management_url?.trim() ?? '';
  if (!service.pterodactyl_identifier && !(service.docker_container_id && service.infra_node_id) && service.panel_type === 'web' && /^https?:\/\//i.test(externalUrl)) {
    return externalUrl;
  }
  return `/panel/${service.id}/`;
}
