import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

test('bundled mail translation entry points load and expose their runtime API', async () => {
  const outdir = await mkdtemp(join(tmpdir(), 'flaremail-translation-artifacts-'));
  const source = resolve(import.meta.dir, '../src/lib/server/ai');
  try {
    await Bun.build({
      entrypoints: [join(source, 'input.ts'), join(source, 'provider.ts')],
      outdir,
      format: 'esm',
      target: 'bun'
    });
    const [input, provider] = await Promise.all([
      import(pathToFileURL(join(outdir, 'input.js')).href),
      import(pathToFileURL(join(outdir, 'provider.js')).href)
    ]);

    expect(typeof input.prepareMailAiTranslationBody).toBe('function');
    expect(typeof provider.createMailAiProvider).toBe('function');
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
});
