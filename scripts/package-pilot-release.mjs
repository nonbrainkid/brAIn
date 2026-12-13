import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createGzip } from 'node:zlib';
import { pilotReleaseSourceFingerprint } from './pilot-release-source.mjs';

const command = promisify(execFile);
const transferFiles = [
  'compose.pilot.yaml',
  'compose.pilot.https.yaml',
  'compose.pilot.release.yaml',
  'deploy/Caddyfile',
  'deploy/PILOT-RELEASE.md',
  'deploy/pilot-settings.env.example',
  'deploy/verify-pilot-release.sh',
  'scripts/check-pilot-admission.mjs',
  'scripts/check-pilot-config.mjs',
  'scripts/check-pilot-public.mjs',
];
const checksummedFiles = [...transferFiles, 'app-image.tar.gz', 'release.env', 'release.json'].sort();
const archiveFiles = [...checksummedFiles, 'SHA256SUMS'];
const releasePattern = /^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/u;
const hashPattern = /^[0-9a-f]{64}$/u;
const imageIdPattern = /^sha256:[0-9a-f]{64}$/u;
const imageConfigPath = /^(?:blobs\/sha256\/[0-9a-f]{64}|[0-9a-f]{64}\.json)$/u;
const toolOptions = { timeout: 180_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true };

async function mustNotExist(path) {
  try {
    await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`Release output already exists: ${path}`);
}

async function fileHash(path) {
  const checksum = createHash('sha256');
  for await (const chunk of createReadStream(path)) checksum.update(chunk);
  return checksum.digest('hex');
}

async function saveImage(image, platform, path) {
  const signal = AbortSignal.timeout(toolOptions.timeout);
  const docker = spawn('docker', ['image', 'save', '--platform', platform, image], {
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, signal,
  });
  const finished = new Promise((resolve, reject) => {
    docker.once('error', reject);
    docker.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('Docker did not finish saving the selected image.'));
    });
  });
  const copied = pipeline(docker.stdout, createGzip(), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
  try {
    await Promise.all([finished, copied]);
  } catch (error) {
    docker.kill();
    await Promise.allSettled([finished, copied]);
    throw error;
  }
}

async function checkSavedImage(path, image, imageId) {
  const { stdout } = await command('tar', ['-xOzf', path, 'manifest.json'], { ...toolOptions, encoding: 'utf8' });
  const manifest = JSON.parse(stdout);
  if (!Array.isArray(manifest) || manifest.length !== 1 || manifest[0]?.RepoTags?.length !== 1
    || manifest[0].RepoTags[0] !== image || !imageConfigPath.test(manifest[0].Config)) {
    throw new Error('Saved Docker archive does not contain exactly the selected application image and tag.');
  }
  const config = await command('tar', ['-xOzf', path, manifest[0].Config], { ...toolOptions, encoding: 'buffer' });
  if (`sha256:${createHash('sha256').update(config.stdout).digest('hex')}` !== imageId) {
    throw new Error('Saved Docker archive configuration does not match the recorded image ID.');
  }
}

async function archiveBundle(bundle, path) {
  await command('tar', ['-cf', path, '-C', bundle, ...archiveFiles], toolOptions);
  const { stdout } = await command('tar', ['-tf', path], { ...toolOptions, encoding: 'utf8' });
  const listed = stdout.trimEnd().split(/\r?\n/u).sort();
  const expected = [...archiveFiles].sort();
  if (listed.length !== expected.length || listed.some((path, index) => path !== expected[index])) {
    throw new Error('The release archive contains entries outside its file allowlist.');
  }
}

async function publishRelease(staging, destination, archive, checksum) {
  const linked = [];
  try {
    for (const path of [archive, checksum]) {
      await link(join(staging, path.name), path.destination);
      linked.push(path.destination);
    }
    await mustNotExist(destination);
    await rename(join(staging, 'bundle'), destination);
  } catch (error) {
    await Promise.all(linked.map((path) => unlink(path)));
    throw error;
  }
}

