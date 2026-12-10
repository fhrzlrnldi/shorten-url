# URL Shortener

Minimalist URL shortener built with Node.js (TypeScript, Fastify), PostgreSQL (`pg`), Nginx, and Docker Compose.

Live demo: http://15.134.54.187 ( depends if still works because of limit credit )

## Architecture
```text
Client -> Nginx (:80) -> app x3 (Fastify :3000) -> PostgreSQL (:5432)
                              ^
                              | scrapes /metrics every 15s (Docker DNS)
                         Prometheus (:9090, internal) <- Grafana (:3001)
```

## Features
- `GET /`: Web UI form to shorten URLs and view click counts
- `POST /api/links`: Create short link (`201 { code, shortUrl }`), rate-limited per real client IP
- `GET /:code`: Redirect `302` and atomically increment click count
- `GET /api/links/:code`: Link statistics (`code`, `url`, `clicks`, `createdAt`)
- `GET /health`: Application and PostgreSQL health check
- `GET /metrics`: Prometheus metrics (`@prometheus-io/client`), blocked from public access by Nginx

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
# Edit .env and set POSTGRES_PASSWORD and GRAFANA_ADMIN_PASSWORD
docker compose up --build -d --scale app=3
```
Open `http://localhost`.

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

## Deployment (AWS)
- Hosted on an EC2 `t3.small` (Ubuntu 24.04) instance in `ap-southeast-2` with an Elastic IP.
- Managed via Docker Compose in `/opt/shorten-url` using container images pulled from GHCR.
- Deployed from GitHub Actions via AWS SSM Run Command (no SSH), followed by a `/health` smoke test.

## CI/CD (GitHub Actions)
Workflow: [.github/workflows/ci-cd.yml](.github/workflows/ci-cd.yml)
1. **`test`** (on `push` to `main` and `pull_request`): installs dependencies with `npm ci` using Node from `.nvmrc`, then runs `typecheck`, `test`, and `build`.
2. **`image`** (after `test`, only on `push` to `main`): builds a `linux/amd64` Docker image and pushes it to `ghcr.io` tagged with the commit SHA and `latest`.
3. **`deploy`** (after `image`, only on `push` to `main` when `vars.EC2_INSTANCE_ID` is set): authenticates to AWS with IAM user access keys (`secrets.AWS_ACCESS_KEY_ID` and `secrets.AWS_SECRET_ACCESS_KEY`) via `aws-actions/configure-aws-credentials`, deploys to `/opt/shorten-url` on EC2 via AWS SSM Run Command (`docker compose pull`, `docker compose up -d --no-build --scale app=3 --wait`, recreates `nginx`), and runs a `/health` smoke test.

### GitHub Repository Secrets (`Settings -> Secrets and variables -> Actions -> Secrets`)
- `AWS_ACCESS_KEY_ID`: IAM user access key ID for SSM deployment
- `AWS_SECRET_ACCESS_KEY`: IAM user secret access key

### GitHub Repository Variables (`Settings -> Secrets and variables -> Actions -> Variables`)
- `EC2_INSTANCE_ID`: Target EC2 instance ID (deploy is skipped if empty)
- `AWS_REGION`: AWS region of the EC2 instance (e.g. `ap-southeast-2`)
- `APP_URL`: Public base URL for the `/health` smoke test (e.g. `http://15.134.54.187`)

## Security
- No secrets committed to the repository (`.env` stays on the server, CI credentials use GitHub Secrets).
- SSH port 22 is closed; server administration uses AWS SSM Session Manager.
- Security group opens only port 80 to the public.
- EC2 metadata requires IMDSv2.
- Deploy IAM user is scoped to `ssm:SendCommand` on the single target instance with `AWS-RunShellScript`, plus `ssm:GetCommandInvocation` and `ssm:ListCommandInvocations`.
- Application containers run as the non-root `node` user.
- Nginx blocks public access to `/metrics` (`403`).
- `POST /api/links` enforces rate limiting, with `trustProxy` restricted to internal Docker/loopback networks.

## Scaling
- Run multiple stateless replicas behind Nginx via `docker compose up -d --scale app=3`.
- Nginx uses Docker's DNS resolver (`127.0.0.11`) to distribute requests across all `app` replicas, and the Grafana dashboard tracks all 3 active replicas.
- Startup schema initialization uses a PostgreSQL advisory lock (`pg_advisory_xact_lock`) so concurrent replicas do not race on table creation.

## Logging & Monitoring
- Fastify emits structured JSON logs to stdout per replica; inspect them with `docker compose logs app`.
- All Compose services configure `json-file` log rotation (`max-size: 10m`, `max-file: 3`).
- Prometheus scrapes `/metrics` from all `app` replicas every `15s` over the internal Docker network (`dns_sd_configs` on `app:3000`). Neither Prometheus nor `/metrics` is exposed publicly by Nginx.
- Grafana is published on port `3001`, restricted by the security group to a single IP during demo (and closed afterwards), with login required and anonymous access disabled. It auto-provisions the Prometheus datasource and the **URL Shortener Overview** dashboard.

### Safer Alternative: Grafana via AWS SSM Port Forwarding
Bind Grafana only to `127.0.0.1:3001:3000` in `docker-compose.yml` instead of exposing port `3001`, then forward it locally with SSM:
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

## Screenshots
![Web UI](docs/webapp.png)
*Web UI for creating short links and viewing click counts.*

![Grafana Dashboard](docs/dashboard.png)
*Grafana dashboard monitoring all 3 app replicas.*

![Application Logs](docs/logs.png)
*Structured JSON logs across scaled app containers.*

## Known Limitations
- HTTP only without TLS (no custom domain or TLS certificate configured).
- Long-lived IAM access keys for CI deployment (OIDC is preferable, but requires AWS advanced features/paid plan).
- In-memory rate limiting applies independently per `app` replica.
- Single EC2 instance deployment without multi-AZ high availability.
