import { usesSharedRoutingCredential } from '$lib/domain/cloudflare-credentials';
import type { CloudflareEnv } from './cloudflare';
import { isMailRoutingReadOnly, isPreviewRoutingReadOnly } from './mail-identities/ownership';

export function usageApiToken(env: CloudflareEnv) {
  return env.FLAREMAIL_CLOUDFLARE_API_TOKEN?.trim() ?? env.CLOUDFLARE_API_TOKEN?.trim();
}

function usesSharedRuntimeConfiguration(env: CloudflareEnv) {
  return env.FLAREMAIL_CLOUDFLARE_API_TOKEN !== undefined || env.FLAREMAIL_CLOUDFLARE_ROUTING_MODE !== undefined;
}

export function emailRoutingToken(env: CloudflareEnv, access: 'read' | 'write' = 'read') {
  if (access === 'write' ? isMailRoutingReadOnly(env) : isPreviewRoutingReadOnly(env)) return undefined;
  if (usesSharedRuntimeConfiguration(env)) {
    const mode = env.FLAREMAIL_CLOUDFLARE_ROUTING_MODE;
    if (access === 'write' ? mode === 'manage' : usesSharedRoutingCredential(mode)) return env.FLAREMAIL_CLOUDFLARE_API_TOKEN?.trim();
    return undefined;
  }
  const management = env.CLOUDFLARE_EMAIL_ROUTING_TOKEN?.trim();
  return (access === 'read' && env.CLOUDFLARE_EMAIL_ROUTING_READ_TOKEN?.trim()) || management;
}

export function emailRoutingAccountId(env: CloudflareEnv) {
  return usesSharedRuntimeConfiguration(env)
    ? env.CLOUDFLARE_ACCOUNT_ID?.trim()
    : env.MAIL_IDENTITY_ACCOUNT_ID?.trim();
}