async function packageRelease(releaseId, arch) {
  const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const platform = `linux/${arch}`;
  const image = `brain-pilot-release:${releaseId}-${arch}`;
  const [{ stdout }, sourceFingerprint] = await Promise.all([
    command('docker', ['image', 'inspect', image], { ...toolOptions, encoding: 'utf8' }),
    pilotReleaseSourceFingerprint(root),
  ]);
  const [record] = JSON.parse(stdout);
  const { Id: imageId, Os: os, Architecture: architecture, Config: config } = record;
  if (os !== 'linux' || architecture !== arch || !imageIdPattern.test(imageId)) {
    throw new Error(`The selected image is not a verified ${platform} image.`);
  }
  if (!hashPattern.test(sourceFingerprint) || config?.Labels?.['org.brain.release.source'] !== sourceFingerprint
    || config.Labels['org.brain.release.id'] !== releaseId) {
    throw new Error('The selected image labels do not match this release ID and the current application source.');
  }

  const basename = `brain-pilot-${releaseId}-linux-${arch}`;
  const output = join(root, '.runtime', 'pilot-releases');
  const destination = join(output, basename);
  const archive = { name: `${basename}.tar`, destination: `${destination}.tar` };
  const checksum = { name: `${archive.name}.sha256`, destination: `${archive.destination}.sha256` };
  await mkdir(output, { recursive: true });
  if (await realpath(output) !== output) throw new Error('Release output must stay within the workspace.');
  await Promise.all([destination, archive.destination, checksum.destination].map(mustNotExist));

  const staging = await mkdtemp(join(output, '.building-'));
  try {
    const bundle = join(staging, 'bundle');
    await Promise.all(['deploy', 'scripts'].map(directory => mkdir(join(bundle, directory), { recursive: true })));
    await Promise.all(transferFiles.map(async (relative) => {
      const source = join(root, relative);
      if (!(await lstat(source)).isFile() || await realpath(source) !== source) {
        throw new Error(`Release input must be a regular workspace file: ${relative}`);
      }
      const target = join(bundle, relative);
      if (relative === 'deploy/verify-pilot-release.sh') {
        const text = (await readFile(source, 'utf8')).replaceAll('\r\n', '\n');
        await writeFile(target, text, { flag: 'wx', mode: 0o755 });
      } else {
        await copyFile(source, target);
      }
    }));

    const imagePath = join(bundle, 'app-image.tar.gz');
    const manifest = { releaseId, platform, image, imageId, sourceFingerprint };
    const environment = `PILOT_RELEASE_APP_IMAGE=${image}\nPILOT_RELEASE_IMAGE_ID=${imageId}\nPILOT_RELEASE_PLATFORM=${platform}\n`;
    await Promise.all([
      saveImage(image, platform, imagePath),
      writeFile(join(bundle, 'release.env'), environment, { flag: 'wx' }),
      writeFile(join(bundle, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' }),
    ]);
    await checkSavedImage(imagePath, image, imageId);
    const sums = await Promise.all(checksummedFiles.map(async (name) => `${await fileHash(join(bundle, name))}  ${name}`));
    await writeFile(join(bundle, 'SHA256SUMS'), sums.join('\n') + '\n', { flag: 'wx' });

    const archivePath = join(staging, archive.name);
    await archiveBundle(bundle, archivePath);
    const sha256 = await fileHash(archivePath);
    await writeFile(join(staging, checksum.name), `${sha256}  ${archive.name}\n`, { flag: 'wx' });
    await publishRelease(staging, destination, archive, checksum);
    return { ...manifest, bundle: destination, archive: archive.destination, checksum: checksum.destination, sha256 };
  } finally {
    if (dirname(staging) !== output) throw new Error('Unexpected release staging path.');
    await rm(staging, { recursive: true, force: true });
  }
}

const [releaseId, arch, ...extra] = process.argv.slice(2);
if (!releaseId || !releasePattern.test(releaseId) || !['amd64', 'arm64'].includes(arch) || extra.length) {
  console.error('Usage: node scripts/package-pilot-release.mjs <release-id> <amd64|arm64>');
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(await packageRelease(releaseId, arch)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
