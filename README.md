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

- **Per-client limit:** 5 requests per 60 seconds per client key, plus the
  global 120 per 60 seconds. Every request counts, including successful ones.
  The count is taken in the throttler guard before any database or bcrypt work,
  so concurrent requests cannot exceed it. A blocked client gets HTTP 429 with
  `Retry-After`.
- **No account enumeration:**
  - Unknown, inactive and wrong-password logins return the same 401 body.
  - Each one performs exactly one bcrypt comparison. A dummy hash, created once
    at startup, stands in when no account matches.
  - If the dummy hash cannot be created, startup fails.
- **Email matching:** ASCII letters are matched case-insensitively, against the
  lowercase emails stored by `prisma/seed.ts`. Other characters must match
  exactly.

Known limits:

- **The client key is not trustworthy yet.** It comes from `cf-connecting-ip`,
  falling back to the socket address.
  - A client reaching the Render origin directly can forge that header and get
    a fresh limit for each value.
  - Clients without the header share one bucket.
  - Until the trust boundary is fixed (Phase 2), the per-client limit only slows
    clients that cannot forge it.
- **What still holds against such clients:**
  - bcrypt cost 10: each guess costs the server real CPU, which caps total
    guessing throughput.
  - Generic errors and equal timing: no account discovery.
  - A strong administrator password.
- **There is deliberately no account-wide lockout.** The attacker cannot be
  told apart from the administrator, so any per-account block would let anyone
  lock the only administrator out. Account-aware limits are deferred until
  client identity is trustworthy (Phase 2).
- **Throttler state is held in memory.** It resets on restart or redeploy and
  is not shared between instances.

This history was extracted from the `backend/` subtree of
`https://github.com/vitheshakula/nursery-system.git`. The source repository is
retained as a local legacy backup; this extracted repository intentionally has no
remote until a dedicated repository is created.
