# deus-stun-server-ts  
A high-performance dual-stack (IPv4 + IPv6) STUN (Session Traversal Utilities for NAT) server implementation for WebRTC and real-time communication applications.

## Prerequisites  
Ensure you have [Bun](https://bun.sh) installed:  
```bash
curl -fsSL https://bun.sh/install | bash
```

## Configure
Copy and edit config dotenv-example
```
cp dotenv-example .env
nano .env
```

### IPv4 / IPv6 bind addresses
On start the server reads `bindIp` (IPv4) and `bindIp6` (IPv6) and picks its mode:

| `bindIp` | `bindIp6` | Result |
|----------|-----------|--------|
| set      | empty     | IPv4 only — one `udp4` socket |
| empty    | set       | IPv6 only — one `udp6` socket |
| set      | set       | dual-stack — `udp4` and `udp6` in parallel on the same `bindPort` |
| empty    | empty     | startup error, the process exits |

Examples:
```bash
bindIp="0.0.0.0"     bindIp6="::"            # dual-stack on all interfaces
bindIp="203.0.113.5" bindIp6=""              # IPv4 only, one address
bindIp=""            bindIp6="2001:db8::5"   # IPv6 only, one address
```

Notes:
- `bindIp` must be a valid IPv4 literal and `bindIp6` a valid IPv6 literal; invalid values abort startup with a clear error.
- Both families share one port, one rate limiter and one host log.
- IPv6 clients receive an `XOR-MAPPED-ADDRESS` with family IPv6 (`0x02`), XORed with the magic cookie + transaction ID per RFC 5389. IPv4 clients always get family IPv4 (`0x01`), even when their packet arrives as an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`).
- In dual-stack mode both sockets use `SO_REUSEADDR` so `0.0.0.0` and `::` can share the port on Linux, where a `::` socket also covers IPv4 by default (`net.ipv6.bindv6only=0`).
- If one family fails to bind (e.g. the host has no IPv6), the error is logged and the other family keeps serving; the process exits only when no socket is left.
- For public IPv6 service the host needs a routable IPv6 address, and the firewall must allow the UDP port on both families.

## Running the STUN Server  
Start the server with:
```bash
bun run stun-server.ts
```

## Testing Locally  
Run the self-contained STUN test script:
```bash
bun run test-stun.ts
```

The script starts `stun-server.ts` on temporary loopback UDP ports (without changing `.env`) in all three modes — IPv4 only, IPv6 only and dual-stack — then verifies:
- A valid STUN Binding Request receives a Binding Success Response with the echoed transaction ID and a correct `XOR-MAPPED-ADDRESS` (client IP and port) for both families, including the RFC 5389 IPv6 XOR with cookie + transaction ID.
- Different clients get their own mapped ports on each family.
- Malformed and non-binding packets are ignored on both families.
- Single-family modes do not listen on the other family.
- Dual-stack mode serves IPv4 and IPv6 clients in parallel on the same port.
- Invalid bind configuration (no address, wrong family literal) is rejected at startup.

IPv6 tests are skipped automatically if the host has no IPv6 loopback (`::1`).

## Production Deployment with PM2  
For process management in production environments, create an `ecosystem.config.js` file:  

```javascript
// ecosystem.config.js
module.exports = {
  apps: [{
    name: 'stun-ts',
    script: '/var/deus-stun-server-ts/stun-server.ts',
    interpreter: '/home/.bun/bin/bun',
    interpreter_args: 'run',
    exec_mode: 'fork',
    instances: 1,
    autorestart: true,
    watch: false
  }]
};
```

Then start the service:
```bash
pm2 start ecosystem.config.js
```

Or just run:
```
pm2 start stun-server.ts --name stun-server
```
---

2025-2026 [ ivan deus ]
