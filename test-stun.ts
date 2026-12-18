// test-stun.ts
// Self-contained local tests for stun-server.ts.
// Starts the server in IPv4-only, IPv6-only and dual-stack modes on temporary
// loopback ports, sends real STUN Binding Requests over UDP, and verifies the
// responses. Run with:
//   bun run test-stun.ts
// IPv6 tests are skipped automatically when the host has no IPv6 loopback.

import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = path.join(__dirname, 'stun-server.ts');
const HOST4 = '127.0.0.1';
const HOST6 = '::1';

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_RESPONSE = 0x0101;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const STUN_FAMILY_IPV4 = 0x01;
const STUN_FAMILY_IPV6 = 0x02;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function getFreeUdpPort(type: 'udp4' | 'udp6', host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(type);
    sock.once('error', reject);
    sock.bind(0, host, () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
  });
}

// Find a port that is free on both loopback families (for dual-stack mode).
async function getDualStackPort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = await getFreeUdpPort('udp4', HOST4);
    const freeOnV6 = await new Promise<boolean>((resolve) => {
      const sock = dgram.createSocket('udp6');
      sock.once('error', () => resolve(false));
      sock.bind(port, HOST6, () => sock.close(() => resolve(true)));
    });
    if (freeOnV6) return port;
  }
  throw new Error('could not find a UDP port free on both 127.0.0.1 and ::1');
}

async function ipv6Available(): Promise<boolean> {
  try {
    const sock = dgram.createSocket('udp6');
    await new Promise<void>((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(0, HOST6, () => resolve());
    });
    await closeSocket(sock);
    return true;
  } catch {
    return false;
  }
}

function buildBindingRequest(transactionId: Buffer): Buffer {
  const packet = Buffer.alloc(20);
  packet.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  packet.writeUInt16BE(0, 2); // no attributes
  packet.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  transactionId.copy(packet, 8);
  return packet;
}

function parseBindingResponse(packet: Buffer) {
  assert(packet.length >= 20, `response too short (${packet.length} bytes)`);

  const type = packet.readUInt16BE(0);
  const length = packet.readUInt16BE(2);
  const cookie = packet.readUInt32BE(4);
  const transactionId = packet.subarray(8, 20);

  assert(type === STUN_BINDING_RESPONSE, `unexpected message type 0x${type.toString(16)}`);
  assert(cookie === STUN_MAGIC_COOKIE, 'invalid magic cookie in response');
  assert(packet.length === 20 + length, `header length ${length} does not match packet length ${packet.length - 20}`);

  let offset = 20;
  const attributes: { type: number; value: Buffer }[] = [];
  while (offset + 4 <= packet.length) {
    const attrType = packet.readUInt16BE(offset);
    const attrLength = packet.readUInt16BE(offset + 2);
    const valueStart = offset + 4;
    const valueEnd = valueStart + attrLength;
    assert(valueEnd <= packet.length, 'attribute length exceeds packet boundary');
    attributes.push({ type: attrType, value: packet.subarray(valueStart, valueEnd) });
    const padding = (4 - (attrLength % 4)) % 4;
    offset = valueEnd + padding;
  }
  assert(offset === packet.length, 'malformed attribute padding/trailing bytes');

  const xorAttr = attributes.find((attr) => attr.type === STUN_ATTR_XOR_MAPPED_ADDRESS);
  assert(xorAttr, 'missing XOR-MAPPED-ADDRESS attribute');
  assert(xorAttr.value[0] === 0, 'XOR-MAPPED-ADDRESS reserved byte must be 0');

  const family = xorAttr.value[1];
  assert(family === STUN_FAMILY_IPV4 || family === STUN_FAMILY_IPV6, `unexpected address family ${family}`);
  const addrLen = family === STUN_FAMILY_IPV4 ? 4 : 16;
  assert(xorAttr.value.length === 4 + addrLen, `XOR-MAPPED-ADDRESS value length should be ${4 + addrLen}, got ${xorAttr.value.length}`);

  const port = xorAttr.value.readUInt16BE(2) ^ (STUN_MAGIC_COOKIE >>> 16);

  // RFC 5389: IPv4 XOR mask = magic cookie; IPv6 XOR mask = cookie || transaction ID.
  const address = Buffer.from(xorAttr.value.subarray(4, 4 + addrLen));
  const mask = Buffer.alloc(addrLen);
  mask.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  if (family === STUN_FAMILY_IPV6) transactionId.copy(mask, 4);
  for (let i = 0; i < addrLen; i++) address[i] ^= mask[i];

  return {
    type,
    transactionId,
    attributes,
    family,
    mappedAddressBytes: address,
    mappedPort: port,
  };
}

