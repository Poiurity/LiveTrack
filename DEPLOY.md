# Deploying LiveTrack

This guide runs the entire LiveTrack stack on one fresh Hetzner VPS (Ubuntu).
It is accurate to this repo: the server listens on port 8080 (HTTP and the
hand-written `ws` WebSocket share that port), it runs SQL migrations on boot,
and PostGIS plus the server run as Docker Compose services. Nothing here has
been performed for you; follow the steps to stand up a host.

## 1. Overview

A single VPS runs `docker compose` with two services:

- `db`: PostGIS (`postgis/postgis:16-3.4`), data on the `db_data` volume.
- `server`: the Node + TypeScript server. On start it applies the SQL
  migrations in `server/migrations/` and then listens on 8080.

nginx runs on the host (not in Compose), terminates TLS, and reverse-proxies
both the WebSocket and the REST endpoints to `127.0.0.1:8080`. Phones connect
over `wss://` because mobile OSes require TLS for non-local hosts.

```mermaid
flowchart LR
  phone["Expo app (phone)"] -- "wss / https" --> nginx
  subgraph vps["Hetzner VPS"]
    nginx["nginx (TLS, :443)"] -- "http / ws :8080" --> server["server (Compose)"]
    server -- "db:5432" --> db["PostGIS (Compose)"]
  end
```

Ports at a glance:

- 443 / 80: nginx on the host (public).
- 8080: the `server` container, published to the host so nginx can reach it on
  loopback. You do not need to open 8080 to the public internet.
- 5432: PostGIS, internal to the Compose network as `db:5432`. Compose also
  publishes it on host `5433` for local development; on a server you can drop
  that mapping if you do not need host access to the database.

## 2. Prerequisites

- A domain name you control.
- A DNS **A** record pointing that domain (for example `track.example.com`) at
  the VPS public IP. TLS issuance needs this resolving before you run certbot.
- SSH access to the VPS as a user with `sudo`.

## 3. Steps

### 3.1 Install Docker Engine and the Compose plugin

Use Docker's convenience script, then add your user to the `docker` group:

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"
# log out and back in (or: newgrp docker) so the group change applies
docker --version
docker compose version
```

The `docker compose` (v2) plugin ships with this install, so no separate
`docker-compose` binary is needed.

### 3.2 Clone the repo and configure the environment

```bash
git clone <your-fork-or-repo-url> livetrack
cd livetrack
cp server/.env.example server/.env
```

Edit `server/.env` and set, at minimum:

- `JWT_SECRET`: a long random value. Generate one with:

  ```bash
  openssl rand -hex 32
  ```

- `DATABASE_URL`: point at the internal Compose database host, not localhost:

  ```
  DATABASE_URL=postgres://livetrack:livetrack@db:5432/livetrack
  ```

The remaining values (`JWT_TTL`, `PORT=8080`, `HEARTBEAT_INTERVAL_MS`,
`RATE_LIMIT_PER_SEC`, `MAX_FRAME_BYTES`) can keep their example defaults.

Note: `infra/docker-compose.yml` also defines `DATABASE_URL`, `JWT_SECRET`, and
the other server variables inline under the `server` service. Those inline
values win over `server/.env` for the container, so for a real deploy edit the
`JWT_SECRET` (and any value you want to change) in the compose file as well, or
refactor the service to read from an `env_file`. Do not ship the example
`dev-secret-change-me`.

### 3.3 Bring up the stack

```bash
docker compose -f infra/docker-compose.yml up -d --build
```

The `server` container runs the migrations on boot (`server/migrations/` in
numeric order) and then starts listening on 8080. The `db` service has a
healthcheck and `server` waits for it, so the first boot is correct even on a
cold volume. Confirm both are up:

```bash
docker compose -f infra/docker-compose.yml ps
curl http://127.0.0.1:8080/health   # -> {"status":"ok"}
```

### 3.4 Install nginx and a TLS certificate

```bash
sudo apt-get update && sudo apt-get install -y nginx certbot python3-certbot-nginx
```

Install the bundled site config and point it at your domain:

```bash
sudo cp infra/nginx/livetrack.conf /etc/nginx/sites-available/livetrack.conf
# replace the example.com placeholders with your real hostname:
sudo sed -i 's/example.com/track.example.com/g' /etc/nginx/sites-available/livetrack.conf
sudo ln -s /etc/nginx/sites-available/livetrack.conf /etc/nginx/sites-enabled/livetrack.conf
sudo rm -f /etc/nginx/sites-enabled/default   # avoid the default vhost shadowing yours
```

The config serves the ACME challenge from `/var/www/certbot`, so create it,
then issue the certificate (certbot edits the vhost and reloads nginx):

```bash
sudo mkdir -p /var/www/certbot
sudo certbot --nginx -d track.example.com
sudo nginx -t && sudo systemctl reload nginx
```

certbot installs a renewal timer automatically; renewals reload nginx for you.

### 3.5 Verify

```bash
curl https://track.example.com/health     # -> {"status":"ok"}
```

A WebSocket client should connect at `wss://track.example.com/?token=<jwt>`,
where the JWT comes from `POST /sessions`. Group analytics are served at
`GET /groups/:id/analytics`. Point the Expo app's server URL at
`wss://track.example.com` and stream from a real device to confirm end to end.

## Simpler alternative: Caddy

If you would rather not run certbot, Caddy fetches and renews TLS certificates
automatically. Install Caddy, then use this three-line `Caddyfile` instead of
the nginx config (Caddy proxies WebSockets transparently, no upgrade headers to
set by hand):

```caddyfile
track.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

Reload with `sudo systemctl reload caddy`. Caddy provisions the certificate on
the first request and renews it on its own, so there is no separate cert step.
Use either nginx or Caddy, not both, since they would contend for ports 80/443.

## Operations

- Logs: `docker compose -f infra/docker-compose.yml logs -f server`
  (swap `server` for `db` to follow the database).
- Data: PostGIS data lives in the named `db_data` volume and survives
  `docker compose down`. To wipe it, remove the volume explicitly with
  `docker compose -f infra/docker-compose.yml down -v`.
- Update: pull and rebuild in place.

  ```bash
  git pull
  docker compose -f infra/docker-compose.yml up -d --build
  ```

  New migrations in `server/migrations/` are applied automatically the next
  time the `server` container boots.
