import { MockOvhClient } from '../ovh/client';
import { MockProvider } from './mock';
import { ManualProvider } from './manual';
import { OvhProvider, createOvhProvider } from './ovh';
import type { InfraProvider, ProviderCapabilities } from './types';

export * from './types';
export { MockProvider } from './mock';
export { ManualProvider, type ManualMachine } from './manual';
export { OvhProvider, createOvhProvider } from './ovh';

export interface ProviderDescriptor {
  id: string;
  label: string;
  kind: InfraProvider['kind'];
  /** True when real credentials/config exist (mock/manual always). */
  configured: boolean;
  capabilities: ProviderCapabilities;
}

/** Providers the admin can pick from. OVH is unconfigured (mock
 *  demo only) until env keys exist; ordering stays separately
 *  locked behind MICAHOST_OVH_ALLOW_ORDER. */
export function listProviderDescriptors(
  env: Record<string, string | undefined> = process.env,
): ProviderDescriptor[] {
  const ovh = createOvhProvider(env);
  const mockOvh = new OvhProvider(new MockOvhClient());
  return [
    {
      id: 'ovh', label: 'OVHcloud',
      kind: ovh?.kind ?? 'mock',
      configured: Boolean(ovh),
      capabilities: (ovh ?? mockOvh).capabilities,
    },
    {
      id: 'manual', label: 'Manual node', kind: 'manual',
      configured: true, capabilities: new ManualProvider().capabilities,
    },
    {
      id: 'mock', label: 'Mock provider', kind: 'mock',
      configured: true, capabilities: new MockProvider().capabilities,
    },
  ];
}

/** Resolve a provider by id. `ovh` without keys returns the mock
 *  client wrapped as OVH (demo provisioning, no money) — callers
 *  check `provider.kind === 'mock'` / descriptor.configured to
 *  label it. Unknown ids return null. */
export function resolveProvider(
  id: string,
  env: Record<string, string | undefined> = process.env,
): InfraProvider | null {
  if (id === 'ovh') return createOvhProvider(env) ?? new OvhProvider(new MockOvhClient());
  if (id === 'manual') return new ManualProvider();
  if (id === 'mock') return new MockProvider();
  return null;
}
