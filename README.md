# deus-stun-server-ts  
A high-performance STUN (Session Traversal Utilities for NAT) server implementation for WebRTC and real-time communication applications.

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

The script starts `stun-server.ts` on a temporary `127.0.0.1` UDP port (without changing `.env`), then verifies:
- A valid STUN Binding Request receives a Binding Success Response with the echoed transaction ID and a correct `XOR-MAPPED-ADDRESS` (client IP and port).
- Different clients get their own mapped ports.
- Malformed and non-binding packets are ignored.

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

2025 [ ivan deus ]
