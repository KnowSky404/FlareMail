import { createDeployInvocation, normalizeDeployArguments } from './deploy-command';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { nativePreviewName, pinCloudflareReleaseIdentity } from './shared-inbound-preview';
import { checkPreInboundRelease, defaultStatePath, localStateArgs, projectRoot, readCloudflareTarget } from './cloudflare-target';
import { assertReleaseHistory } from './release-version';

const [command, ...args] = process.argv.slice(2);
const cwd = command === 'build' || command === 'preview' || command === 'deploy' || command === 'pre' || command === 'dry-run' ? join(projectRoot, 'worker') : projectRoot;
const mode = command === 'deploy' ? 'production' : command === 'pre' ? 'preview' : 'development';
const environment: Record<string, string | undefined> = { ...process.env, FLAREMAIL_STATE_DIR: process.env.FLAREMAIL_STATE_DIR ?? defaultStatePath };
if (command === 'dry-run' || command === 'typegen') {
  environment.FLAREMAIL_CF_CONFIG = join(projectRoot, 'cloudflare.local.json');
  delete environment.FLAREMAIL_E2E;
}
async function run(argv: string[], workingDirectory = cwd) {
  const child = Bun.spawn(argv, {
    cwd: workingDirectory, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
    env: environment
  });
  const code = await child.exited;
  if (code !== 0) process.exit(code);
}
if (command === 'typegen') {
  const output = join(projectRoot, '.cloudflare/types/index.d.ts');
  const before = args.includes('--check') ? await readFile(join(projectRoot, 'worker-configuration.d.ts'), 'utf8') : null;
  await run(['cf', 'workers', 'types', '--mode', 'development']);
  const types = (await readFile(output, 'utf8'))
    .replaceAll('cf/config', '@cloudflare/config/public')
    .replaceAll('../../cloudflare.config', './cloudflare.config');
  if (before !== null && types !== before) throw new Error('Worker binding types are stale; run bun run cf:typegen.');
  if (before === null) await writeFile(join(projectRoot, 'worker-configuration.d.ts'), types);
} else if (command === 'migrate') {
  const unknown = args.find((argument) => !['--remote', '--dry-run', '--inbound-routing'].includes(argument));
  if (unknown) throw new Error(`Unknown migration option: ${unknown}`);
  const remote = args.includes('--remote');
  const inboundRouting = args.includes('--inbound-routing');
  if (remote && inboundRouting) throw new Error('PRE_INBOUND_RELEASE_GUARDS_REQUIRED');
  // A target's own configuration does not prove that every deployed writer,
  // including production writers of a shared PRE database, is compatible.
  // Until a separately reviewed remote apply path exists, keep this general
  // command read-only; neither an environment flag nor a target can unlock it.
  if (remote && !args.includes('--dry-run')) {
    throw new Error('REMOTE_MIGRATION_APPLY_BLOCKED: use --dry-run to inspect the plan. A separate authorized migration procedure must verify the exact account/database, source, all active readers/writers and recovery point.');
  }
  const target = readCloudflareTarget(process.env.FLAREMAIL_CF_CONFIG ?? (remote ? 'cloudflare.deploy.json' : 'cloudflare.local.json'), remote);
  const databaseId = inboundRouting ? target.inboundRouting?.databaseId : target.databaseId;
  if (!databaseId) throw new Error('INBOUND_ROUTING_CONFIGURATION_INVALID');
  await run(['cf', 'd1', 'migrations', 'apply', databaseId, '--dir', join(projectRoot, inboundRouting ? 'routing-migrations' : 'migrations'),
    ...(args.includes('--dry-run') ? ['--dry-run'] : []), ...(remote ? [] : localStateArgs())]);
} else if (command === 'build') {
  await run(['cf', 'build', '--mode', mode]);
} else if (command === 'preview') {
  await run(['cf', 'dev', '--mode', mode]);
} else if (command === 'dry-run') {
  // Force the public target for both stages; never consume a private PRE build.
  await run(['bun', 'run', 'build:app'], projectRoot);
  await run(['cf', 'build', '--mode', 'development']);
  const invocation = createDeployInvocation('dry-run', environment);
  await run([invocation.command, ...invocation.args]);
} else if (command === 'deploy' || command === 'pre') {
  assertReleaseHistory(projectRoot);
  for (const key of ['FLAREMAIL_INBOUND_PREVIEW_PREFLIGHT', 'FLAREMAIL_INBOUND_PRODUCTION_PREFLIGHT']) {
    if (environment[key]) process.env[key] = environment[key] = resolve(environment[key]);
  }
  const forwardedArgs = normalizeDeployArguments(args);
  const target = readCloudflareTarget(process.env.FLAREMAIL_CF_CONFIG ?? (command === 'deploy' ? 'cloudflare.deploy.json' : 'cloudflare.preview.json'), true);
  const sharedPreview = command === 'pre' && Boolean(target.inboundRouting);
  const previewArgs = forwardedArgs.filter(argument => argument !== '--dry-run');
  if (sharedPreview && (previewArgs.length !== 2 || previewArgs[0] !== '--preview-name' || previewArgs[1] !== nativePreviewName)) {
    throw new Error(`Shared inbound PRE must deploy to ${nativePreviewName} through a fresh build.`);
  }
  pinCloudflareReleaseIdentity(cwd, !target.inboundRouting);
  environment.CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
  environment.CLOUDFLARE_AUTH_PROFILE = process.env.CLOUDFLARE_AUTH_PROFILE;
  const release = checkPreInboundRelease(target, sharedPreview);
  if (release?.kind === 'production' &&
      forwardedArgs.some(argument => /^--secrets-file(?:=|$)/u.test(argument))) {
    throw new Error('INBOUND_PRODUCTION_CUTOVER_CANNOT_UPLOAD_SECRETS');
  }
  const invocation = createDeployInvocation('deploy', environment, args);
  await run(command === 'deploy' ? [invocation.command, ...invocation.args] : ['cf', 'previews', 'deploy', '--mode', mode, ...forwardedArgs]);
} else throw new Error('Usage: bun scripts/cloudflare.ts <build|preview|typegen|migrate|dry-run|deploy|pre>');
