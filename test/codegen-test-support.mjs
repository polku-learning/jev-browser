import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TSC_BIN = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const BIOME_BIN = join(REPO_ROOT, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');

export function verifyGeneratedPlaywrightFiles(t, cases) {
  const cacheRoot = join(REPO_ROOT, 'node_modules', '.cache');
  mkdirSync(cacheRoot, { recursive: true });
  const tscDir = mkdtempSync(join(cacheRoot, 'jev-codegen-'));
  const biomeDir = mkdtempSync(join(tmpdir(), 'jev-codegen-biome-'));
  t.after(() => {
    rmSync(tscDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
    rmSync(biomeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
  });

  const repoBiome = JSON.parse(readFileSync(join(REPO_ROOT, 'biome.json'), 'utf8'));
  writeFileSync(
    join(biomeDir, 'biome.json'),
    JSON.stringify({
      ...repoBiome,
      vcs: { enabled: false },
      files: { includes: ['**/*.spec.ts'] },
      overrides: [],
    }),
    'utf8',
  );

  const tscFiles = [];
  const biomeFiles = [];
  for (const [name, code] of cases) {
    assert.doesNotMatch(code, /\bRecord<[^>\n]*\bany\b/, `${name}: must not emit Record<..., any>`);
    assert.doesNotMatch(code, /:\s*[^=\n]*\bany\b/, `${name}: must not emit explicit any`);
    const tscFile = join(tscDir, `${name}.spec.ts`);
    const biomeFile = join(biomeDir, `${name}.spec.ts`);
    writeFileSync(tscFile, code, 'utf8');
    writeFileSync(biomeFile, code, 'utf8');
    tscFiles.push(tscFile);
    biomeFiles.push(biomeFile);
  }

  const biome = spawnSync(
    process.execPath,
    [BIOME_BIN, 'lint', '--error-on-warnings', '--config-path', biomeDir, ...biomeFiles],
    { cwd: biomeDir, encoding: 'utf8' },
  );
  assert.equal(biome.status, 0, `biome lint failed:\n${biome.stdout}\n${biome.stderr}`);

  execFileSync(
    process.execPath,
    [TSC_BIN, '--ignoreConfig', '--noEmit', '--strict', '--noUncheckedIndexedAccess', '--skipLibCheck', ...tscFiles],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
}
