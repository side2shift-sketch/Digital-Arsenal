/* Digital Arsenal — Stage F1: Prepare Dedicated Firebase Hosting Public Directory
 *
 * Copies ONLY approved public frontend files into ./public:
 *   - index.html
 *   - manifest.webmanifest
 *   - sw.js
 *   - assets/**
 *
 * Strictly excludes data/*.json, server/, .env*, .sessions/, tests/, docs/, .git/, etc.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

export async function prepareFirebasePublic({ rootDir = ROOT_DIR, publicDir = PUBLIC_DIR } = {}) {
  await fs.rm(publicDir, { recursive: true, force: true });
  await fs.mkdir(publicDir, { recursive: true });

  for (const file of ['index.html', 'manifest.webmanifest', 'sw.js']) {
    await fs.copyFile(path.join(rootDir, file), path.join(publicDir, file));
  }

  await fs.cp(path.join(rootDir, 'assets'), path.join(publicDir, 'assets'), { recursive: true });
  return { publicDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { publicDir } = await prepareFirebasePublic();
  console.log(`Prepared Firebase Hosting public directory: ${publicDir}`);
}
