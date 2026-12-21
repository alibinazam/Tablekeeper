# Tablekeeper

A multi-agent AI coding factory that plans, builds, and independently verifies a restaurant reservation API. Built with BAND Desktop, it handles availability, secure authentication, reservation management, conflict prevention, and atomic batch moves.

## Repository layout

- [`stage-1/`](stage-1/) — Stage 1 Node.js HTTP API implementation (`server.js`, `package.json`, `Dockerfile`, `RUN.md`, `PROJECT_OVERVIEW.md`).
- [`checks/`](checks/) — Verification check reports and pytest logs from Stage 1 runs (`s1-official-01`, `s1-final-02`–`06`, `s1-review-r12-01`–`02`).
- [`spec/`](spec/) — Tablekeeper stage specifications (`stage-1.md`–`stage-4.md`), sourced from `band-ai/dark-factory-wearedevs`.
- [`test/`](test/) — Tablekeeper pytest test suite (`stage_1`–`stage_4`), sourced from `band-ai/dark-factory-wearedevs`.
- [`licenses/`](licenses/) — Upstream license notices for third-party files (`spec/` and `test/`).

## Latest verification

From `checks/s1-review-r12-02/report.json` (revision `207b13e`):

- **Stage 1:** `pass` — **120 / 120** tests passed (`0` failed, `0` errors, `0` skipped).

## Running Stage 1

With Docker (from `stage-1/`):

```sh
docker build -t tablekeeper-stage-1 .
docker run --rm -e PORT=8080 -p 8080:8080 tablekeeper-stage-1
```

Or locally with Node.js (from `stage-1/`):

```sh
node server.js
```

The service listens on `0.0.0.0:8080` (configurable via `PORT`) and is ready when `GET /health` returns `{"status":"ok"}`.

## License

- Stage 1 implementation and repository files: [MIT License](LICENSE).
- `spec/` and `test/`: Apache License 2.0, sourced from [`band-ai/dark-factory-wearedevs`](https://github.com/band-ai/dark-factory-wearedevs) — see [licenses/dark-factory-wearedevs-APACHE-2.0.txt](licenses/dark-factory-wearedevs-APACHE-2.0.txt).
