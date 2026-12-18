//stun-server.ts
import './logger';
import dgram from 'node:dgram';
import type { RemoteInfo } from 'node:dgram';
import net from 'node:net';
// --- Load Configuration ---
let config: any;
// .env values
config = {
    rateLimit: {
      maxRequests: Bun.env.maxRequests,
      timeWindowMs: Bun.env.timeWindowMs,
      pauseDurationMs: Bun.env.pauseDurationMs
    },
    server: {
      bindIp: Bun.env.bindIp,
      bindIp6: Bun.env.bindIp6,
      bindPort: Bun.env.bindPort
    }
  };
// Use config values
// An empty or missing bind address disables that address family:
//   bindIp only  -> IPv4 only
//   bindIp6 only -> IPv6 only
//   both         -> dual-stack, both sockets in parallel on the same port
const BIND_IP = (config.server.bindIp ?? '').trim();
const BIND_IP6 = (config.server.bindIp6 ?? '').trim();
const BIND_PORT = Number(config.server.bindPort);
const RATE_LIMIT_MAX_REQUESTS = Number(config.rateLimit.maxRequests);
const RATE_LIMIT_TIME_WINDOW_MS = Number(config.rateLimit.timeWindowMs);
const RATE_LIMIT_PAUSE_DURATION_MS = Number(config.rateLimit.pauseDurationMs);

// --- Validate bind configuration ---
if (!BIND_IP && !BIND_IP6) {
  console.error('No bind address configured: set bindIp (IPv4) and/or bindIp6 (IPv6) in .env');
  process.exit(1);
}
if (BIND_IP && !net.isIPv4(BIND_IP)) {
  console.error(`bindIp must be a valid IPv4 address, got "${BIND_IP}"`);
  process.exit(1);
}
if (BIND_IP6 && !net.isIPv6(BIND_IP6)) {
  console.error(`bindIp6 must be a valid IPv6 address, got "${BIND_IP6}"`);
  process.exit(1);
}
if (!Number.isInteger(BIND_PORT) || BIND_PORT < 1 || BIND_PORT > 65535) {
  console.error(`bindPort must be an integer between 1 and 65535, got "${config.server.bindPort}"`);
  process.exit(1);
}

const STUN_MAGIC_COOKIE = 0x2112A442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_RESPONSE = 0x0101;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const STUN_FAMILY_IPV4 = 0x01;
const STUN_FAMILY_IPV6 = 0x02;
// Track when each host was first logged
const LOGGED_HOSTS_RESET_MS = 60 * 60 * 1000; // 1 hour
const loggedHosts = new Map<string, number>(); 

// --- Types ---
interface ParsedStunMessage {
  type: number;
  length: number;
  transactionId: Buffer;
  attributes: Buffer;
}

// --- Rate Limiter Class ---
class RateLimiter {
  private timestamps: number[] = [];
  private isPaused = false;
  private readonly maxRequests: number;
  private readonly timeWindow: number;
  private readonly pauseDuration: number;

  constructor(maxRequests: number, timeWindowMs: number, pauseDurationMs: number) {
    // Validate inputs
    if (!Number.isFinite(maxRequests) || maxRequests <= 0) {
      throw new Error('maxRequests must be greater than 0');
    }
    if (!Number.isFinite(timeWindowMs) || timeWindowMs <= 0) {
      throw new Error('timeWindowMs must be greater than 0');
    }
    if (!Number.isFinite(pauseDurationMs) || pauseDurationMs <= 0) {
      throw new Error('pauseDurationMs must be greater than 0');
    }

    this.maxRequests = maxRequests;
    this.timeWindow = timeWindowMs;
    this.pauseDuration = pauseDurationMs;
  }
  
  public check(): boolean {
    if (this.isPaused) return false;
    const now = Date.now();
    // Prune old timestamps
    this.timestamps = this.timestamps.filter(ts => now - ts < this.timeWindow);
    // Add new timestamp
    this.timestamps.push(now);
    // Check limit
    if (this.timestamps.length > this.maxRequests) {
      this.triggerPause();
      return false;
    }
    return true;
  }

  public getPausedState(): boolean {
    return this.isPaused;
  }

  public getCurrentCount(): number {
    return this.timestamps.length;
  }

  private triggerPause() {
    this.isPaused = true;
    console.warn(`Rate limit exceeded. Pausing for ${this.pauseDuration / 1000}s.`);
    
    setTimeout(() => {
      this.isPaused = false;
      this.timestamps = []; // Reset logic after pause
      console.log(`Resuming after pause.`);
    }, this.pauseDuration);
  }
}

