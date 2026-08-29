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

This history was extracted from the `backend/` subtree of
`https://github.com/vitheshakula/nursery-system.git`. The source repository is
retained as a local legacy backup; this extracted repository intentionally has no
remote until a dedicated repository is created.
