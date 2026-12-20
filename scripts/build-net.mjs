import { mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { requireAppleSilicon } from '../src/platform.ts';
import {
  loadSigningPolicy,
  NET_HELPER_ID,
  signingRequirement,
} from '../src/release-signing.ts';

const signing = loadSigningPolicy(resolve('build/signing-policy.json'));
const arch = process.argv[2] ?? process.arch;
requireAppleSilicon(arch);

const moduleDir = resolve('native', 'tailscale-net');
const directory = resolve('out', 'native', arch);
await mkdir(directory, { recursive: true });
const output = resolve(directory, 'ZoomTimeNet');

const tags = execFileSync('go', ['run', './cmd/tags'], {
  cwd: moduleDir,
  encoding: 'utf8',
}).trim();

execFileSync(
  'go',
  [
    'build',
    '-trimpath',
    '-tags',
    tags,
    '-ldflags',
    '-s -w',
    '-o',
    output,
    '.',
  ],
  {
    cwd: moduleDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      CGO_ENABLED: '0',
      GOOS: 'darwin',
      GOARCH: arch,
    },
  },
);

execFileSync(
  '/usr/bin/codesign',
  [
    '--force',
    '--sign',
    signing.certificateSha1,
    '--identifier',
    NET_HELPER_ID,
    '--requirements',
    '=designated => ' + signingRequirement(signing, NET_HELPER_ID),
    '--timestamp=none',
    output,
  ],
  { stdio: 'inherit' },
);

console.log(output);
