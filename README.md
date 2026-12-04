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
Copy `.env.example` to `.env` and set `POSTGRES_PASSWORD` and `GRAFANA_ADMIN_PASSWORD` (both required):
- `POSTGRES_PASSWORD` (required, no default)
- `POSTGRES_USER` (default `postgres`)
- `POSTGRES_DB` (default `shorten_url`)
- `GRAFANA_ADMIN_PASSWORD` (required, no default)
- `GRAFANA_ADMIN_USER` (default `admin`)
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
- `AWS_REGION`: AWS region of the EC2 instance (e.g. `ap-southeast-1`)
- `APP_URL`: Public base URL for the `/health` smoke test (e.g. `http://your-domain-or-ip`)

## Monitoring (Prometheus + Grafana)
Prometheus scrapes `/metrics` from all `app` replicas every `15s` over the internal Docker network (`dns_sd_configs` on `app:3000`). Neither Prometheus nor `/metrics` is exposed publicly by Nginx.

Grafana binds only to `127.0.0.1:3001` with anonymous access disabled and auto-provisions the Prometheus datasource and the **URL Shortener Overview** dashboard.

### Access Grafana via AWS SSM Port Forwarding
```bash
aws ssm start-session \
  --target <EC2_INSTANCE_ID> \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["3001"],"localPortNumber":["3001"]}'
```
Then open `http://localhost:3001` and sign in with `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD`.

### Dashboard Panels
- **App Replicas Up**: `count(up == 1)`
- **Total Redirects (302)**: `sum(http_requests_total{route="/:code",status_code="302"})`
- **Request Rate (req/s)**: `sum by (route) (rate(http_requests_total[1m]))`
- **Latency p95 (s)**: `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))`
- **5xx Error Rate (req/s)**: `sum(rate(http_requests_total{status_code=~"5.."}[5m]))`
- **Process Resident Memory**: `process_resident_memory_bytes{job="url-shortener"}`

