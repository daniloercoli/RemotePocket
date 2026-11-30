# Edge request protection

The production nginx template rejects excessive HTTPS work before it reaches
Python. Its per-IP budgets are shared by nginx workers and use the TCP peer IP.
The application applies its own, usually stricter, endpoint and account budgets.

| Budget | Default sustained rate | Extra immediate burst | Concurrent requests/tunnels per IP |
| --- | --- | --- | --- |
| General HTTPS, including unknown routes and invalid credentials | 20 requests/second | 100 | 40 |
| Auth mutations and pairing | 30 requests/minute | 20 | Uses the general HTTPS budget |
| WebSocket upgrades to `/console/ws` and `/device/ws` | 60 upgrades/minute | 30 | 60 |

Auth mutations are `POST`, `PUT`, `PATCH` and `DELETE` under `/api/auth`, plus
`/api/devices/pair` and `/api/pairing-codes`. These endpoints share one additional
IP budget, including MFA, recovery and malformed payloads. Classification uses
nginx's normalized URI, including trailing slashes and escaped path characters.
Read requests and preflights keep the general HTTPS budget.

Burst capacity absorbs short groups of requests; it does not add to the sustained
rate. Accepted bursts pass immediately, and excess requests return `429` with the
normal security headers. nginx does not send an application `Retry-After` value.
Budgets recover automatically as requests stop. A WebSocket upgrade consumes one
request; subsequent messages use the application's control/frame limits. Existing
tunnels have their own connection budget and do not consume HTTP request slots.
HTTP/2 concurrent requests count separately. nginx counts connections only after
complete request headers: these settings do not cap all open TCP/TLS sockets.

The existing 64 KB body cap and 15 second body timeout remain; request headers also
have a 15 second timeout. Plain HTTP redirects and anonymous diagnostic rejections
return early in nginx, before request-limit enforcement, without reaching Python.
These controls do not protect against exhaustion of the host's network bandwidth.

## Configuration and NAT

Set these values in the environment used by `docker-compose.prod.yml`:

| Variable | Default | Accepted nginx format |
| --- | --- | --- |
| `MYDESK_EDGE_HTTP_RATE` | `20r/s` | Positive integer with `r/s` or `r/m` |
| `MYDESK_EDGE_HTTP_BURST` | `100` | Positive integer |
| `MYDESK_EDGE_AUTH_RATE` | `30r/m` | Positive integer with `r/s` or `r/m` |
| `MYDESK_EDGE_AUTH_BURST` | `20` | Positive integer |
| `MYDESK_EDGE_WS_RATE` | `60r/m` | Positive integer with `r/s` or `r/m` |
| `MYDESK_EDGE_WS_BURST` | `30` | Positive integer |
| `MYDESK_EDGE_HTTP_CONNECTIONS` | `40` | Positive integer |
| `MYDESK_EDGE_WS_CONNECTIONS` | `60` | Positive integer |
| `MYDESK_EDGE_DRY_RUN` | `off` | `on` or `off` |

All users and devices behind one NAT share these budgets. Measure ordinary login,
refresh and collective device reconnection traffic before lowering thresholds.
For initial observation, set `MYDESK_EDGE_DRY_RUN=on`: nginx records excess requests
and connections but forwards them. Application protections remain active.

Access logs append `limit_req` and `limit_conn` outcomes (`PASSED`, `REJECTED`, or
`REJECTED_DRY_RUN` where applicable); empty outcomes indicate a check did not run.
The format continues to omit query strings and headers. Review the access logs
to size budgets, then set dry-run to `off` for enforcement. nginx limit zones are
in memory and reset when the container is recreated; they are independent of the
application's Redis and database state.

The published stack exposes only nginx. nginx overwrites `X-Forwarded-For` with
the peer IP before forwarding to the private app. Do not expose the app port or
accept arbitrary forwarded headers. If adding a CDN or another proxy, explicitly
configure trusted proxy ranges and test the resulting client IP first; otherwise
all clients can share the proxy's budget. Origin access must also be restricted
if a CDN is intended to provide protection.

## Applying and checking settings

nginx reads these values when its container is created; restarting the existing
container does not import changed Compose environment values. Validate the
rendered configuration, then recreate nginx during an agreed maintenance window:

```sh
docker compose -f docker-compose.prod.yml config --quiet
docker compose -f docker-compose.prod.yml run --rm --no-deps nginx nginx -t
docker compose -f docker-compose.prod.yml up -d --no-deps --force-recreate nginx
```

The app must already be running for the `nginx -t` upstream name check. Recreating
nginx disconnects its active tunnels, so coordinate with users. This repository
does not install a firewall ban service or a CDN as part of these settings.

The integration tests render the shipped template with temporary certificates
and a loopback upstream, validate it with `nginx -t`, and exercise request and
connection rejection, URI variants, spoofed forwarding headers, live WebSocket
tunnels, log redaction and dry-run. Install a current nginx (1.25.1 or newer for
the template's `http2 on` directive), or set `MYDESK_TEST_NGINX` to its executable,
then run from `Server`:

```sh
python -m pytest tests/test_nginx_limits.py -q
```

Without an nginx executable these integration tests are skipped. They open only
loopback listeners and do not contact a deployment or require real credentials.