const EXPECTED_V4_LOOPBACK = Buffer.from([127, 0, 0, 1]);
const EXPECTED_V6_LOOPBACK = (() => {
  const buf = Buffer.alloc(16);
  buf[15] = 1; // ::1
  return buf;
})();

function sendAndReceive(
  sock: dgram.Socket,
  packet: Buffer,
  port: number,
  host: string,
  timeoutMs: number
): Promise<{ data: Buffer; rinfo: dgram.RemoteInfo } | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.off('message', onMessage);
      resolve(null);
    }, timeoutMs);

    const onMessage = (data: Buffer, rinfo: dgram.RemoteInfo) => {
      clearTimeout(timer);
      sock.off('message', onMessage);
      resolve({ data, rinfo });
    };

    sock.once('message', onMessage);
    sock.send(packet, port, host, (err) => {
      if (err) {
        clearTimeout(timer);
        sock.off('message', onMessage);
        reject(err);
      }
    });
  });
}

async function createBoundClient(type: 'udp4' | 'udp6', host: string): Promise<{ sock: dgram.Socket; port: number }> {
  const sock = dgram.createSocket(type);
  await new Promise<void>((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(0, host, () => resolve());
  });
  return { sock, port: sock.address().port };
}

function closeSocket(sock: dgram.Socket): Promise<void> {
  return new Promise((resolve) => sock.close(() => resolve()));
}

const serverLogs: string[] = [];

async function startServer(port: number, binds: { bindIp: string; bindIp6: string }): Promise<{
  process: ReturnType<typeof spawn>;
  logs: () => string;
}> {
  const expectedLines: string[] = [];
  if (binds.bindIp) expectedLines.push('STUN server (IPv4) running');
  if (binds.bindIp6) expectedLines.push('STUN server (IPv6) running');
  assert(expectedLines.length > 0, 'startServer needs at least one bind address');

  let output = '';
  const child = spawn(process.execPath, ['run', SERVER_SCRIPT], {
    cwd: __dirname,
    env: {
      ...process.env,
      LOG_TZ: 'UTC',
      bindIp: binds.bindIp,
      bindIp6: binds.bindIp6,
      bindPort: String(port),
      maxRequests: '1000',
      timeWindowMs: '10000',
      pauseDurationMs: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout?.on('data', (chunk) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk) => (output += chunk.toString()));
  serverLogs.push(`--- server on port ${port} (bindIp="${binds.bindIp}", bindIp6="${binds.bindIp6}") ---\n`);
  const logIndex = serverLogs.length - 1;
  child.stdout?.on('data', (chunk) => (serverLogs[logIndex] += chunk.toString()));
  child.stderr?.on('data', (chunk) => (serverLogs[logIndex] += chunk.toString()));

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server did not start in time. Output:\n${output}`));
    }, 5000);

    const check = () => {
      if (expectedLines.every((line) => output.includes(line))) {
        clearTimeout(timer);
        resolve();
      }
    };

    child.stdout?.on('data', check);
    child.stderr?.on('data', check);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early with code ${code}. Output:\n${output}`));
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  return { process: child, logs: () => output };
}

