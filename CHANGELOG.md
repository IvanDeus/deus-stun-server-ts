# Changelog

All notable changes to `deus-stun-server-ts` are documented in this file.

> **Versioning note:** This project has no formal version numbers.
> There is no `package.json`, no version field in source files, and no Git tags.
> Entries are therefore grouped by date (latest first) rather than by
> semantic version. The latest state of `main` is treated as **Unreleased / Unversioned**.

## [Unreleased] - 2026-12-18

### Added
- Dual-stack support: the server can now run a `udp4` and a `udp6` socket in
  parallel on the same port, sharing one rate limiter and host log.
- New `bindIp6` setting. Startup mode is chosen from `bindIp` / `bindIp6`:
  only IPv4 set → IPv4 only, only IPv6 set → IPv6 only, both set → dual-stack,
  neither set → startup error.
- IPv6 `XOR-MAPPED-ADDRESS` encoding per RFC 5389: family `0x02`, 16-byte
  address XORed with the magic cookie followed by the transaction ID
  (`createXorMappedAddress` now receives the transaction ID).
- IPv6 address parser (`ipv6ToBytes`) supporting `::` compression, embedded
  IPv4 tails and zone identifiers.
- IPv4-mapped IPv6 clients (`::ffff:a.b.c.d`) are detected and answered with
  family IPv4 for client compatibility.
- Startup validation: `bindIp` must be an IPv4 literal, `bindIp6` an IPv6
  literal, `bindPort` an integer in 1–65535; rate-limit values must be finite
  positive numbers.
- Tests for IPv4-only, IPv6-only and dual-stack modes, IPv6 response decoding,
  per-family negative listener checks and invalid-config rejection in
  `test-stun.ts` (IPv6 tests auto-skip on hosts without IPv6 loopback).

### Changed
- In dual-stack mode both sockets are created with `reuseAddr: true` so the
  `0.0.0.0` and `::` wildcard binds can coexist on Linux
  (`net.ipv6.bindv6only=0`).
- Per-socket error handling: a failed/closed socket no longer takes down the
  other family; the process exits (code 1) only when all sockets are closed.
- Documented the bind-address modes in `README.md` and `dotenv-example`.

## [2026-09-26]

### Added
- Added `test-stun.ts`, a self-contained local UDP test that starts the server
  on a temporary port and verifies STUN Binding Responses, mapped addresses and
  ports, and malformed-packet handling.
- Documented how to run local tests in `README.md`.

### Fixed
- Fixed `XOR-MAPPED-ADDRESS` encoding for IPv4: address bytes are now XORed
  only with the STUN magic cookie per RFC 5389 (previously also XORed with the
  first 4 bytes of the transaction ID, corrupting the mapped address for
  standard STUN clients).

### Changed
- Replaced per-call timestamp helpers in `stun-server.ts` with a centralized
  `logger.ts` module that patches `console.log/info/warn/error/debug` to prefix
  every message with a timestamp.
- Removed the hardcoded `Europe/Moscow` timestamp formatting from
  `stun-server.ts`.
- Added `LOG_TZ` setting (defaults to `UTC`, falls back to host timezone with a
  warning if the value is not a valid IANA timezone).
- Reorganized `dotenv-example` to document `LOG_TZ`, `bindIp`, and `bindPort`
  alongside rate-limit settings.

## [2026-04-03]

### Changed
- Switched configuration loading in `stun-server.ts` from `config.json`
  (`fs.readFileSync`) to environment variables via `Bun.env`.
- Switched per-host response logging from a 5-second debounce to logging once
  per host, with a 1-hour reset and periodic cleanup every 5 minutes.
- Quoted all values in `dotenv-example` for consistency.
- Updated `README.md` for the dotenv-based configuration workflow.

### Removed
- Removed `config_example.json` in favor of `dotenv-example`.
- Added `.env` and `config.json` to `.gitignore`.

## [2026-01-30]

### Changed
- Changed log timestamp format to `en-GB` with `Europe/Moscow` timezone
  (later superseded by the `logger.ts` module).

## [2025-12-17]

### Added
- Added example configuration file (`config_example.json`, later removed).
- Added `.gitignore`.

### Changed
- Made server bind address/port and rate-limit parameters configurable,
  with validation requiring positive values.
- Increased the documented/default rate limit from 300 to 15,000 requests per
  10 seconds with a 3-second pause.
- Added debounced logging for binding responses (log at most once per host per
  5 seconds).
- Updated `README.md` with configuration instructions.

## [2025-11-22]

### Added
- Added PM2 production deployment instructions to `README.md`.
- Added periodic timestamped logging and config-load logging.

### Changed
- Refactored the STUN server implementation into a `RateLimiter` class and
  helper functions using `node:dgram`.
- Cleaned up STUN message parsing and response handling.
- Repeated `README.md` and comment fixes.

## [2025-11-21]

### Added
- Initial implementation of the STUN server in TypeScript (`stun-server.ts`)
  supporting Binding Requests and responding with `XOR-MAPPED-ADDRESS`.
- Added `README.md` run instructions and Bun installation notes.
- Added MIT `LICENSE` (`Copyright (c) 2025 IvanDeus`).

### Changed
- Adjusted rate limit from 30 to 300 requests per 10 seconds.