// --- Helper Functions ---
function parseStunMessage(data: Buffer): ParsedStunMessage | null {
  if (data.length < 20) return null;

  const type = data.readUInt16BE(0);
  const length = data.readUInt16BE(2);
  const cookie = data.readUInt32BE(4);
  const transactionId = data.subarray(8, 20);

  if (cookie !== STUN_MAGIC_COOKIE) return null;
  if (data.length !== 20 + length) return null;

  return { type, length, transactionId, attributes: data.subarray(20) };
}

// Convert an IPv6 text address (RFC 4291, including "::" compression and an
// embedded IPv4 tail such as "::ffff:192.0.2.1") into 16 network-order bytes.
function ipv6ToBytes(address: string): Buffer {
  // Strip any zone identifier (e.g. "fe80::1%eth0")
  let addr = address.split('%')[0];
  // Rewrite an embedded IPv4 tail into two hexadecimal groups.
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = addr.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const [left, right] = addr.split('::');
  const groups = left ? left.split(':') : [];
  if (right !== undefined) {
    // "::" present: fill the compressed zero groups up to 8 total.
    const rightGroups = right ? right.split(':') : [];
    while (groups.length + rightGroups.length < 8) groups.push('0');
    groups.push(...rightGroups);
  }
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(parseInt(groups[i] ?? '0', 16), i * 2);
  return buf;
}

// True for IPv4-mapped IPv6 addresses (::ffff:a.b.c.d / ::ffff:xxxx:xxxx).
function isIPv4MappedAddress(bytes: Buffer): boolean {
  for (let i = 0; i < 10; i++) {
    if (bytes[i] !== 0) return false;
  }
  return bytes[10] === 0xFF && bytes[11] === 0xFF;
}

function createXorMappedAddress(family: number, port: number, address: string, transactionId: Buffer): Buffer {
  // Structure: Type (2) + Length (2) + Reserved (1) + Family (1) + X-Port (2) + X-Address (4 or 16)
  const addrBuf = family === STUN_FAMILY_IPV6
    ? ipv6ToBytes(address)
    : Buffer.from(address.split('.').map(Number));
  const valueLength = 4 + addrBuf.length; // Reserved + Family + X-Port + X-Address
  const buf = Buffer.alloc(4 + valueLength);
  // Attribute Header
  buf.writeUInt16BE(STUN_ATTR_XOR_MAPPED_ADDRESS, 0);
  buf.writeUInt16BE(valueLength, 2);
  // Value
  buf.writeUInt8(0, 4);      // Reserved
  buf.writeUInt8(family, 5); // Family (0x01 IPv4, 0x02 IPv6)
  // XOR Port
  const xorPort = port ^ (STUN_MAGIC_COOKIE >>> 16);
  buf.writeUInt16BE(xorPort, 6);
  // XOR Address
  // RFC 5389: IPv4 is XORed with the magic cookie only; IPv6 is XORed with
  // the magic cookie followed by the 12-byte transaction ID.
  const mask = Buffer.alloc(addrBuf.length);
  mask.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  if (family === STUN_FAMILY_IPV6) transactionId.copy(mask, 4);
  for (let i = 0; i < addrBuf.length; i++) {
    buf[8 + i] = addrBuf[i] ^ mask[i];
  }
  return buf;
}

function createStunResponse(type: number, transactionId: Buffer, attributes: Buffer[]): Buffer {
  const attrBuf = Buffer.concat(attributes);
  const bodyLength = attrBuf.length;

  const header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(bodyLength, 2);
  header.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  transactionId.copy(header, 8);
  return Buffer.concat([header, attrBuf]);
}

// Clean up expired host entries periodically
function cleanupLoggedHosts(): void {
  const now = Date.now();
  for (const [host, timestamp] of loggedHosts.entries()) {
    if (now - timestamp >= LOGGED_HOSTS_RESET_MS) {
      loggedHosts.delete(host);
    }
  }
}

// Run cleanup every 5 minutes
const cleanupTimer = setInterval(cleanupLoggedHosts, 5 * 60 * 1000);

