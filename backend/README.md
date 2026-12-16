# SimTAK backend

A small Node.js service (Node 24 or newer). It takes unit updates from the
trainer console, builds CoT with `@tak-ps/node-cot`, and sends it to TAK Server
over TLS. It also reads typed orders, finds places and road routes, and stores
scenarios.

It listens on `127.0.0.1` only and does not serve the console page. For local use
see [Try it](../README.md#try-it).

## Settings

Set these in `backend/.env` (gitignored) or the service's environment.

| Name | Default | Meaning |
|---|---|---|
| `CONNECT_TAK` | off | `true`, `1` or `yes` sends to TAK Server. Anything else is dry-run |
| `TAK_SERVER_HOST` | none | TAK Server name, needed with `CONNECT_TAK` |
| `TAK_SERVER_PORT` | `8089` | TAK Server TLS port |
| `SIM_CERT_PATH` | `/opt/simtak/certs/TAK-SIM.pem` | SimTAK's certificate |
| `SIM_KEY_PATH` | `/opt/simtak/certs/TAK-SIM.key` | its key |
| `SIM_CA_PATH` | `/opt/simtak/certs/ca.pem` | the TAK Server's CA |
| `SIM_HTTP_PORT` | `8090` | port on 127.0.0.1 |
| `SIM_ROUTE_DRIVING_URL` | public OpenStreetMap service | your own OSRM service for driving |
| `SIM_ROUTE_WALKING_URL` | public OpenStreetMap service | the same for units on foot |
| `SIM_GEOCODE_URL` | public OpenStreetMap service | your own Nominatim service for place lookups |
| `SIM_ELEVATION_URL` | public Open-Meteo service | your own Open-Meteo service for ground height |
| `SIM_AREA_FILE` | `area.json` here | where the training area is saved |

`run-dev.sh` always runs in dry-run, whatever `.env` says.

## Dry-run and live

In dry-run the backend builds every message, logs it, and returns it in the
answer to `/sim-inject`. It never opens a connection to TAK Server and never reads
the certificate files.

With `CONNECT_TAK=true` it connects at start and reconnects 5 seconds after a
drop. Messages sent while it is disconnected are lost, not queued.

A unit or hazard goes stale on trainees' maps 120 seconds after its last update.
The console repeats anything that isn't moving every 30 seconds, so things only go
stale if the console page is closed. Stopping or removing a unit makes it stale at
once; a cleared hazard is deleted.

## Endpoints

| | |
|---|---|
| `POST /sim-inject` | one unit update, alert, chat message, or hazard (fire, flood, incident) |
| `POST /sim-command/parse` | a typed order; answers with steps, a question or an error |
| `GET /sim-geocode?q=&near=` | find a place; `near=lat,lon` looks around there first |
| `GET /sim-geocode?at=` | the town at `lat,lon` |
| `GET /sim-area`, `POST /sim-area` | read or save the training area and named places |
| `GET /sim-route?from=&to=&profile=` | road route, `driving` or `walking` |
| `GET /sim-scenario/list`, `GET /sim-scenario/load/:name` | saved scenarios |
| `POST /sim-scenario/save`, `POST /sim-scenario/delete/:name` | save or delete one |
| `GET /healthz` | is it running, and is it connected to TAK Server |

## Tests

`orders.test.js` checks that everyday phrases are read correctly, `world.test.js`
that heights, areas and place lookups work anywhere. With
Docker only:

```bash
docker run --rm -v "$PWD":/app:ro -w /app node:24-alpine node --test orders.test.js world.test.js
```

## Going live

SimTAK is meant to run in a training channel on a TAK Server. Before that:

1. **Channel and certificate.** Give SimTAK its own login and certificate, in the
   training channel and no other. TAK Server picks the channels from the
   certificate's name, so a certificate that is in a real channel sends the
   exercise there.
2. **Trainee logins** that are only in the training channel. A trainee's own chat
   and alerts go to every channel they have on.
3. **A login in front of the console.** The backend has none: anyone who can reach
   `/sim-inject` can send. Serve `web/` and forward `/sim-*` and `/healthz` to
   `127.0.0.1:8090` behind your web server's login.
4. **Alerts that can't be left behind.** TAK Server repeats an alert until it is
   cancelled, and today only the open console page cancels it.
5. **EXERCISE on every unit.** Alerts and chat carry it. Units only say "SimTAK
   training inject" in their remarks.
6. **A service** that starts the backend with the server.

Extracting the certificate from a `.p12` file (you are asked for its password):

```bash
openssl pkcs12 -in TAK-SIM.p12 -clcerts -nokeys -out TAK-SIM.pem
openssl pkcs12 -in TAK-SIM.p12 -nocerts -nodes -out TAK-SIM.key
chmod 600 TAK-SIM.key
```
