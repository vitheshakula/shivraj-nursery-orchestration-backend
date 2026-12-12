# Shivraj Nursery Orchestration Backend

This repository is the root of the shared NestJS and Prisma API. Run all commands
from this directory; there is no nested `backend/` project directory.

## Local development

1. Copy `.env.example` to `.env` and supply local development values.
2. Install dependencies with `npm install`.
3. Validate and generate the Prisma client with `npx prisma validate` and
   `npx prisma generate`.
4. Start the service with `npm run start:dev`.

The service preserves the existing global `/api` prefix and defaults to port
`4000`, so its local URL is `http://localhost:4000/api`. Do not apply database
migrations as part of ordinary validation.

## Shared workspace architecture

```text
Web (http://localhost:3000)
              |
              v
Orchestration Backend (http://localhost:4000/api)
              ^
              |
Mobile App ---+
  emulator: http://10.0.2.2:4000/api
  device:   http://<laptop-LAN-IP>:4000/api
              |
              v
       Neon PostgreSQL
```

The web and mobile clients communicate with this shared HTTP API. The backend is
the only application layer that communicates with Neon PostgreSQL.

## Login protection

`POST /api/auth/login` has these protections:

- **Two limits per client address** (every request counts, including successful ones; counted
  before any database or bcrypt work, so concurrent requests cannot exceed them; a blocked caller
  gets HTTP 429 with `Retry-After`):
  - 5 attempts per 60 seconds for one client address and one email address (hashed, lowercased,
    length-capped). A mistyped password is not repeated rapidly, and staff sharing one connection
    do not lock each other out.
  - 20 attempts per 60 seconds for one client address across all accounts.
  - The global 120 per 60 seconds also applies.
- **No account enumeration:**
  - Unknown, inactive and wrong-password logins return the same 401 body, and throttled requests
    return the same 429 body for existing and unknown accounts.
  - Each login performs exactly one bcrypt comparison. A dummy hash, created once at startup, stands
    in when no account matches. If it cannot be created, startup fails.
- **Email matching:** ASCII letters are matched case-insensitively, against the lowercase emails
  stored by `prisma/seed.ts`. Other characters must match exactly.
- **Input bounds:** email at most 254 characters, password at most 128; JSON bodies over the
  Express default (100 kB) get 413.

### Client identity and proxies

The rate limiter identifies a client by `CLIENT_IP_SOURCE`:

- `socket` (default): the connection's peer address. Forwarding headers are ignored, so nothing a
  client sends changes its bucket. `TRUST_PROXY_HOPS=n` (0-5, default 0) makes Express trust the
  last `n` `X-Forwarded-For` entries, for a known number of proxies.
- `cf-connecting-ip`: Cloudflare's header, used only when it is a valid IP address. **Only correct if
  the origin cannot be reached except through Cloudflare.** `worker/index.ts` sets it for the
  Worker -> Container deployment, where the container has no public address.

**Deployment blocker (owner decision).** The production API is believed to run on Render behind
Cloudflare, not through the Worker container. This has not been verified from this repository. On Render:

- With neither setting, every client shares one bucket (the load balancer's address), so normal use
  can reach 429. Set `TRUST_PROXY_HOPS` to the measured number of proxies, or
- restrict the origin to Cloudflare (Authenticated Origin Pulls, an IP allowlist, or an origin secret)
  and then set `CLIENT_IP_SOURCE=cf-connecting-ip`.

Do not set `cf-connecting-ip` while the `onrender.com` address is reachable directly: a caller could
forge the header and obtain a fresh bucket per value.

Production configuration is validated at start-up and the release, migration, backup and R2 procedures are in
[docs/production-runbook.md](docs/production-runbook.md). `GET /api/health` is liveness; `GET /api/health/ready`
checks the database.

### Limits

- **Throttler state is held in memory.** It resets on restart or redeploy and is not shared between
  instances, so with N instances the effective limit is up to N times higher. No distributed
  protection is claimed.
- **No account-wide lockout, deliberately.** An attacker cannot be told apart from the legitimate
  user, so a per-account block would let anyone lock the administrator out. The per-account limit
  above is keyed on the client address as well.
- bcrypt cost 10, equal timing and generic errors still cap guessing throughput; use a strong
  administrator password.

### JWT and passwords

- Tokens are HS256 only (signing and verification). `JWT_SECRET` must be at least 32 characters
  with some variety (`openssl rand -hex 32`); startup fails otherwise, without printing the value.
- The user's role and active status are read from the database on every request, so a role change or
  deactivation takes effect immediately, including for replays of idempotent requests.
- Newly set passwords (currently only the development seed) must be 12-72 bytes with at least 6
  distinct characters. Existing accounts are not affected. A failed seed exits non-zero.

This history was extracted from the `backend/` subtree of
`https://github.com/vitheshakula/nursery-system.git`. The source repository is
retained as a local legacy backup; this extracted repository intentionally has no
remote until a dedicated repository is created.
