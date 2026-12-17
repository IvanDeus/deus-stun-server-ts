# Changelog

All notable changes to `deus-stun-server-ts` are documented in this file.

> **Versioning note:** This project has no formal version numbers.
> There is no `package.json`, no version field in source files, and no Git tags.
> Entries are therefore grouped by date (latest first) rather than by
> semantic version. The latest state of `main` is treated as **Unreleased / Unversioned**.

## [Unreleased] - 2026-09-26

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
