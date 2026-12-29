/**
 * cf's generated binding/runtime contract is authoritative. These
 * optional fields are deployment-only vars/secrets intentionally absent from
 * the public local cloudflare.local.json target and are kept as a narrow extension.
 */
declare global {
  interface CloudflareEnv extends Pick<Cloudflare.Env, 'DB' | 'BUCKET' | 'ASSETS'> {
    APP_VERSION?: string;
    AI_ENABLED?: string;
    AI_API_FORMAT?: string;
    AI_SETTINGS_KEY?: string;
    AI_PROVIDER?: string;
    AI_BASE_URL?: string;
    AI_MODEL?: string;
    AI_API_KEY?: string;
    AI_TIMEOUT_MS?: string;
    AI_MAX_INPUT_CHARS?: string;
    SEARCH_PROOF_SIGNING_KEY?: string;
    AUTH_MODE?: string;
    ACCESS_ISSUER?: string;
    ACCESS_AUDIENCE?: string;
    ACCESS_JWKS_URL?: string;
    ACCESS_ALLOWED_SUBJECT?: string;
    ACCESS_OWNER_USER_ID?: string;
    RESEND_API_KEY?: string;
    /** Confirmed real-v2 only; absent by default, never a legacy gateway. */
    REAL_V2_ENABLED?: string;
    REAL_V2_OWNER_USER_ID?: string;
    REAL_V2_PROVIDER?: string;
    REAL_V2_RESEND_API_KEY?: string;
    REAL_V2_WEBHOOK_ENABLED?: string;
    REAL_V2_RESEND_WEBHOOK_SECRET?: string;
    DEV_FAKE_SERVICES?: string;
    USE_FAKE_SERVICES?: string;
    FLAREMAIL_CLOUDFLARE_API_TOKEN?: string;
    FLAREMAIL_CLOUDFLARE_ROUTING_MODE?: string;
    /** Legacy runtime secrets for existing deployments. */
    CLOUDFLARE_EMAIL_ROUTING_READ_TOKEN?: string;
    CLOUDFLARE_EMAIL_ROUTING_TOKEN?: string;
    CLOUDFLARE_ACCOUNT_ID?: string;
    CLOUDFLARE_API_TOKEN?: string;
    /** Server-controlled target for domains enrolled through the workspace. */
    MAIL_IDENTITY_WORKER_NAME?: string;
    MAIL_IDENTITY_ACCOUNT_ID?: string;
    /** Legacy outbound sender alias retained for the compatibility send API. */
    MAIL_FROM?: string;
    RESEND_API_BASE_URL?: string;
    RESEND_TIMEOUT_MS?: string;
    RESEND_WEBHOOK_SECRET?: string;
    TELEGRAM_BOT_TOKEN?: string;
    TELEGRAM_WEBHOOK_SECRET?: string;
    TELEGRAM_ENABLED?: string;
    TELEGRAM_BOT_USERNAME?: string;
    TELEGRAM_TIMEOUT_MS?: string;
    APP_BASE_URL?: string;
    MCP_PUBLIC_URL?: string;
    MCP_ALLOWED_REDIRECT_URIS?: string;
  }
}

type GeneratedCloudflareEnv = Cloudflare.Env & globalThis.CloudflareEnv;
type FlexibleGeneratedCloudflareEnv = {
  [Key in keyof GeneratedCloudflareEnv]?: GeneratedCloudflareEnv[Key] extends string
    ? string
    : GeneratedCloudflareEnv[Key];
};

/** Keep D1/R2 required while allowing isolated tests and secret-only deploy vars. */
export type CloudflareEnv = Omit<FlexibleGeneratedCloudflareEnv, 'DB' | 'BUCKET'> &
  Pick<GeneratedCloudflareEnv, 'DB' | 'BUCKET'>;
