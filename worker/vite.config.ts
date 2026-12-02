import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkPreInboundRelease, defaultStatePath, projectRoot, readCloudflareTarget } from '../scripts/cloudflare-target.ts';
import { prepareAssets } from '../scripts/prepare-assets.mjs';
import { cloudflare } from '@cloudflare/vite-plugin';
import { fileURLToPath } from 'node:url';

export default defineConfig(({ command, mode }) => {
  const isReleaseMode = mode === 'production' || mode === 'preview';
  // Development targets for PRE inbound are served by cf dev only.
  if (command === 'build' && !isReleaseMode) {
    checkPreInboundRelease(readCloudflareTarget());
  }
  const { FLAREMAIL_E2E, FLAREMAIL_E2E_TLS_KEY_FILE: tlsKey, FLAREMAIL_E2E_TLS_CERT_FILE: tlsCert } = process.env;
  const https = FLAREMAIL_E2E === 'true' && tlsKey && tlsCert
    ? { key: readFileSync(tlsKey), cert: readFileSync(tlsCert) } : undefined;
  return {
    tsconfig: './tsconfig.json',
    server: { host: process.env.FLAREMAIL_DEV_HOST ?? '::', port: Number(process.env.FLAREMAIL_DEV_PORT ?? 8787), strictPort: true, https },
    resolve: { alias: [
      { find: '$lib', replacement: fileURLToPath(new URL('../src/lib', import.meta.url)) },
      { find: /^css-tree$/, replacement: 'css-tree/dist/csstree.esm' }
    ] },
    plugins: [cloudflare({
      persistState: { path: resolve(projectRoot, process.env.FLAREMAIL_STATE_DIR ?? defaultStatePath) },
      inspectorPort: false,
      types: { generate: false }
    })],
    publicDir: prepareAssets(),
    // Native release uploads can include generated maps and their embedded source.
    build: { sourcemap: !isReleaseMode }
  };
});
