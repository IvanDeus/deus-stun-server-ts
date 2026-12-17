// test-stun.ts
// Self-contained local test for stun-server.ts.
// Starts the server on a temporary 127.0.0.1 port, sends real STUN Binding
// Requests over UDP, and verifies the responses. Run with:
//   bun run test-stun.ts

import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = path.join(__dirname, 'stun-server.ts');
const HOST = '127.0.0.1';

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_RESPONSE = 0x0101;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function getFreeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind(0, HOST, () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
  });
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
  assert(xorAttr.value.length === 8, `XOR-MAPPED-ADDRESS length should be 8, got ${xorAttr.value.length}`);
  assert(xorAttr.value[0] === 0, 'XOR-MAPPED-ADDRESS reserved byte must be 0');

  const family = xorAttr.value[1];
  assert(family === 0x01, `expected IPv4 family (1), got ${family}`);
  const port = xorAttr.value.readUInt16BE(2) ^ (STUN_MAGIC_COOKIE >>> 16);

  const address = Buffer.from(xorAttr.value.subarray(4, 8));
  const cookieBytes = Buffer.alloc(4);
  cookieBytes.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  for (let i = 0; i < 4; i++) address[i] ^= cookieBytes[i];

  return {
    type,
    transactionId,
    attributes,
    mappedAddress: `${address[0]}.${address[1]}.${address[2]}.${address[3]}`,
    mappedPort: port,
  };
}

function sendAndReceive(
  sock: dgram.Socket,
  packet: Buffer,
  port: number,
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
    sock.send(packet, port, HOST, (err) => {
      if (err) {
        clearTimeout(timer);
        sock.off('message', onMessage);
        reject(err);
      }
    });
  });
}

async function createBoundClient(): Promise<{ sock: dgram.Socket; port: number }> {
  const sock = dgram.createSocket('udp4');
  await new Promise<void>((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(0, HOST, () => resolve());
  });
  return { sock, port: sock.address().port };
}

function closeSocket(sock: dgram.Socket): Promise<void> {
  return new Promise((resolve) => sock.close(() => resolve()));
}

async function startServer(port: number): Promise<{
  process: ReturnType<typeof spawn>;
  logs: () => string;
}> {
  let output = '';
  const child = spawn(process.execPath, ['run', SERVER_SCRIPT], {
    cwd: __dirname,
    env: {
      ...process.env,
      LOG_TZ: 'UTC',
      bindIp: HOST,
      bindPort: String(port),
      maxRequests: '1000',
      timeWindowMs: '10000',
      pauseDurationMs: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout?.on('data', (chunk) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk) => (output += chunk.toString()));

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server did not start in time. Output:\n${output}`));
    }, 5000);

    const check = () => {
      if (output.includes('STUN server running')) {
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

const results: { name: string; passed: boolean; error?: string }[] = [];

async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, error: message });
    console.error(`FAIL  ${name}\n      ${message}`);
  }
}

const port = await getFreeUdpPort();
const serverProcess = await startServer(port);

try {
  await runTest('valid Binding Request returns a valid Binding Success Response', async () => {
    const { sock, port: clientPort } = await createBoundClient();
    try {
      const transactionId = Buffer.from('0102030405060708090a0b0c', 'hex');
      const response = await sendAndReceive(sock, buildBindingRequest(transactionId), port, 1000);
      assert(response, 'no response received from server');
      assert(response.rinfo.address === HOST && response.rinfo.port === port, 'response came from unexpected address/port');

      const parsed = parseBindingResponse(response.data);
      assert(parsed.transactionId.equals(transactionId), 'transaction ID was not echoed back');
      assert(parsed.mappedAddress === HOST, `expected mapped address ${HOST}, got ${parsed.mappedAddress}`);
      assert(parsed.mappedPort === clientPort, `expected mapped port ${clientPort}, got ${parsed.mappedPort}`);
    } finally {
      await closeSocket(sock);
    }
  });

  await runTest('different clients receive their own mapped port', async () => {
    const a = await createBoundClient();
    const b = await createBoundClient();
    try {
      const txA = Buffer.from('aaaaaaaaaaaaaaaaaaaaaaaa', 'hex');
      const txB = Buffer.from('bbbbbbbbbbbbbbbbbbbbbbbb', 'hex');
      const [resA, resB] = await Promise.all([
        sendAndReceive(a.sock, buildBindingRequest(txA), port, 1000),
        sendAndReceive(b.sock, buildBindingRequest(txB), port, 1000),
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
  });

  await runTest('malformed / non-binding packets are ignored', async () => {
    const { sock } = await createBoundClient();
    try {
      const shortPacket = Buffer.from([0x00, 0x01, 0x00, 0x00]);
      const nonBinding = buildBindingRequest(Buffer.alloc(12));
      nonBinding.writeUInt16BE(0x0002, 0); // Binding Indication, not a request

      const [shortRes, nonBindingRes] = await Promise.all([
        sendAndReceive(sock, shortPacket, port, 250),
        sendAndReceive(sock, nonBinding, port, 250),
      ]);
      assert(shortRes === null, 'server unexpectedly replied to a short malformed packet');
      assert(nonBindingRes === null, 'server unexpectedly replied to a non-binding packet');
    } finally {
      await closeSocket(sock);
    }
  });
} finally {
  await stopServer(serverProcess.process);
}

const failed = results.filter((r) => !r.passed);
console.log(`\n${results.length - failed.length}/${results.length} tests passed`);
if (failed.length > 0) {
  console.error(`\nServer output:\n${serverProcess.logs()}`);
  process.exit(1);
}
