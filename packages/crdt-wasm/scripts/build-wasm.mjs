// Builds the Rust CRDT for wasm32 and generates the JavaScript bindings into dist/wasm.
//
// Requires cargo with the wasm32-unknown-unknown target and a wasm-bindgen CLI whose
// version matches the wasm-bindgen crate in Cargo.lock. With --optional, a missing
// toolchain is reported and skipped (the tests then skip too) unless
// MERGELINE_REQUIRE_WASM=1 is set, which CI does in the Rust job. Compile errors
// always fail the build.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageDir, '../..');
const outDir = join(packageDir, 'dist', 'wasm');
const optional = process.argv.includes('--optional') && process.env.MERGELINE_REQUIRE_WASM !== '1';

function run(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: 'inherit' });
  return result.status === 0;
}

function available(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: 'ignore' });
  return result.status === 0;
}

function hasWasmTarget() {
  // Without rustup the target cannot be checked here; cargo reports it if it is missing.
  if (!available('rustup', ['--version'])) return true;
  const result = spawnSync('rustup', ['target', 'list', '--installed'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return result.status === 0 && result.stdout.includes('wasm32-unknown-unknown');
}

const missing = [
  ['cargo', ['--version']],
  ['wasm-bindgen', ['--version']],
]
  .filter(([command, args]) => !available(command, args))
  .map(([command]) => command);
if (missing.length === 0 && !hasWasmTarget()) missing.push('the wasm32-unknown-unknown target');

if (missing.length > 0) {
  const names = missing.join(', ');
  if (optional) {
    console.warn(`crdt-wasm: ${names} not found, skipping the WebAssembly build.`);
    process.exit(0);
  }
  console.error(`crdt-wasm: ${names} not found. Install the Rust toolchain and wasm-bindgen-cli.`);
  process.exit(1);
}

// The prerequisites are present, so a failing build is a real error even with --optional.
const built = run('cargo', [
  'build',
  '--release',
  '--locked',
  '--target',
  'wasm32-unknown-unknown',
  '-p',
  'mergeline-crdt-wasm',
]);
if (!built) process.exit(1);

mkdirSync(outDir, { recursive: true });
const wasm = join(
  repoRoot,
  'target',
  'wasm32-unknown-unknown',
  'release',
  'mergeline_crdt_wasm.wasm',
);
const bound = run('wasm-bindgen', [
  '--target',
  'web',
  '--out-dir',
  outDir,
  '--out-name',
  'mergeline_crdt',
  wasm,
]);
process.exit(bound ? 0 : 1);
