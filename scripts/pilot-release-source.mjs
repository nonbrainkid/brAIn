import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// These paths match the application build inputs in Dockerfile and .dockerignore.
const inputs = ['.dockerignore', 'Dockerfile', 'migrations', 'package-lock.json', 'package.json', 'src', 'test', 'tsconfig.json'];

export async function pilotReleaseSourceFingerprint(root) {
  const hash = createHash('sha256');
  async function add(relativePath) {
    const path = resolve(root, relativePath);
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await add(`${relativePath}/${name}`);
      return;
    }
    if (!stat.isFile()) throw new Error(`Unexpected pilot source input type: ${relativePath}`);
    const bytes = await readFile(path);
    hash.update(JSON.stringify([relativePath, bytes.length]) + '\n');
    hash.update(bytes);
  }
  for (const path of inputs) await add(path);
  return hash.digest('hex');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(await pilotReleaseSourceFingerprint(fileURLToPath(new URL('../', import.meta.url))));
}