async function stopServer(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 1000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// Spawn the server with a bad config and expect it to exit with an error.
function expectStartupFailure(env: Record<string, string>, expectedMessage: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const child = spawn(process.execPath, ['run', SERVER_SCRIPT], {
      cwd: __dirname,
      env: { ...process.env, LOG_TZ: 'UTC', bindPort: '3478', maxRequests: '1000', timeWindowMs: '10000', pauseDurationMs: '1000', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk) => (output += chunk.toString()));
    child.stderr?.on('data', (chunk) => (output += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`server did not exit on bad config. Output:\n${output}`));
    }, 5000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      try {
        assert(code === 1, `expected exit code 1, got ${code}`);
        assert(output.includes(expectedMessage), `expected error containing "${expectedMessage}", got:\n${output}`);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });
}

const results: { name: string; status: 'PASS' | 'FAIL' | 'SKIP'; error?: string }[] = [];

async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, status: 'PASS' });
    console.log(`PASS  ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, status: 'FAIL', error: message });
    console.error(`FAIL  ${name}\n      ${message}`);
  }
}

function skipTest(name: string, reason: string): void {
  results.push({ name, status: 'SKIP', error: reason });
  console.log(`SKIP  ${name} (${reason})`);
}

// Assert that a full valid request/response exchange works on one family.
async function checkBindingExchange(type: 'udp4' | 'udp6', host: string, serverPort: number): Promise<void> {
  const { sock, port: clientPort } = await createBoundClient(type, host);
  try {
    const transactionId = Buffer.from('0102030405060708090a0b0c', 'hex');
    const response = await sendAndReceive(sock, buildBindingRequest(transactionId), serverPort, host, 1000);
    assert(response, 'no response received from server');
    assert(response.rinfo.port === serverPort, 'response came from an unexpected port');

    const parsed = parseBindingResponse(response.data);
    assert(parsed.transactionId.equals(transactionId), 'transaction ID was not echoed back');
    const expectedFamily = type === 'udp4' ? STUN_FAMILY_IPV4 : STUN_FAMILY_IPV6;
    const expectedAddress = type === 'udp4' ? EXPECTED_V4_LOOPBACK : EXPECTED_V6_LOOPBACK;
    assert(parsed.family === expectedFamily, `expected family ${expectedFamily}, got ${parsed.family}`);
    assert(parsed.mappedAddressBytes.equals(expectedAddress), `unexpected mapped address ${parsed.mappedAddressBytes.toString('hex')}`);
    assert(parsed.mappedPort === clientPort, `expected mapped port ${clientPort}, got ${parsed.mappedPort}`);
  } finally {
    await closeSocket(sock);
  }
}

// Assert that two clients on one family each get their own mapped port.
async function checkDistinctPorts(type: 'udp4' | 'udp6', host: string, serverPort: number): Promise<void> {
  const a = await createBoundClient(type, host);
  const b = await createBoundClient(type, host);
  try {
    const txA = Buffer.from('aaaaaaaaaaaaaaaaaaaaaaaa', 'hex');
    const txB = Buffer.from('bbbbbbbbbbbbbbbbbbbbbbbb', 'hex');
    const [resA, resB] = await Promise.all([
      sendAndReceive(a.sock, buildBindingRequest(txA), serverPort, host, 1000),
      sendAndReceive(b.sock, buildBindingRequest(txB), serverPort, host, 1000),
    ]);
    assert(resA && resB, 'missing response for one of the clients');
    const parsedA = parseBindingResponse(resA.data);
    const parsedB = parseBindingResponse(resB.data);
    assert(parsedA.mappedPort === a.port, `client A expected port ${a.port}, got ${parsedA.mappedPort}`);
    assert(parsedB.mappedPort === b.port, `client B expected port ${b.port}, got ${parsedB.mappedPort}`);
    assert(parsedA.mappedPort !== parsedB.mappedPort, 'clients were mapped to the same port');
  } finally {
    await closeSocket(a.sock);
    await closeSocket(b.sock);
  }
}

// Assert that malformed and non-binding packets are ignored on one family.
async function checkMalformedIgnored(type: 'udp4' | 'udp6', host: string, serverPort: number): Promise<void> {
  const { sock } = await createBoundClient(type, host);
  try {
    const shortPacket = Buffer.from([0x00, 0x01, 0x00, 0x00]);
    const nonBinding = buildBindingRequest(Buffer.alloc(12));
    nonBinding.writeUInt16BE(0x0002, 0); // Binding Indication, not a request

    const [shortRes, nonBindingRes] = await Promise.all([
      sendAndReceive(sock, shortPacket, serverPort, host, 250),
      sendAndReceive(sock, nonBinding, serverPort, host, 250),
    ]);
    assert(shortRes === null, 'server unexpectedly replied to a short malformed packet');
    assert(nonBindingRes === null, 'server unexpectedly replied to a non-binding packet');
  } finally {
    await closeSocket(sock);
  }
}

// Assert that nothing answers on the given family (single-family modes must
// not open a socket on the other family).
async function checkNoListener(type: 'udp4' | 'udp6', host: string, serverPort: number): Promise<void> {
  const { sock } = await createBoundClient(type, host);
  // ICMP port-unreachable may surface as a socket error; that also proves
  // nothing is listening, so ignore it here.
  sock.on('error', () => {});
  try {
    const response = await sendAndReceive(sock, buildBindingRequest(Buffer.alloc(12)), serverPort, host, 250);
    assert(response === null, `unexpected response on ${type} while that family should be disabled`);
  } finally {
    await closeSocket(sock);
  }
}

const hasIPv6 = await ipv6Available();
if (!hasIPv6) console.log('NOTE: no IPv6 loopback available on this host; IPv6 tests will be skipped.\n');

// --- Configuration validation ---
await runTest('[config] refuses to start when neither bindIp nor bindIp6 is set', async () => {
  await expectStartupFailure({ bindIp: '', bindIp6: '' }, 'No bind address configured');
});

await runTest('[config] rejects an IPv6 literal in bindIp', async () => {
  await expectStartupFailure({ bindIp: '::1', bindIp6: '' }, 'bindIp must be a valid IPv4 address');
});

await runTest('[config] rejects an IPv4 literal in bindIp6', async () => {
  await expectStartupFailure({ bindIp: '', bindIp6: '127.0.0.1' }, 'bindIp6 must be a valid IPv6 address');
});

// --- Mode 1: IPv4 only (bindIp set, bindIp6 empty) ---
{
  const port = await getFreeUdpPort('udp4', HOST4);
  const server = await startServer(port, { bindIp: HOST4, bindIp6: '' });
  try {
    await runTest('[ipv4-only] valid Binding Request returns a valid Binding Success Response', () =>
      checkBindingExchange('udp4', HOST4, port));
    await runTest('[ipv4-only] different clients receive their own mapped port', () =>
      checkDistinctPorts('udp4', HOST4, port));
    await runTest('[ipv4-only] malformed / non-binding packets are ignored', () =>
      checkMalformedIgnored('udp4', HOST4, port));
    if (hasIPv6) {
      await runTest('[ipv4-only] no IPv6 listener is started', () => checkNoListener('udp6', HOST6, port));
    } else {
      skipTest('[ipv4-only] no IPv6 listener is started', 'no IPv6 on this host');
    }
  } finally {
    await stopServer(server.process);
  }
}

// --- Mode 2: IPv6 only (bindIp empty, bindIp6 set) ---
if (hasIPv6) {
  const port = await getFreeUdpPort('udp6', HOST6);
  const server = await startServer(port, { bindIp: '', bindIp6: HOST6 });
  try {
    await runTest('[ipv6-only] valid Binding Request returns a valid IPv6 Binding Success Response', () =>
      checkBindingExchange('udp6', HOST6, port));
    await runTest('[ipv6-only] different clients receive their own mapped port', () =>
      checkDistinctPorts('udp6', HOST6, port));
    await runTest('[ipv6-only] malformed / non-binding packets are ignored', () =>
      checkMalformedIgnored('udp6', HOST6, port));
    await runTest('[ipv6-only] no IPv4 listener is started', () => checkNoListener('udp4', HOST4, port));
  } finally {
    await stopServer(server.process);
  }
} else {
  for (const name of [
    '[ipv6-only] valid Binding Request returns a valid IPv6 Binding Success Response',
    '[ipv6-only] different clients receive their own mapped port',
    '[ipv6-only] malformed / non-binding packets are ignored',
    '[ipv6-only] no IPv4 listener is started',
  ]) skipTest(name, 'no IPv6 on this host');
}

// --- Mode 3: dual-stack (both set, served in parallel) ---
if (hasIPv6) {
  const port = await getDualStackPort();
  const server = await startServer(port, { bindIp: HOST4, bindIp6: HOST6 });
  try {
    await runTest('[dual-stack] serves IPv4 and IPv6 clients in parallel on the same port', async () => {
      const v4 = await createBoundClient('udp4', HOST4);
      const v6 = await createBoundClient('udp6', HOST6);
      try {
        const tx4 = Buffer.from('111111111111111111111111', 'hex');
        const tx6 = Buffer.from('222222222222222222222222', 'hex');
        const [res4, res6] = await Promise.all([
          sendAndReceive(v4.sock, buildBindingRequest(tx4), port, HOST4, 1000),
          sendAndReceive(v6.sock, buildBindingRequest(tx6), port, HOST6, 1000),
        ]);
        assert(res4 && res6, 'missing response for one of the families');

        const parsed4 = parseBindingResponse(res4.data);
        assert(parsed4.transactionId.equals(tx4), 'IPv4 transaction ID was not echoed back');
        assert(parsed4.family === STUN_FAMILY_IPV4, `expected IPv4 family, got ${parsed4.family}`);
        assert(parsed4.mappedAddressBytes.equals(EXPECTED_V4_LOOPBACK), 'wrong IPv4 mapped address');
        assert(parsed4.mappedPort === v4.port, `IPv4 client expected port ${v4.port}, got ${parsed4.mappedPort}`);

        const parsed6 = parseBindingResponse(res6.data);
        assert(parsed6.transactionId.equals(tx6), 'IPv6 transaction ID was not echoed back');
        assert(parsed6.family === STUN_FAMILY_IPV6, `expected IPv6 family, got ${parsed6.family}`);
        assert(parsed6.mappedAddressBytes.equals(EXPECTED_V6_LOOPBACK), 'wrong IPv6 mapped address');
        assert(parsed6.mappedPort === v6.port, `IPv6 client expected port ${v6.port}, got ${parsed6.mappedPort}`);
      } finally {
        await closeSocket(v4.sock);
        await closeSocket(v6.sock);
      }
    });
    await runTest('[dual-stack] malformed packets are ignored on both families', async () => {
      await Promise.all([
        checkMalformedIgnored('udp4', HOST4, port),
        checkMalformedIgnored('udp6', HOST6, port),
      ]);
    });
  } finally {
    await stopServer(server.process);
  }
} else {
  for (const name of [
    '[dual-stack] serves IPv4 and IPv6 clients in parallel on the same port',
    '[dual-stack] malformed packets are ignored on both families',
  ]) skipTest(name, 'no IPv6 on this host');
}

const failed = results.filter((r) => r.status === 'FAIL');
const skipped = results.filter((r) => r.status === 'SKIP');
const passed = results.length - failed.length - skipped.length;
console.log(`\n${passed}/${results.length} tests passed${skipped.length ? `, ${skipped.length} skipped` : ''}`);
if (failed.length > 0) {
  console.error(`\nServer output:\n${serverLogs.join('\n')}`);
  process.exit(1);
}
