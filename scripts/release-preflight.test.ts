import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkBunRuntime, renderHuman, runCommand, runPreflight, type CommandRunner } from './release-preflight';

const successfulCommands: CommandRunner = async (_executable, args) => {
  if (args.includes('search:index')) return { exitCode: 0, stdout: JSON.stringify({ expectedDocuments: 0, projectedDocuments: 0, missingDocuments: 0, orphanedDocuments: 0 }) };
  if (args.includes('cleanup-report')) return { exitCode: 0, stdout: JSON.stringify({ queue: { pending: 0, processing: 0, retryable: 0, manualReview: 0, staleProcessing: 0 } }) };
  if (args.includes('maintenance')) return { exitCode: 0, stdout: JSON.stringify({ r2: {}, staleClaims: {}, deliveryReview: {} }) };
  return { exitCode: 0 };
};
const cleanGit = async () => ({ exitCode: 0, status: '', head: '0123456789abcdef0123456789abcdef01234567' });

describe('release preflight', () => {
  const bunMetadata = { packageManager: 'bun@1.4.2', engines: { bun: '>=1.4.0' } };

  test('generates cf binding types without inferring private dotenv secrets', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'flaremail-preflight-typegen-'));
    try {
      await writeFile(join(directory, '.env'), 'TYPEGEN_PRIVATE_SECRET=synthetic-fixture\n', { mode: 0o600 });
      const configLibrary = import.meta.resolve('@cloudflare/config/public');
      await writeFile(join(directory, 'cloudflare.config.ts'), `import { defineConfig, bindings } from ${JSON.stringify(configLibrary)};\nexport default defineConfig({ worker: { name: 'typegen-fixture', compatibilityDate: '2026-08-19', env: { APP_ENV: bindings.text('development') } } });\n`);
      const child = Bun.spawn(['cf', 'workers', 'types', '--include-runtime', 'false'], {
        cwd: directory, env: { PATH: process.env.PATH!, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false' }, stdout: 'pipe', stderr: 'pipe'
      });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code, stderr).toBe(0);
      const types = await readFile(join(directory, '.cloudflare/types/index.d.ts'), 'utf8');
      expect(types).toContain('interface Env');
      expect(types).not.toContain('TYPEGEN_PRIVATE_SECRET');
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 30_000);

  test('accepts stable local Bun versions independently of the CI baseline', () => {
    for (const version of ['1.4.0', '1.4.2', '1.4.3', '1.5.0', '2.0.0']) {
      expect(checkBunRuntime(bunMetadata, version)).toMatchObject({
        category: 'bun', status: 'PASS', details: { version, packageManager: 'bun@1.4.2', engine: '>=1.4.0' }
      });
    }
  });

  test('rejects unsupported or unstable runtimes with the required version in the report', () => {
    for (const version of ['1.3.99', '1.4.0-canary.1', '1.5.0-beta.1', '', 'invalid']) {
      const check = checkBunRuntime(bunMetadata, version);
      expect(check.status).toBe('FAIL');
      expect(check.summary).toContain('>=1.4.0');
      expect(check.details?.version).toBe(version);
    }
  });

  test('rejects missing or inconsistent Bun package metadata', () => {
    for (const metadata of [
      {}, { packageManager: 'npm@11.0.0', engines: { bun: '>=1.4.0' } },
      { packageManager: 'bun@1.3.0', engines: { bun: '>=1.4.0' } },
      { packageManager: 'bun@latest', engines: { bun: '>=1.4.0' } },
      { packageManager: 'bun@1.4.2', engines: { bun: 'invalid' } }
    ]) {
      expect(checkBunRuntime(metadata, '1.4.2').status).toBe('FAIL');
    }
  });

  test('is local/read-only and emits stable categories without running commands in unit mode', async () => {
    const report = await runPreflight({ runCommands: false, gitInspector: cleanGit });
    expect(report).toMatchObject({ version: 1, target: 'local', readOnly: true, ok: true });
    expect(report.checks.map(({ category }) => category)).toEqual(expect.arrayContaining([
      'git', 'bun', 'install', 'audit', 'config', 'bindings', 'schema', 'health', 'fts', 'cleanup',
      'checksum', 'claims', 'attachments', 'delivery', 'search', 'check', 'typegen', 'build'
    ]));
    expect(report.checks.find(({ category }) => category === 'fts')).toMatchObject({
      status: 'PASS', details: { dataState: 'not-checked', expectedDocuments: null, missingDocuments: null }
    });
    expect(report.checks.find(({ category }) => category === 'schema')).toMatchObject({
      status: 'PASS', details: { snapshotAligned: true }
    });
    expect(report.checks.find(({ category }) => category === 'health')).toMatchObject({
      status: 'PASS', details: { missingTables: [], authenticatedReadiness: true, minimalPublicLiveness: true }
    });
    expect(report.checks.find(({ category }) => category === 'config')).toMatchObject({
      status: 'PASS', details: {
        browserOriginPolicy: 'request-url',
        officialResendOrigin: 'https://api.resend.com',
        resendCredentialPresent: false,
        webhookCredentialPresent: false
      }
    });
    expect(JSON.stringify(report)).not.toMatch(/CLOUDFLARE_API_TOKEN|RESEND_API_KEY|COOKIE|mail\.example\.com|@example\.com/iu);
  });

  test('rejects real resources, populated secrets and compatibility drift in an example target', async () => {
    const root = await mkdtemp(join(tmpdir(), 'flaremail-public-targets-'));
    try {
      const paths = ['cloudflare.local.json', 'cloudflare.deploy.json.example', 'cloudflare.preview.json.example'];
      for (const path of paths) await writeFile(join(root, path), await readFile(new URL('../' + path, import.meta.url)));
      const path = join(root, 'cloudflare.preview.json.example');
      const example = JSON.parse(await readFile(path, 'utf8'));
      const mutations = [
        { databaseId: '11111111-1111-4111-8111-111111111111' },
        { bucket: 'example-active-bucket' },
        { compatibilityFlags: [] },
        { vars: { ...example.vars, RESEND_API_KEY: 'synthetic-unexpected-value' } },
      ];
      for (const change of mutations) {
        await writeFile(path, JSON.stringify({ ...example, ...change }));
        const report = await runPreflight({ projectRoot: root, runCommands: false, gitInspector: cleanGit });
        expect(report.checks.find(({ category }) => category === 'config')).toMatchObject({ status: 'FAIL' });
        expect(JSON.stringify(report)).not.toContain('synthetic-unexpected-value');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('fails a required command gate and keeps the human output classified', async () => {
    const report = await runPreflight({
      runCommands: true,
      gitInspector: cleanGit,
      commandRunner: async (_executable, args) => ({ exitCode: args.includes('build') ? 1 : 0 })
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find(({ category }) => category === 'build')).toMatchObject({ status: 'FAIL' });
    expect(renderHuman(report)).toContain('FAIL build:');
  });

  test('accepts successful injected command gates without touching production state', async () => {
    const report = await runPreflight({ runCommands: true, gitInspector: cleanGit, commandRunner: successfulCommands });
    expect(report.ok).toBe(true);
    expect(report.checks.filter(({ category }) => ['check', 'typegen', 'build'].includes(category)).map(({ status }) => status))
      .toEqual(['PASS', 'PASS', 'PASS']);
  });

  test('fails dirty Git state and executes frozen install plus search verification gates', async () => {
    const dirty = await runPreflight({ runCommands: false, gitInspector: async () => ({
      exitCode: 0, status: ' M package.json', head: '0123456789abcdef0123456789abcdef01234567'
    }) });
    expect(dirty.ok).toBe(false);
    expect(dirty.checks.find(({ category }) => category === 'git')).toMatchObject({ status: 'FAIL' });

    const calls: string[][] = [];
    const commandRunner: CommandRunner = async (_executable, args) => {
      calls.push(args);
      if (args.includes('search:index')) return { exitCode: 0, stdout: JSON.stringify({ expectedDocuments: 2, projectedDocuments: 2, missingDocuments: 0, orphanedDocuments: 0 }) };
      if (args.includes('cleanup-report')) return { exitCode: 0, stdout: JSON.stringify({ queue: { pending: 0, processing: 0, retryable: 0, manualReview: 0, staleProcessing: 0 } }) };
      if (args.includes('maintenance')) return { exitCode: 0, stdout: JSON.stringify({ r2: { cleanupQueueRows: 0, expiredAttachmentRows: 0 }, staleClaims: { candidates: 0 }, deliveryReview: { staleSubmitting: 0, expiredReviewRequired: 0 } }) };
      return { exitCode: 0 };
    };
    const report = await runPreflight({ runCommands: true, gitInspector: cleanGit, commandRunner });
    expect(report.ok).toBe(true);
    expect(calls.some((args) => args.includes('--frozen-lockfile'))).toBe(true);
    expect(calls.some((args) => args.includes('search:index'))).toBe(true);
    expect(calls.some((args) => args.includes('cleanup-report'))).toBe(true);
    expect(report.checks.find(({ category }) => category === 'search')).toMatchObject({
      status: 'PASS', details: { expectedDocuments: 2, missingDocuments: 0, orphanedDocuments: 0 }
    });
    expect(report.checks.find(({ category }) => category === 'cleanup')).toMatchObject({
      status: 'PASS', details: { backlog: 0, retryable: 0, manualReview: 0, staleJobs: 0 }
    });
  });
});
