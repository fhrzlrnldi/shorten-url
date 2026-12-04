# URL Shortener

Minimalist URL shortener built with Node.js (TypeScript, Fastify), PostgreSQL (`pg`), Nginx, and Docker Compose.

## Features
- `GET /`: Web UI form to shorten URLs and view click counts
- `POST /api/links`: Create short link (`201 { code, shortUrl }`), rate-limited per real client IP
- `GET /:code`: Redirect `302` and atomically increment click count
- `GET /api/links/:code`: Link statistics (`code`, `url`, `clicks`, `createdAt`)
- `GET /health`: Application and PostgreSQL health check
- `GET /metrics`: Prometheus metrics (`@prometheus-io/client`), blocked from public access by Nginx

> **Note on Rate Limiting:** Rate limiting on `POST /api/links` stores counters in memory inside each `app` process. When running multiple replicas (`--scale app=3`), the limit is enforced independently per replica.

## Environment Variables
Copy `.env.example` to `.env` and set `POSTGRES_PASSWORD` (required):
- `POSTGRES_PASSWORD` (required, no default)
- `POSTGRES_USER` (default `postgres`)
- `POSTGRES_DB` (default `shorten_url`)
- `PORT` (fixed `3000` in Compose to match Nginx upstream; configurable for local run)
- `BASE_URL` (default `http://localhost`)
- `APP_IMAGE` (default `url-shortener:local`)

## Run with Docker Compose
```bash
cp .env.example .env
# Edit .env and set a real POSTGRES_PASSWORD
docker compose up --build -d
```
Open `http://localhost`.

Scale app replicas manually:
```bash
docker compose up -d --scale app=3
```

Stop services:
```bash
docker compose down
```

## Local Development & Verification
```bash
npm install
npm run typecheck
npm test
npm run build
```
To run locally against PostgreSQL without Docker Compose for `app`:
```bash
DATABASE_URL=postgres://postgres:<password>@localhost:5432/shorten_url BASE_URL=http://localhost:3000 npm start
```

## CI/CD (GitHub Actions)
Workflow: [.github/workflows/ci-cd.yml](.github/workflows/ci-cd.yml)
1. **`test`** (on `push` and `pull_request`): installs dependencies with `npm ci` using Node from `.nvmrc`, then runs `typecheck`, `test`, and `build`.
2. **`image`** (after `test`, only on `push` to `main`): builds a `linux/amd64` Docker image and pushes it to `ghcr.io` tagged with the commit SHA and `latest`.
3. **`deploy`** (after `image`, only on `push` to `main` when `vars.EC2_INSTANCE_ID` is set): authenticates to AWS via OIDC, deploys to `/opt/shorten-url` on EC2 using AWS SSM (`docker compose up -d --no-build --scale app=3 --wait` + recreates `nginx`), and runs a `/health` smoke test.

### GitHub Repository Variables (`Settings -> Secrets and variables -> Actions -> Variables`)
- `EC2_INSTANCE_ID`: Target EC2 instance ID (deploy is skipped if empty)
- `AWS_ROLE_ARN`: IAM role ARN trusted by GitHub OIDC
- `AWS_REGION`: AWS region of the EC2 instance (e.g. `ap-southeast-1`)
- `APP_URL`: Public base URL for the `/health` smoke test (e.g. `http://your-domain-or-ip`)

