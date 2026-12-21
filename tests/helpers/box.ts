// A session's box in a layout of the test's own (T086, slice 28-5c-7c-1), for tests that run the
// box without a launch.
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { boxArgs } from '../../src/dispatcher/launcher/box.js';
import { homeDir, tempDir } from './keys.js';

export function testBox() {
  const home = realpathSync(homeDir());
  const session = join(home, '.factory', 'sessions', randomUUID());
  for (const part of [join('box', 'config'), 'config'])
    mkdirSync(join(session, part), { recursive: true });
  const [clone, project] = ['clone', 'project'].map((name) => {
    mkdirSync(join(home, name));
    return join(home, name);
  }) as [string, string];
  const tmp = realpathSync(tempDir());
  // The factory's clone has a git folder of its own, the one part of it the box shows.
  mkdirSync(join(project, '.git', 'objects'), { recursive: true });
  const layout = { home, session, clone, project, tmp, files: [], tools: [], denied: [] };
  return { ...layout, args: boxArgs(layout) };
}
