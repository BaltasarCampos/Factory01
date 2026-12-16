// The sessions' login (T061, Owner decision 2026-12-16). Each session has an empty config folder of
// its own, which is not logged in, so it gets the Owner's token from `claude setup-token`, saved in
// `~/.factory/claude-token`. The factory passes it in claude's environment alone and never writes
// it anywhere. Every session shares it, so a token Claude Code refuses stops them all: the factory
// notes which file it was, by its identity and never its content, and launches nothing until that
// file changes.
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { visible } from '../../notify/summary.js';

/** The alert's kind, the same for the session that was refused and each pass after it. */
export const LOGIN_KIND = 'claude-token';

const tokenFile = (home: string) => join(home, '.factory', 'claude-token');
const refusedFile = (home: string) => join(home, '.factory', 'claude-token-refused');
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

const howTo = (file: string) =>
  `create a token with claude setup-token, then save it alone in that file with mode 0600: rm -f ${file}; (umask 077; cat > ${file}), paste the token, press Ctrl-D`;

export type Login =
  /** `saved` tells this file from a later one; `refused` is why it was, should claude refuse it. */
  | { ok: true; token: string; saved: string; refused: string }
  | { ok: false; reason: string; kind?: typeof LOGIN_KIND };

/**
 * The token, only from a regular file of the Owner's with mode 0600, never a symlink, and one
 * Claude Code has not refused. Only a missing file reads as not there; any other failure says so.
 */
export function claudeLogin(home: string): Login {
  const file = tokenFile(home);
  const no = (what: string) => ({
    ok: false as const,
    reason: `sessions log in with the token in ${file}, which ${what}; ${howTo(file)}`,
  });
  let text: string;
  let saved: string;
  let modified: Date;
  try {
    const found = lstatSync(file);
    if (found.isSymbolicLink()) return no('is a symlink');
    if (!found.isFile()) return no('is not a regular file');
    if (found.uid !== process.getuid?.()) return no('is not yours');
    const mode = found.mode & 0o7777;
    if (mode !== 0o600) return no(`has mode 0${mode.toString(8)}, not 0600`);
    // O_NOFOLLOW and the second look: the file read is the one checked.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const open = fstatSync(fd);
      if (open.ino !== found.ino || open.dev !== found.dev) return no('changed while it was read');
      text = readFileSync(fd, 'utf8').trim();
      saved = [open.dev, open.ino, open.mtimeMs, open.size].join(':');
      modified = open.mtime;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (errno(err) === 'ENOENT') return no('is not there');
    return no(`cannot be read (${visible(String(errno(err)))})`);
  }
  if (!/^[\x21-\x7e]+$/.test(text)) return no('does not hold one token alone');
  // The date it was saved, so each token refused is alerted, not only the first ever.
  const refused = `Claude Code refused the token in ${file}, saved ${modified.toISOString()}, so no session starts until that file changes; ${howTo(file)}`;
  try {
    if (readFileSync(refusedFile(home), 'utf8') === saved)
      return { ok: false, reason: refused, kind: LOGIN_KIND };
  } catch (err) {
    if (errno(err) !== 'ENOENT') {
      const why = `${refusedFile(home)} cannot be read (${visible(String(errno(err)))})`;
      return { ok: false, reason: `${why}; remove it, then run the factory again` };
    }
  }
  return { ok: true, token: text, saved, refused };
}

/** Records that Claude Code refused the token file `saved` names, replacing any earlier note. */
export function refuseLogin(home: string, saved: string): void {
  const temp = `${refusedFile(home)}.${randomUUID()}.tmp`;
  writeFileSync(temp, saved, { flag: 'wx', mode: 0o600 });
  renameSync(temp, refusedFile(home));
}

/** The `error` values of an assistant line that say the login itself was refused. */
const REFUSALS = ['authentication_failed', 'oauth_org_not_allowed'];

/**
 * Whether a session's `stream-json` says Claude Code refused its login: an assistant line with
 * such an error, or a result with API status 401, and no successful result after it. From Claude
 * Code's documentation; T061's (124) probe records the real stream.
 */
export function loginRefused(stdout: string): boolean {
  let refused = false;
  for (const line of stdout.split('\n')) {
    let m: Record<string, unknown> | null;
    try {
      m = JSON.parse(line) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    if (m?.type === 'assistant' && REFUSALS.includes(m.error as string)) refused = true;
    if (m?.type !== 'result') continue;
    if (m.is_error === false) return false;
    if (m.api_error_status === 401) refused = true;
  }
  return refused;
}
