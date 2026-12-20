// The passed record as factory code reads it (T086, slice 28-5c-7c-1): the session can write where
// it lies, so it is never followed as a link nor waited on as a FIFO, and only a short regular
// file is read. Only a missing record is "not passed".
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { hasPassed, passedPath } from '../../src/hooks/session.js';
import { tempDir } from '../helpers/keys.js';

const ID = '00000000-0000-4000-8000-000000000001';
const RECORD = `${JSON.stringify({ session: ID })}\n`;

function passed() {
  const home = tempDir();
  const path = passedPath(home, ID);
  mkdirSync(dirname(path), { recursive: true });
  return { home, path };
}

describe('the passed record (T086, 28-5c-7c-1)', () => {
  it('passes a record naming the session, and a missing one is not passed', () => {
    const t = passed();
    expect(hasPassed(t.home, ID)).toBe(false);
    writeFileSync(t.path, RECORD);
    expect(hasPassed(t.home, ID)).toBe(true);
  });

  it('throws for a link, one to a record naming the session included', () => {
    const t = passed();
    const other = join(t.home, 'other.json');
    writeFileSync(other, RECORD);
    symlinkSync(other, t.path);
    expect(() => hasPassed(t.home, ID)).toThrow(/ELOOP/);
  });

  it('throws for a FIFO, never reading what a writer puts in it', () => {
    const t = passed();
    execFileSync('mkfifo', [t.path]);
    // A writer waiting on the FIFO, so that a read that does wait gets a record and ends.
    const writer = spawn('sh', ['-c', 'printf %s "$1" > "$2"', 'sh', RECORD, t.path]);
    onTestFinished(() => {
      writer.kill('SIGKILL');
    });
    expect(() => hasPassed(t.home, ID)).toThrow(/is not a regular file/);
  });

  it('reads a record of exactly the most a record holds, and refuses one byte more', () => {
    const t = passed();
    const pad = (size: number) => RECORD.trimEnd() + ' '.repeat(size - RECORD.trimEnd().length);
    writeFileSync(t.path, pad(4096));
    expect(hasPassed(t.home, ID)).toBe(true);
    writeFileSync(t.path, pad(4097));
    expect(() => hasPassed(t.home, ID)).toThrow(/too large/);
  });

  it('refuses a record longer than fstat said, never reading it whole', () => {
    // A file whose size is 0 until read, as one that grows after the check is.
    expect(statSync('/proc/self/maps').size).toBe(0);
    expect(() => hasPassed(tempDir(), ID, '/proc/self/maps')).toThrow(/too large/);
  });

  it.each<[string, (path: string) => void, RegExp]>([
    [
      'a folder',
      (path) => {
        mkdirSync(path);
      },
      /is not a regular file/,
    ],
    [
      'a file too large to be one',
      (path) => {
        writeFileSync(path, RECORD + ' '.repeat(5000));
      },
      /too large/,
    ],
  ])('throws for %s', (_name, make, why) => {
    const t = passed();
    make(t.path);
    expect(() => hasPassed(t.home, ID)).toThrow(why);
  });
});