// --- Main Server Logic ---
const DUAL_STACK = Boolean(BIND_IP && BIND_IP6);
const limiter = new RateLimiter(
  RATE_LIMIT_MAX_REQUESTS,
  RATE_LIMIT_TIME_WINDOW_MS,
  RATE_LIMIT_PAUSE_DURATION_MS
);
console.log(`Loaded config: ${RATE_LIMIT_MAX_REQUESTS} requests per ${RATE_LIMIT_TIME_WINDOW_MS/1000}s, ${RATE_LIMIT_PAUSE_DURATION_MS/1000}s pause`);
console.log(`Host logging resets after ${LOGGED_HOSTS_RESET_MS / (60 * 60 * 1000)} hour(s)`);
console.log(`Starting in ${DUAL_STACK ? 'dual-stack (IPv4 + IPv6)' : BIND_IP ? 'IPv4 only' : 'IPv6 only'} mode on port ${BIND_PORT}`);

// Sockets that are still running; the process exits when none are left.
const liveSockets = new Set<dgram.Socket>();

// Shared message handler for both the udp4 and the udp6 socket.
function handleMessage(socket: dgram.Socket, msg: Buffer, rinfo: RemoteInfo): void {
  // 1. Rate Limiting (one shared limiter across both families)
  if (!limiter.check()) {
    // Only log the drop if we aren't already in a "paused" state to avoid log spam
    // or if you want to see every dropped packet:
    console.log(`Dropping ${rinfo.address}`);
    return;
  }
  // 2. Parse Message
  const parsed = parseStunMessage(msg);
  // Validate STUN Binding Request
  if (!parsed || parsed.type !== STUN_BINDING_REQUEST) {
    console.log(`Invalid/Non-binding request from ${rinfo.address}:${rinfo.port}`);
    return;
  }
  // 3. Create Attribute (XOR-MAPPED-ADDRESS)
  // Detect the client's family from its source address. IPv4-mapped IPv6
  // addresses (::ffff:a.b.c.d), which a dual-stack socket may report for IPv4
  // clients, are encoded as IPv4 (family 0x01) for client compatibility.
  let family = STUN_FAMILY_IPV4;
  let address = rinfo.address;
  if (rinfo.address.includes(':')) {
    const bytes = ipv6ToBytes(rinfo.address);
    if (isIPv4MappedAddress(bytes)) {
      address = Array.from(bytes.subarray(12)).join('.');
    } else {
      family = STUN_FAMILY_IPV6;
    }
  }
  const xorAttr = createXorMappedAddress(family, rinfo.port, address, parsed.transactionId);
  // 4. Create Response
  const response = createStunResponse(STUN_BINDING_RESPONSE, parsed.transactionId, [xorAttr]);
  // 5. Send 
  socket.send(response, rinfo.port, rinfo.address, (err) => {
    if (err) {
      console.error(`Error sending response:`, err);
    } else {
      // Log only once per host, resetting after 1 hour
      const now = Date.now();
      const firstLogTime = loggedHosts.get(rinfo.address);
      
      if (!firstLogTime) {
        // First time seeing this host in current cycle
        console.log(`Sent Binding Response to ${rinfo.address}:${rinfo.port}`);
        loggedHosts.set(rinfo.address, now);
      }
    }
  });
}

function startSocket(type: 'udp4' | 'udp6', bindAddress: string): void {
  const label = type === 'udp4' ? 'IPv4' : 'IPv6';
  // In dual-stack mode both sockets need SO_REUSEADDR: on Linux a udp6 socket
  // bound to "::" also covers the IPv4 wildcard (net.ipv6.bindv6only=0), so
  // binding udp4 and udp6 to the same port would otherwise fail with EADDRINUSE.
  const socket = dgram.createSocket({ type, reuseAddr: DUAL_STACK });
  liveSockets.add(socket);

  socket.on('message', (msg: Buffer, rinfo: RemoteInfo) => handleMessage(socket, msg, rinfo));

  socket.on('error', (err) => {
    console.error(`Server (${label}) fatal error:`, err);
    try { socket.close(); } catch { /* already closed */ }
    liveSockets.delete(socket);
    if (liveSockets.size === 0) {
      console.error('All STUN sockets closed, exiting.');
      clearInterval(cleanupTimer);
      process.exit(1);
    }
    console.warn(`Server (${label}) socket closed; continuing with the remaining family.`);
  });

  socket.bind(BIND_PORT, bindAddress, () => {
    const display = type === 'udp6' ? `[${bindAddress}]` : bindAddress;
    console.log(`STUN server (${label}) running with Bun on ${display}:${BIND_PORT}`);
  });
}

if (BIND_IP) startSocket('udp4', BIND_IP);
if (BIND_IP6) startSocket('udp6', BIND_IP6);
