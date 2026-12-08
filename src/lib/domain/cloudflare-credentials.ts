export const cloudflareRuntimeSecret = 'FLAREMAIL_CLOUDFLARE_API_TOKEN';
export const cloudflareRoutingMode = 'FLAREMAIL_CLOUDFLARE_ROUTING_MODE';

export function usesSharedRoutingCredential(mode: string | undefined) {
  return mode === 'read' || mode === 'manage';
}
