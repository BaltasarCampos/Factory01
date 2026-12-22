// A `pasta` on a PATH of the test's own that notes the folder the launcher gave it (its `-P`
// pid file's), then runs the real one: so a test finds the folder to look for, whatever else runs
// beside it. `fail` makes it refuse as a pasta that cannot give the network, and `mapGateway`
// leaves out `--no-map-gw`, the control for a row that shows the gateway kept out.
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tempDir } from './keys.js';

export function notedPasta({ fail = false, mapGateway = false } = {}) {
  const bin = tempDir('pasta-');
  const note = join(bin, 'folder');
  const real = spawnSync('sh', ['-c', 'command -v pasta'], { encoding: 'utf8' }).stdout.trim();
  const script = [
    '#!/bin/sh',
    `for a; do [ "$prev" = -P ] && dirname "$a" > ${note}; prev=$a; done`,
    ...(fail ? ['echo "pasta: no network here" >&2', 'exit 1'] : []),
    ...(mapGateway ? ['for a; do [ "$a" = --no-map-gw ] || set -- "$@" "$a"; shift; done'] : []),
    `exec ${real} "$@"`,
    '',
  ].join('\n');
  writeFileSync(join(bin, 'pasta'), script);
  chmodSync(join(bin, 'pasta'), 0o755);
  return { bin, folder: () => readFileSync(note, 'utf8').trim(), at: dirname(note) };
}
