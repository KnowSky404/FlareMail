import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dir, '..');
const domain = 'src/lib/domain';
const domainRoot = resolve(root, domain);

test('mail domain modules have no dependencies on routes or platform code', () => {
  const violations: string[] = [];
  for (const file of new Bun.Glob(`${domain}/mail/**/*.{ts,js}`).scanSync({ cwd: root, onlyFiles: true })) {
    if (file.endsWith('.test.ts')) continue;
    const source = readFileSync(resolve(root, file), 'utf8');
    const { importedFiles } = ts.preProcessFile(source, true, true);
    for (const { fileName: specifier } of importedFiles) {
      const target = specifier.startsWith('.') ? resolve(root, dirname(file), specifier)
        : specifier.startsWith('$lib/') ? resolve(root, 'src/lib', specifier.slice('$lib/'.length))
        : specifier;
      if (target !== domainRoot && !target.startsWith(domainRoot + sep)) violations.push(`${file} imports ${specifier}`);
    }
  }
  expect(violations).toEqual([]);
});

test.skipIf(!existsSync(resolve(root, '.git')))('private configuration stays ignored and untracked', () => {
  const privatePaths = [
    '.env', '.env.local', '.dev.vars', '.dev.vars.local',
    'cloudflare.deploy.json', 'cloudflare.preview.json', 'cloudflare.test.private.json'
  ];
  const ignored = Bun.spawnSync(['git', 'check-ignore', '--no-index', '-z', '--stdin'], {
    cwd: root, stdin: Buffer.from(privatePaths.join('\0') + '\0')
  });
  expect(ignored.exitCode, ignored.stderr.toString()).toBe(0);
  expect(ignored.stdout.toString().split('\0').filter(Boolean)).toEqual(privatePaths);

  const tracked = Bun.spawnSync(['git', 'ls-files', '--cached', '--ignored', '--exclude-from=.gitignore', '-z'], { cwd: root });
  expect(tracked.exitCode, tracked.stderr.toString()).toBe(0);
  expect(tracked.stdout.toString().split('\0').filter(Boolean)).toEqual([]);
});
