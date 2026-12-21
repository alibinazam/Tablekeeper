# Tablekeeper Stage 1 Project Overview

## What this project is

Tablekeeper Stage 1 is a backend HTTP API for restaurant table reservations. Diners can
browse restaurants and available time slots, create bookings, and manage their own
reservations. The service also provides test-control endpoints so an external test
harness can load fixtures and move service state between independent runs.

This stage is API-only: it does not include a website, restaurant-management interface,
database server, email delivery, or payment processing. Restaurant and table data come
from fixtures rather than public create/update endpoints.

## Main capabilities

- Browse restaurants and their details without signing in.
- Calculate availability from each restaurant's opening hours, slot interval, booking
  duration, table capacities, and existing confirmed reservations.
- Register diners and log them in to receive bearer tokens.
- Create, list, inspect, cancel, and amend a diner's reservations.
- Move up to eight of a diner's reservations in one atomic batch.
- Prevent overlapping confirmed reservations from occupying the same table.
- Make reservation creation and batch moves retry-safe through idempotency keys.
- Export and import the complete in-memory state, including credentials and successful
  idempotency receipts, for test-harness use.

## How the service is built

The implementation is a single `server.js` file using Node.js built-in `http` and
`crypto` modules; it has no runtime npm dependencies. The server stores its current
state in in-memory maps and sets for users, restaurants, reservations, references,
bearer tokens, and idempotency records. It listens on `0.0.0.0` and uses the `PORT`
environment variable, defaulting to `8080`.

The Docker image uses `node:20-alpine`, copies the application and its run instructions
into `/app`, and starts the server with Node. The intended launch is:

```sh
docker build -t tablekeeper-stage-1 .
docker run --rm -e PORT=8080 -p 8080:8080 tablekeeper-stage-1
```

The container does not require network access at runtime. Because service data is held
in memory, it is reset when the process/container restarts; durable database storage is
not part of this stage's requirements.

## Reservation and time model

Fixtures define users, restaurants, tables, opening hours, and optional existing
reservations. A restaurant specifies an IANA time zone, a slot interval in minutes, a
reservation duration, a cancellation cutoff, and weekly opening hours. Each table has
a capacity.

Availability is calculated by stepping through the opening-hours grid. A table is
offered only if its capacity is large enough and it has no overlapping confirmed
reservation. Reservation intervals are half-open: a booking ending at 20:30 does not
overlap one beginning at 20:30.

Reservation input uses the restaurant's local wall-clock time in
`YYYY-MM-DDTHH:MM` form. Responses include both that local time and RFC 3339 timestamps
with offsets. The requirements also cover daylight-saving changes: nonexistent local
times must be rejected, repeated times use the first occurrence, and duration is
measured in elapsed minutes.

## HTTP API

All API request and response bodies use JSON. Errors use a consistent structure:

```json
{ "error": { "code": "error_code", "message": "Human-readable description" } }
```

| Method and path | Authentication | Purpose |
| --- | --- | --- |
| `GET /health` | No | Readiness check; returns `{"status":"ok"}`. |
| `POST /_test/reset` | No | Replace all current state with a fixture. |
| `GET /_test/export` | No | Return a versioned snapshot of all state. |
| `POST /_test/import` | No | Validate and replace state from an export. |
| `POST /auth/signup` | No | Create an account and return a bearer token. |
| `POST /auth/login` | No | Verify credentials and return a bearer token. |
| `GET /restaurants` | No | List public restaurant summaries. |
| `GET /restaurants/{id}` | No | Get one restaurant, including its tables and hours. |
| `GET /availability` | No | Find time slots and available tables for a date and party size. |
| `POST /reservations` | Bearer token + idempotency key | Book one table and receive a confirmation reference. |
| `GET /reservations` | Bearer token | List the caller's bookings, newest start time first. |
| `GET /reservations/{reference}` | Bearer token | Read one of the caller's bookings. |
| `POST /reservations/{reference}/cancel` | Bearer token | Cancel a booking subject to its cutoff. |
| `PATCH /reservations/{reference}` | Bearer token | Amend a booking's table, time, or party size. |
| `POST /reservation-moves` | Bearer token + idempotency key | Atomically amend one to eight bookings. |

Protected reservation reads do not disclose another diner's booking: a missing
reservation and one owned by someone else both return `404`.

## Authentication, safety, and retries

Passwords are hashed with Node's scrypt implementation and a per-password random salt.
Login creates bearer tokens; tokens do not expire during the life of the process.
Authenticated users can only manage their own reservations.

Reservation creation and batch moves require an `Idempotency-Key`. The key is scoped to
the user, HTTP method, and request path. JSON bodies are compared canonically, so
whitespace and object-key ordering do not change whether a retry is considered identical.
A successful retry returns the saved response without performing the operation again.
Failed 4xx attempts leave the key available to retry.

The batch-move operation first constructs and validates the proposed changes, then
checks overlaps among the resulting bookings and with other confirmed bookings before
applying the changes. Its intended contract is all-or-nothing: a rejected batch must not
partially move bookings.

The test-control routes are deliberately unauthenticated to support the harness. In
particular, exports include password hashes, bearer tokens, and retry receipts. Treat
exported state as private test data and do not publish it.

## Local development and checks

Requirements are Node.js 20 or later and npm. The package scripts are:

```sh
npm start
npm test
```

There are currently no test files in the Stage 1 repository, so `npm test` completes
with **zero tests**; that is not evidence that the full API contract passes.

At the time this overview was written, a manual live smoke check succeeded for:

- `GET /health` (`200`, status `ok`);
- `POST /_test/reset` (`204`) with a small restaurant fixture;
- `GET /restaurants` (returned the fixture restaurant); and
- `GET /availability` (returned the expected opening-hours slots).

That smoke check does not exercise authentication, booking conflicts, DST boundaries,
idempotent concurrency, cancellation/amendment rules, batch atomicity, or export/import.
The official container harness and independent review are still required before treating
the implementation as accepted. Docker Desktop had reported that Windows' Virtual
Machine Platform feature was disabled, so container validation was not established by
the smoke check.

## Current repository status

The Stage 1 implementation is on branch `stage1-api`. The implementation commit observed
while preparing this document is `6f8dda14357528b3badd2639ebc86025f4ded53a`. The BAND
workflow had an independent review task in progress; the Lead also reported a reviewer
handoff routing problem, so the review outcome must be checked in BAND rather than
assumed from the implementation commit.

This overview describes the project and its intended contract. It is not a claim that
every requirement has passed the official harness.
