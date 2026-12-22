// The session's box has a network of its own (T061 (122), slice 28-5c-7d-1; Owner decision
// 2026-12-21): pasta gives it the internet and the host's resolver, and nothing listening on the
// host, with the real bwrap and pasta, as CI installs them. Each row that shows something kept out
// has a control that reaches it: the probe on the host, and pasta without `--no-map-gw`.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DNS_FORWARD } from '../../src/ci/network.js';
import { boxArgs } from '../../src/dispatcher/launcher/box.js';
import { runProcess } from '../../src/dispatcher/launcher/local.js';
import { testBox } from '../helpers/box.js';
import { notedPasta } from '../helpers/pasta.js';

let host: Server;
let local: Server;
const ABSTRACT = `\0factory-box-${randomUUID()}`;
beforeAll(async () => {
  host = createServer((s) => s.end()).listen(0, '127.0.0.1');
  local = createServer((s) => s.end()).listen(ABSTRACT);
  await Promise.all([once(host, 'listening'), once(local, 'listening')]);
});
afterAll(() => {
  host.close();
  local.close();
});

/** What a process reaches, as JSON: the host's listeners, by loopback and by the default gateway. */
const REACH = () => `
const net = require('node:net'), fs = require('node:fs'), dgram = require('node:dgram');
const reach = (to) => new Promise((ok) => {
  const s = net.connect(to);
  s.setTimeout(4000);
  s.on('connect', () => { s.destroy(); ok(true); });
  s.on('error', () => ok(false));
  s.on('timeout', () => { s.destroy(); ok(false); });
});
const route = fs.readFileSync('/proc/net/route', 'utf8').split('\\n').map((r) => r.split('\\t'))
  .find((r) => r[1] === '00000000');
const via = route === undefined ? undefined : Buffer.from(route[2], 'hex').reverse().join('.');
// Any answer to a DNS query for a name that does not exist: pasta forwards it to the host's resolver.
const asks = () => new Promise((ok) => {
  const socket = dgram.createSocket('udp4');
  const query = Buffer.from('1234010000010000000000000378797a07696e76616c696400000100' + '01', 'hex');
  const quiet = setTimeout(() => { socket.close(); ok(false); }, 4000);
  socket.on('message', (m) => { clearTimeout(quiet); socket.close(); ok(m.readUInt16BE(0) === 0x1234); });
  socket.on('error', () => { clearTimeout(quiet); ok(false); });
  socket.send(query, 53, ${JSON.stringify(DNS_FORWARD)});
});
(async () => {
  const port = ${String((host.address() as AddressInfo).port)};
  const [loopback, gateway, socket, dns] = await Promise.all([
    reach({ host: '127.0.0.1', port }),
    via === undefined ? false : reach({ host: via, port }),
    reach({ path: ${JSON.stringify(ABSTRACT)} }),
    asks(),
  ]);
  console.log(JSON.stringify({ loopback, gateway, socket, dns, route: via !== undefined,
    resolver: fs.readFileSync('/etc/resolv.conf', 'utf8') }));
})();
`;

/** The probe in the session's box, with pasta's network; the box's own arguments. */
async function boxed() {
  const t = testBox();
  const dns = join(t.home, 'resolv.conf');
  writeFileSync(dns, `nameserver ${DNS_FORWARD}\n`);
  const tools = [dirname(dirname(realpathSync(process.execPath)))];
  const contain = boxArgs({ ...t, dns, tools });
  const ran = await runProcess(process.execPath, ['-e', REACH()], {
    ...{ cwd: t.clone, env: { PATH: process.env.PATH ?? '' }, group: true },
    ...{ contain, net: true },
  });
  return { ran, contain, t };
}

describe("the session's box has a network of its own (28-5c-7d-1)", { timeout: 120_000 }, () => {
  it('reaches nothing on the host from the host itself, so the rows below have teeth', () => {
    const run = spawnSync(process.execPath, ['-e', REACH()], { encoding: 'utf8' });
    expect(JSON.parse(run.stdout)).toMatchObject({ loopback: true, socket: true });
  });

  it("reaches neither the host's loopback, its abstract sockets nor its listener by the gateway", async () => {
    const { ran } = await boxed();
    expect([ran.status, ran.stderr]).toEqual([0, '']);
    expect(JSON.parse(ran.stdout)).toMatchObject({
      loopback: false,
      gateway: false,
      socket: false,
    });
  });

  it('would reach the host’s loopback by the gateway without --no-map-gw', async () => {
    vi.stubEnv('PATH', `${notedPasta({ mapGateway: true }).bin}:${process.env.PATH ?? ''}`);
    try {
      expect(JSON.parse((await boxed()).ran.stdout)).toMatchObject({ gateway: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("has a route and pasta's DNS forwarder, which answers, as its only resolver", async () => {
    const { ran } = await boxed();
    expect(JSON.parse(ran.stdout)).toMatchObject({
      ...{ route: true, dns: true },
      resolver: `nameserver ${DNS_FORWARD}\n`,
    });
  });

  it('refuses the session, running nothing and leaving no folder, when pasta cannot give the network', async () => {
    const pasta = notedPasta({ fail: true });
    vi.stubEnv('PATH', `${pasta.bin}:${process.env.PATH ?? ''}`);
    const t = testBox();
    const marker = join(t.tmp, 'ran');
    const dns = join(t.home, 'resolv.conf');
    writeFileSync(dns, `nameserver ${DNS_FORWARD}\n`);
    const contain = boxArgs({ ...t, dns, tools: [] });
    try {
      await expect(
        runProcess('touch', [marker], {
          ...{ cwd: '/', env: { PATH: '/usr/bin:/bin' }, group: true, contain, net: true },
        }),
      ).rejects.toThrow(/pasta did not give the box its network: pasta: no network here/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(pasta.folder())).toBe(false);
  });

  it('stops pasta and removes its folder when the session ends', async () => {
    const pasta = notedPasta();
    vi.stubEnv('PATH', `${pasta.bin}:${process.env.PATH ?? ''}`);
    try {
      await boxed();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(existsSync(pasta.folder())).toBe(false);
  });
});
