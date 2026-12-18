// Собирает vendor/humanify и кладёт бинарник в bin/.
// Сборка ограничена 4 потоками, чтобы не занимать весь процессор.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const crate = path.join(root, 'vendor', 'humanify');
const exe = process.platform === 'win32' ? 'humanify.exe' : 'humanify';

const r = spawnSync('cargo', ['build', '--release', '-j', '4', '--manifest-path', path.join(crate, 'Cargo.toml')],
  { stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status ?? 1);

const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(crate, 'target');
fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
fs.copyFileSync(path.join(targetDir, 'release', exe), path.join(root, 'bin', exe));
console.log('humanify →', path.join(root, 'bin', exe));
