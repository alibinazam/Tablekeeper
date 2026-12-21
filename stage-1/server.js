"use strict";

const http = require("http");
const crypto = require("crypto");

const state = {
  users: new Map(),
  restaurants: new Map(),
  reservations: new Map(),
  references: new Set(),
  tokens: new Map(),
  idempotency: new Map()
};

let counters = { user: 0, reservation: 0 };

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function error(res, status, code, message = code) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ error: { code, message } }));
}

function send(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (status === 204) {
    res.end();
  } else {
    res.end(JSON.stringify(value));
  }
}

function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function parseBody(req, res, callback) {
  let raw = "";
  req.on("data", chunk => {
    raw += chunk;
    if (raw.length > 10 * 1024 * 1024) req.destroy();
  });
  req.on("end", () => {
    if (!raw.length) {
      error(res, 400, "malformed_request");
      return;
    }
    let value;
    try { value = JSON.parse(raw); } catch {
      error(res, 400, "malformed_request");
      return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      error(res, 400, "malformed_request");
      return;
    }
    callback(value);
  });
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, stored) {
  if (!stored || typeof stored.salt !== "string" || typeof stored.hash !== "string") return false;
  const actual = crypto.scryptSync(password, stored.salt, 64).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(stored.hash, "hex"));
}

function authenticate(req, res) {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !/^Bearer [^ ]+$/.test(header)) {
    error(res, 401, "unauthenticated");
    return null;
  }
  const token = header.slice(7);
  const userId = state.tokens.get(token);
  if (!userId || !state.users.has(userId)) {
    error(res, 401, "unauthenticated");
    return null;
  }
  return state.users.get(userId);
}

function idempotencyResolve(req, res, user, body, successStatus) {
  const rawKey = req.headers["idempotency-key"];
  if (rawKey === undefined || rawKey === "" || (Array.isArray(rawKey) && rawKey.length === 0)) {
    error(res, 400, "missing_idempotency_key");
    return null;
  }
  const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;
  if (typeof key !== "string" || key.length === 0) {
    error(res, 400, "missing_idempotency_key");
    return null;
  }
  if (key.length > 255) {
    error(res, 422, "validation_failed");
    return null;
  }
  const path = req.url.split("?")[0];
  const scoped = user.id + "\u0000" + req.method + "\u0000" + path + "\u0000" + key;
  const existing = state.idempotency.get(scoped);
  if (existing) {
    const sameBody = canonical(existing.body) === canonical(body);
    const samePath = existing.method === req.method && existing.path === path;
    if (sameBody && samePath) {
      if (existing.failed) {
        state.idempotency.delete(scoped);
      } else {
        send(res, 200, existing.response);
        return null;
      }
    } else {
      error(res, 409, "idempotency_key_reuse");
      return null;
    }
  }
  return { scoped, successStatus };
}

function rememberIdempotency(req, ticket, body, response, status) {
  state.idempotency.set(ticket.scoped, {
    body: clone(body),
    method: req.method,
    path: req.url.split("?")[0],
    response: clone(response),
    status,
    failed: status >= 400
  });
}

function rememberFailedIdempotency(ticket) {
  // Failed 4xx keys are intentionally not retained.
}

function formatOffset(inst, zone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(inst);
  const v = {};
  for (const p of parts) if (p.type !== "literal") v[p.type] = p.value;
  const represented = Date.UTC(+v.year, +v.month - 1, +v.day, +v.hour, +v.minute, +v.second);
  return (represented - inst.getTime()) / 60000;
}

function resolveLocal(local, zone) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return { invalidFormat: true };
  const [datePart, timePart] = local.split("T");
  const [year, month, day] = datePart.split("-").map(Number);
  const [hour, minute] = timePart.split(":").map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return { invalidFormat: true };
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0);
  const check = new Date(wall);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute) {
    return { invalidFormat: true };
  }

  const offsets = new Set();
  for (const hours of [-36, -24, -12, 0, 12, 24, 36]) {
    const probe = new Date(wall + hours * 3600000);
    offsets.add(formatOffset(probe, zone));
  }
  const candidates = [];
  for (const offset of offsets) {
    const inst = new Date(wall - offset * 60000);
    if (formatLocal(inst, zone) === local) candidates.push(inst);
  }
  candidates.sort((a, b) => a.getTime() - b.getTime());
  return candidates.length ? { instant: candidates[0] } : { nonexistent: true };
}

function formatLocal(inst, zone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(inst);
  const v = {};
  for (const p of parts) if (p.type !== "literal") v[p.type] = p.value;
  return `${v.year}-${v.month}-${v.day}T${v.hour}:${v.minute}`;
}

function formatOffsetString(inst, zone) {
  const offset = formatOffset(inst, zone);
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(Math.round(offset));
  return sign + String(Math.floor(abs / 60)).padStart(2, "0") + ":" + String(abs % 60).padStart(2, "0");
}

function formatInstant(inst, zone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(inst);
  const v = {};
  for (const p of parts) if (p.type !== "literal") v[p.type] = p.value;
  return `${v.year}-${v.month}-${v.day}T${v.hour}:${v.minute}:${v.second}${formatOffsetString(inst, zone)}`;
}

function openingMinutes(restaurant, date) {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: restaurant.timezone, weekday: "short" })
    .format(new Date(`${date}T12:00:00Z`));
  const map = { Mon: "mon", Tue: "tue", Wed: "wed", Thu: "thu", Fri: "fri", Sat: "sat", Sun: "sun" };
  const entry = (restaurant.opening_hours || []).find(h => h.weekday === map[weekday]);
  if (!entry) return null;
  const toMinutes = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  return { opens: toMinutes(entry.opens), closes: toMinutes(entry.closes) };
}

function closingInstant(restaurant, date, closesMinute) {
  const hh = String(Math.floor(closesMinute / 60)).padStart(2, "0");
  const mm = String(closesMinute % 60).padStart(2, "0");
  return resolveLocal(date + "T" + hh + ":" + mm, restaurant.timezone).instant;
}

function validCalendarDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split("-").map(Number);
  const value = new Date(Date.UTC(year, month - 1, day));
  return value.getUTCFullYear() === year && value.getUTCMonth() === month - 1 &&
    value.getUTCDate() === day;
}

function overlaps(a, b) {
  return a.start.getTime() < b.end.getTime() && b.start.getTime() < a.end.getTime();
}

function reservationInterval(reservation, restaurant) {
  const start = new Date(reservation.start_instant);
  return { start, end: new Date(start.getTime() + restaurant.reservation_duration_minutes * 60000) };
}

function makeReference() {
  let ref;
  do {
    ref = crypto.randomBytes(6).toString("base64").replace(/[^A-Z0-9]/gi, "").toUpperCase().slice(0, 8);
    if (ref.length < 6) ref = crypto.randomBytes(6).toString("hex").toUpperCase().slice(0, 6);
  } while (!ref || state.references.has(ref));
  state.references.add(ref);
  return ref;
}

function reservationResponse(reservation) {
  const restaurant = state.restaurants.get(reservation.restaurant_id);
  const start = new Date(reservation.start_instant);
  const end = new Date(start.getTime() + restaurant.reservation_duration_minutes * 60000);
  return {
    reservation_id: reservation.id,
    reference: reservation.reference,
    restaurant_id: reservation.restaurant_id,
    table_id: reservation.table_id,
    party_size: reservation.party_size,
    status: reservation.status,
    starts_at_local: reservation.starts_at_local,
    starts_at: formatInstant(start, restaurant.timezone),
    ends_at: formatInstant(end, restaurant.timezone),
    created_at: formatInstant(new Date(reservation.created_at), "UTC")
  };
}

function validateParty(value) {
  if (!Number.isInteger(value) || value < 1) return false;
  return true;
}

function getUserReservations(userId) {
  return [...state.reservations.values()].filter(r => r.user_id === userId)
    .sort((a, b) => new Date(b.start_instant).getTime() - new Date(a.start_instant).getTime());
}

function validTimezone(zone) {
  if (typeof zone !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(new Date("2026-01-01T00:00:00Z"));
    return true;
  } catch {
    return false;
  }
}

function resetState(fixture) {
  if (!fixture || typeof fixture !== "object" || Array.isArray(fixture) ||
      !Array.isArray(fixture.users) || !Array.isArray(fixture.restaurants) ||
      !Array.isArray(fixture.reservations)) throw new Error("invalid fixture");

  for (const u of fixture.users) {
    if (!u || typeof u !== "object" || typeof u.id !== "string" || u.id.length < 1 || u.id.length > 64 ||
        typeof u.email !== "string" || typeof u.password !== "string" ||
        typeof u.display_name !== "string") throw new Error("invalid fixture");
  }
  for (const r of fixture.restaurants) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || r.id.length < 1 || r.id.length > 64 ||
        typeof r.name !== "string" || typeof r.timezone !== "string" ||
        !validTimezone(r.timezone) ||
        !Number.isInteger(r.slot_minutes) || r.slot_minutes < 1 ||
        !Number.isInteger(r.reservation_duration_minutes) || r.reservation_duration_minutes < 1 ||
        !Number.isInteger(r.cancellation_cutoff_minutes) || r.cancellation_cutoff_minutes < 0 ||
        !Array.isArray(r.opening_hours) || !Array.isArray(r.tables)) throw new Error("invalid fixture");
    const weekdays = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
    for (const h of r.opening_hours) {
      if (!h || typeof h !== "object" || !weekdays.has(h.weekday) ||
          typeof h.opens !== "string" || typeof h.closes !== "string") throw new Error("invalid fixture");
    }
    for (const t of r.tables) {
      if (!t || typeof t !== "object" || typeof t.id !== "string" ||
          t.id.length < 1 || t.id.length > 64 || typeof t.label !== "string" ||
          !Number.isInteger(t.capacity) || t.capacity < 1) throw new Error("invalid fixture");
    }
  }
  for (const r of fixture.reservations) {
    const idFields = ["id", "reference", "user_id", "restaurant_id", "table_id"];
    for (const field of idFields) {
      if (typeof r[field] !== "string" || r[field].length < 1 || r[field].length > 64) {
        throw new Error("invalid fixture");
      }
    }
    if (r.reference.length < 6 || r.reference.length > 12 ||
        !/^[A-Z0-9]+$/.test(r.reference)) throw new Error("invalid fixture");
    if (!Number.isInteger(r.party_size) || r.party_size < 1 ||
        typeof r.starts_at_local !== "string") throw new Error("invalid fixture");
  }
  const nextUsers = new Map();
  const nextRestaurants = new Map();
  const nextReservations = new Map();
  const nextReferences = new Set();

  for (const u of fixture.users) {
    const password = u.password;
    nextUsers.set(u.id, {
      id: u.id,
      email: u.email,
      display_name: u.display_name,
      password: hashPassword(password)
    });
  }
  for (const r of fixture.restaurants) {
    nextRestaurants.set(r.id, clone(r));
  }
  for (const r of fixture.reservations) {
    const restaurant = nextRestaurants.get(r.restaurant_id);
    if (!restaurant) throw new Error("invalid fixture");
    if (!(restaurant.tables || []).some(t => t.id === r.table_id)) throw new Error("invalid fixture");
    if (!Number.isInteger(r.party_size) || r.party_size < 1) throw new Error("invalid fixture");
    const resolved = resolveLocal(r.starts_at_local, restaurant.timezone);
    if (!resolved.instant) throw new Error("invalid fixture");
    nextReferences.add(r.reference);
    nextReservations.set(r.reference, {
      id: r.id,
      reference: r.reference,
      user_id: r.user_id,
      restaurant_id: r.restaurant_id,
      table_id: r.table_id,
      party_size: r.party_size,
      status: r.status || "confirmed",
      starts_at_local: r.starts_at_local,
      start_instant: resolved.instant.toISOString(),
      created_at: r.created_at || new Date().toISOString()
    });
  }

  state.users = nextUsers;
  state.restaurants = nextRestaurants;
  state.reservations = nextReservations;
  state.references = nextReferences;
  state.tokens = new Map();
  state.idempotency = new Map();
  counters = { user: 0, reservation: 0 };
}

function typeCheckAuth(body, passwordRequired) {
  for (const field of ["email", "password"]) {
    if (Object.prototype.hasOwnProperty.call(body, field) && typeof body[field] !== "string") return false;
  }
  if (passwordRequired && typeof body.password !== "string") return false;
  return true;
}

function parseUrl(req) {
  return new URL(req.url, "http://localhost");
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return null; }
}

function isEmail(value) {
  return typeof value === "string" && /^[^@\s]+@[^@\s]+$/.test(value);
}

function listReservationCheck(res, req, user) {
  const path = parseUrl(req).pathname;
  const match = path.match(/^\/reservations\/([^/]+)$/);
  if (!match) return false;
  const ref = safeDecode(match[1]);
  if (ref === null) { error(res, 404, "not_found"); return true; }
  const found = state.reservations.get(ref);
  if (!found || found.user_id !== user.id) {
    error(res, 404, "not_found");
    return true;
  }
  send(res, 200, reservationResponse(found));
  return true;
}

function cutoffPassed(reservation, restaurant) {
  const now = Date.now();
  const start = new Date(reservation.start_instant).getTime();
  return now >= start - restaurant.cancellation_cutoff_minutes * 60000;
}

function tableTaken(restaurantId, tableId, start, end, ignoreReference) {
  for (const r of state.reservations.values()) {
    if (r.status !== "confirmed" || r.restaurant_id !== restaurantId || r.table_id !== tableId) continue;
    if (ignoreReference && r.reference === ignoreReference) continue;
    const restaurant = state.restaurants.get(restaurantId);
    const interval = reservationInterval(r, restaurant);
    if (overlaps({ start, end }, interval)) return true;
  }
  return false;
}

function validateReservationFields(body, restaurant, table) {
  if (body.party_size !== undefined) {
    if (!validateParty(body.party_size)) return ["validation_failed", "validation_failed"];
  }
  if (body.starts_at_local !== undefined) {
    if (typeof body.starts_at_local !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(body.starts_at_local)) {
      return ["422", "validation_failed"];
    }
  }
  return null;
}

function createReservation(req, res, user, body, ticket) {
  for (const f of ["restaurant_id", "table_id", "starts_at_local"]) {
    if (typeof body[f] !== "string") {
      if (body[f] === undefined) { error(res, 422, "validation_failed"); return; }
      error(res, 400, "malformed_request"); return;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, "party_size") &&
      (typeof body.party_size !== "number" || !Number.isInteger(body.party_size))) {
    error(res, 422, "validation_failed"); return;
  }

  const restaurant = state.restaurants.get(body.restaurant_id);
  const table = restaurant && [...(restaurant.tables || [])].find(t => t.id === body.table_id);
  if (!restaurant || !table) { error(res, 404, "not_found"); return; }

  if (!validateParty(body.party_size)) { error(res, 422, "validation_failed"); return; }
  if (typeof body.starts_at_local !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(body.starts_at_local)) {
    error(res, 422, "validation_failed"); return;
  }

  const resolved = resolveLocal(body.starts_at_local, restaurant.timezone);
  if (resolved.invalidFormat) { error(res, 422, "validation_failed"); return; }
  if (resolved.nonexistent) { error(res, 422, "invalid_local_time"); return; }
  if (body.party_size > table.capacity) { error(res, 422, "party_exceeds_capacity"); return; }

  const start = resolved.instant;
  const end = new Date(start.getTime() + restaurant.reservation_duration_minutes * 60000);
  const date = body.starts_at_local.slice(0, 10);
  const hours = openingMinutes(restaurant, date);
  if (!hours) { error(res, 422, "outside_opening_hours"); return; }
  const startParts = formatLocal(start, restaurant.timezone);
  const startMinute = Number(startParts.slice(11, 13)) * 60 + Number(startParts.slice(14, 16));
  const close = closingInstant(restaurant, date, hours.closes);
  if (startMinute < hours.opens || !close || end.getTime() > close.getTime()) {
    error(res, 422, "outside_opening_hours"); return;
  }
  if ((startMinute - hours.opens) % restaurant.slot_minutes !== 0) {
    error(res, 422, "not_on_slot_grid"); return;
  }

  if (tableTaken(restaurant.id, table.id, start, end)) {
    error(res, 409, "table_unavailable"); return;
  }

  counters.reservation++;
  const reference = makeReference();
  const reservation = {
    id: "res_" + counters.reservation,
    reference,
    user_id: user.id,
    restaurant_id: restaurant.id,
    table_id: table.id,
    party_size: body.party_size,
    status: "confirmed",
    starts_at_local: body.starts_at_local,
    start_instant: start.toISOString(),
    created_at: new Date().toISOString()
  };
  state.reservations.set(reference, reservation);
  const response = reservationResponse(reservation);
  rememberIdempotency(req, ticket, body, response, 201);
  send(res, 201, response);
}

function amendReservation(req, res, user, body, ticket, reference) {
  const found = state.reservations.get(reference);
  if (!found || found.user_id !== user.id) { error(res, 404, "not_found"); return; }
  if (found.status === "cancelled") { error(res, 409, "reservation_cancelled"); return; }
  const restaurant = state.restaurants.get(found.restaurant_id);
  if (cutoffPassed(found, restaurant)) { error(res, 409, "cutoff_passed"); return; }

  for (const f of ["table_id", "starts_at_local"]) {
    if (Object.prototype.hasOwnProperty.call(body, f) && typeof body[f] !== "string") {
      error(res, 400, "malformed_request"); return;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, "party_size") &&
      typeof body.party_size !== "number") {
    error(res, 422, "validation_failed"); return;
  }

  const tableId = Object.prototype.hasOwnProperty.call(body, "table_id") ? body.table_id : found.table_id;
  const local = Object.prototype.hasOwnProperty.call(body, "starts_at_local") ? body.starts_at_local : found.starts_at_local;
  let party = Object.prototype.hasOwnProperty.call(body, "party_size") ? body.party_size : found.party_size;

  if (!validateParty(party)) { error(res, 422, "validation_failed"); return; }
  if (typeof local !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) {
    error(res, 422, "validation_failed"); return;
  }
  const table = (restaurant.tables || []).find(t => t.id === tableId);
  if (!table) { error(res, 404, "not_found"); return; }
  if (party > table.capacity) { error(res, 422, "party_exceeds_capacity"); return; }

  const resolved = resolveLocal(local, restaurant.timezone);
  if (resolved.invalidFormat) { error(res, 422, "validation_failed"); return; }
  if (resolved.nonexistent) { error(res, 422, "invalid_local_time"); return; }
  const start = resolved.instant;
  const end = new Date(start.getTime() + restaurant.reservation_duration_minutes * 60000);
  const date = local.slice(0, 10);
  const hours = openingMinutes(restaurant, date);
  if (!hours) { error(res, 422, "outside_opening_hours"); return; }
  const startMinute = Number(formatLocal(start, restaurant.timezone).slice(11, 13)) * 60 +
    Number(formatLocal(start, restaurant.timezone).slice(14, 16));
  const close = closingInstant(restaurant, date, hours.closes);
  if (startMinute < hours.opens || !close || end.getTime() > close.getTime()) {
    error(res, 422, "outside_opening_hours"); return;
  }
  if ((startMinute - hours.opens) % restaurant.slot_minutes !== 0) {
    error(res, 422, "not_on_slot_grid"); return;
  }
  if (tableTaken(restaurant.id, tableId, start, end, found.reference)) {
    error(res, 409, "table_unavailable"); return;
  }

  found.table_id = tableId;
  found.starts_at_local = local;
  found.party_size = party;
  found.start_instant = start.toISOString();
  send(res, 200, reservationResponse(found));
}

function handleReservationMove(req, res, user, body, ticket) {
  if (!Array.isArray(body.moves) || body.moves.length < 1 || body.moves.length > 8) {
    error(res, 422, "validation_failed"); return;
  }
  const refs = new Set();
  for (const move of body.moves) {
    if (!move || typeof move !== "object" || Array.isArray(move) ||
        typeof move.reference !== "string" || refs.has(move.reference)) {
      error(res, 422, "validation_failed"); return;
    }
    refs.add(move.reference);
  }

  const found = [];
  let restaurantId = null;
  for (const move of body.moves) {
    const r = state.reservations.get(move.reference);
    if (!r || r.user_id !== user.id) { error(res, 404, "not_found"); return; }
    if (restaurantId === null) restaurantId = r.restaurant_id;
    if (r.restaurant_id !== restaurantId) { error(res, 422, "validation_failed"); return; }
    found.push(r);
  }
  const restaurant = state.restaurants.get(restaurantId);

  const resulting = found.map(r => clone(r));
  for (let i = 0; i < body.moves.length; i++) {
    const r = found[i];
    const move = body.moves[i];
    if (r.status === "cancelled") { error(res, 409, "reservation_cancelled"); return; }
    if (cutoffPassed(r, restaurant)) { error(res, 409, "cutoff_passed"); return; }

    for (const f of ["table_id", "starts_at_local"]) {
      if (Object.prototype.hasOwnProperty.call(move, f) && typeof move[f] !== "string") {
        error(res, 400, "malformed_request"); return;
      }
    }
    if (Object.prototype.hasOwnProperty.call(move, "party_size") &&
        typeof move.party_size !== "number") {
      error(res, 422, "validation_failed"); return;
    }

    const tableId = Object.prototype.hasOwnProperty.call(move, "table_id") ? move.table_id : r.table_id;
    const local = Object.prototype.hasOwnProperty.call(move, "starts_at_local") ? move.starts_at_local : r.starts_at_local;
    const party = Object.prototype.hasOwnProperty.call(move, "party_size") ? move.party_size : r.party_size;
    if (!validateParty(party)) { error(res, 422, "validation_failed"); return; }
    if (typeof local !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) {
      error(res, 422, "validation_failed"); return;
    }
    const table = (restaurant.tables || []).find(t => t.id === tableId);
    if (!table) { error(res, 404, "not_found"); return; }
    if (party > table.capacity) { error(res, 422, "party_exceeds_capacity"); return; }
    const resolved = resolveLocal(local, restaurant.timezone);
    if (resolved.invalidFormat) { error(res, 422, "validation_failed"); return; }
    if (resolved.nonexistent) { error(res, 422, "invalid_local_time"); return; }
    const start = resolved.instant;
    const end = new Date(start.getTime() + restaurant.reservation_duration_minutes * 60000);
    const date = local.slice(0, 10);
    const hours = openingMinutes(restaurant, date);
    if (!hours) { error(res, 422, "outside_opening_hours"); return; }
    const startMinute = Number(formatLocal(start, restaurant.timezone).slice(11, 13)) * 60 +
      Number(formatLocal(start, restaurant.timezone).slice(14, 16));
    const close = closingInstant(restaurant, date, hours.closes);
    if (startMinute < hours.opens || !close || end.getTime() > close.getTime()) {
      error(res, 422, "outside_opening_hours"); return;
    }
    if ((startMinute - hours.opens) % restaurant.slot_minutes !== 0) {
      error(res, 422, "not_on_slot_grid"); return;
    }

    resulting[i].table_id = tableId;
    resulting[i].starts_at_local = local;
    resulting[i].party_size = party;
    resulting[i].start_instant = start.toISOString();
  }

  for (let i = 0; i < resulting.length; i++) {
    const a = resulting[i];
    const aStart = new Date(a.start_instant);
    const aEnd = new Date(aStart.getTime() + restaurant.reservation_duration_minutes * 60000);
    for (let j = i + 1; j < resulting.length; j++) {
      const b = resulting[j];
      if (a.table_id === b.table_id) {
        const bStart = new Date(b.start_instant);
        const bEnd = new Date(bStart.getTime() + restaurant.reservation_duration_minutes * 60000);
        if (overlaps({ start: aStart, end: aEnd }, { start: bStart, end: bEnd })) {
          error(res, 409, "table_unavailable"); return;
        }
      }
    }
  }

  const listedReferences = new Set(found.map(r => r.reference));
  for (const r of resulting) {
    const start = new Date(r.start_instant);
    const end = new Date(start.getTime() + restaurant.reservation_duration_minutes * 60000);
    for (const other of state.reservations.values()) {
      if (listedReferences.has(other.reference) || other.status !== "confirmed" ||
          other.restaurant_id !== restaurant.id || other.table_id !== r.table_id) continue;
      const otherInterval = reservationInterval(other, restaurant);
      if (overlaps({ start, end }, otherInterval)) {
        error(res, 409, "table_unavailable"); return;
      }
    }
  }

  for (const r of resulting) {
    const current = state.reservations.get(r.reference);
    Object.assign(current, r);
  }
  const response = { reservations: body.moves.map(move => reservationResponse(state.reservations.get(move.reference))) };
  rememberIdempotency(req, ticket, body, response, 201);
  send(res, 201, response);
}

function exportState() {
  const users = [...state.users.values()].map(u => ({
    id: u.id, email: u.email, display_name: u.display_name, password: u.password
  }));
  const restaurants = [...state.restaurants.values()].map(r => clone(r));
  const reservations = [...state.reservations.values()].map(r => clone(r));
  const tokens = [...state.tokens.entries()].map(([token, user_id]) => ({ token, user_id }));
  const idempotency = [];
  for (const [key, value] of state.idempotency.entries()) idempotency.push({ key, value: clone(value) });
  return {
    users,
    restaurants,
    reservations,
    references: [...state.references],
    tokens,
    idempotency,
    counters: clone(counters)
  };
}

function importState(value) {
  if (!Array.isArray(value.users) || !Array.isArray(value.restaurants) ||
      !Array.isArray(value.reservations) || !Array.isArray(value.tokens) ||
      !value.users.every(u => u && typeof u === "object" && typeof u.id === "string" &&
        u.id.length >= 1 && u.id.length <= 64 &&
        typeof u.email === "string" && typeof u.display_name === "string" &&
        u.password && typeof u.password.salt === "string" && typeof u.password.hash === "string") ||
      !value.restaurants.every(r => r && typeof r === "object" &&
        typeof r.id === "string" && r.id.length >= 1 && r.id.length <= 64 && typeof r.name === "string" &&
        typeof r.timezone === "string" && Number.isInteger(r.slot_minutes) && r.slot_minutes > 0 &&
        Number.isInteger(r.reservation_duration_minutes) && r.reservation_duration_minutes > 0 &&
        Number.isInteger(r.cancellation_cutoff_minutes) && r.cancellation_cutoff_minutes >= 0 &&
        Array.isArray(r.opening_hours) && Array.isArray(r.tables) &&
        r.opening_hours.every(h => h && typeof h === "object" &&
          typeof h.weekday === "string" && typeof h.opens === "string" && typeof h.closes === "string") &&
        r.tables.every(t => t && typeof t === "object" &&
          typeof t.id === "string" && t.id.length >= 1 && t.id.length <= 64 && typeof t.label === "string" &&
          Number.isInteger(t.capacity) && t.capacity >= 1)) ||
      !value.reservations.every(r => r && typeof r === "object" &&
        ["id", "reference", "user_id", "restaurant_id", "table_id"].every(field =>
          typeof r[field] === "string" && r[field].length >= 1 && r[field].length <= 64) &&
        Number.isInteger(r.party_size) && r.party_size >= 1 &&
        typeof r.starts_at_local === "string" && typeof r.start_instant === "string" &&
        typeof r.status === "string") ||
      !value.tokens.every(t => t && typeof t.token === "string" && typeof t.user_id === "string") ||
      (value.references !== undefined && !Array.isArray(value.references)) ||
      (value.idempotency !== undefined && !Array.isArray(value.idempotency)) ||
      (value.counters !== undefined && (!value.counters || typeof value.counters !== "object"))) {
    throw new Error("invalid state");
  }

  const nextUsers = new Map();
  const nextRestaurants = new Map();
  const nextReservations = new Map();
  const nextReferences = new Set();
  const nextTokens = new Map();
  const nextIdempotency = new Map();

  for (const u of value.users) nextUsers.set(u.id, u);
  for (const r of value.restaurants) nextRestaurants.set(r.id, r);
  for (const r of value.reservations) nextReservations.set(r.reference, r);
  for (const ref of value.references || []) {
    if (typeof ref !== "string") throw new Error("invalid state");
    nextReferences.add(ref);
  }
  for (const t of value.tokens) nextTokens.set(t.token, t.user_id);
  for (const item of value.idempotency || []) {
    if (!item || typeof item.key !== "string" || !item.value) throw new Error("invalid state");
    nextIdempotency.set(item.key, item.value);
  }

  state.users = nextUsers;
  state.restaurants = nextRestaurants;
  state.reservations = nextReservations;
  state.references = nextReferences;
  state.tokens = nextTokens;
  state.idempotency = nextIdempotency;
  counters = value.counters && typeof value.counters === "object"
    ? { user: Number(value.counters.user) || 0, reservation: Number(value.counters.reservation) || 0 }
    : { user: 0, reservation: 0 };
}

const server = http.createServer((req, res) => {
  const url = parseUrl(req);
  const path = url.pathname;

  if (req.method === "GET" && path === "/health") {
    send(res, 200, { status: "ok" }); return;
  }

  if (req.method === "POST" && path === "/_test/reset") {
    parseBody(req, res, body => {
      try { resetState(body); send(res, 204); }
      catch { error(res, 422, "validation_failed"); }
    });
    return;
  }

  if (req.method === "GET" && path === "/_test/export") {
    send(res, 200, { track: "tablekeeper", format_version: 1, state: exportState() }); return;
  }

  if (req.method === "POST" && path === "/_test/import") {
    parseBody(req, res, body => {
      if (body.track !== "tablekeeper" || body.format_version !== 1 ||
          !body.state || typeof body.state !== "object" ||
          !Array.isArray(body.state.users) || !Array.isArray(body.state.restaurants) ||
          !Array.isArray(body.state.reservations) || !Array.isArray(body.state.tokens)) {
        error(res, 422, "validation_failed"); return;
      }
      try { importState(body.state); send(res, 204); }
      catch { error(res, 422, "validation_failed"); }
    });
    return;
  }

  if (req.method === "POST" && path === "/auth/signup") {
    parseBody(req, res, body => {
      if (!Object.prototype.hasOwnProperty.call(body, "email") ||
          !Object.prototype.hasOwnProperty.call(body, "password") ||
          !Object.prototype.hasOwnProperty.call(body, "display_name")) {
        error(res, 422, "validation_failed"); return;
      }
      if (!typeCheckAuth(body, true)) { error(res, 400, "malformed_request"); return; }
      if (Object.prototype.hasOwnProperty.call(body, "display_name") &&
          typeof body.display_name !== "string") { error(res, 400, "malformed_request"); return; }
      if (!isEmail(body.email) || typeof body.display_name !== "string") {
        error(res, 422, "validation_failed"); return;
      }
      if (typeof body.password !== "string" || body.password.length < 8) {
        error(res, 422, "validation_failed"); return;
      }
      if ([...state.users.values()].some(u => u.email.toLowerCase() === body.email.toLowerCase())) {
        error(res, 409, "email_taken"); return;
      }
      let id;
      do {
        counters.user++;
        id = "u_" + counters.user;
      } while (state.users.has(id));
      const user = { id, email: body.email, display_name: body.display_name, password: hashPassword(body.password) };
      state.users.set(id, user);
      const token = crypto.randomBytes(24).toString("hex");
      state.tokens.set(token, id);
      send(res, 201, { user_id: id, display_name: body.display_name, token });
    });
    return;
  }

  if (req.method === "POST" && path === "/auth/login") {
    parseBody(req, res, body => {
      if (!Object.prototype.hasOwnProperty.call(body, "email") ||
          !Object.prototype.hasOwnProperty.call(body, "password")) {
        error(res, 422, "validation_failed"); return;
      }
      if (!typeCheckAuth(body, true)) { error(res, 400, "malformed_request"); return; }
      const user = [...state.users.values()].find(u => u.email.toLowerCase() === String(body.email || "").toLowerCase());
      if (!user || typeof body.password !== "string" || !verifyPassword(body.password, user.password)) {
        error(res, 401, "unauthenticated"); return;
      }
      const token = crypto.randomBytes(24).toString("hex");
      state.tokens.set(token, user.id);
      send(res, 200, { user_id: user.id, display_name: user.display_name, token });
    });
    return;
  }

  if (req.method === "GET" && path === "/restaurants") {
    const restaurants = [...state.restaurants.values()].map(r => ({
      id: r.id, name: r.name, timezone: r.timezone
    }));
    send(res, 200, { restaurants }); return;
  }

  if (req.method === "GET" && /^\/restaurants\/[^/]+$/.test(path)) {
    const id = safeDecode(path.slice("/restaurants/".length));
    if (id === null) { error(res, 404, "not_found"); return; }
    const restaurant = state.restaurants.get(id);
    if (!restaurant) { error(res, 404, "not_found"); return; }
    send(res, 200, clone(restaurant)); return;
  }

  if (req.method === "GET" && path === "/availability") {
    const restaurantId = url.searchParams.get("restaurant_id");
    const date = url.searchParams.get("date");
    const partyRaw = url.searchParams.get("party_size");
    if (restaurantId === null || date === null || partyRaw === null) {
      error(res, 422, "validation_failed"); return;
    }
    if (!/^\d+$/.test(partyRaw)) { error(res, 422, "validation_failed"); return; }
    const partySize = Number(partyRaw);
    if (!Number.isInteger(partySize) || partySize < 1) { error(res, 422, "validation_failed"); return; }
    if (!validCalendarDate(date)) { error(res, 422, "validation_failed"); return; }
    const restaurant = state.restaurants.get(restaurantId);
    if (!restaurant) { error(res, 404, "not_found"); return; }
    const hours = openingMinutes(restaurant, date);
    const slots = [];
    if (hours) {
      const close = closingInstant(restaurant, date, hours.closes);
      for (let minute = hours.opens;
           minute <= hours.closes;
           minute += restaurant.slot_minutes) {
        const hh = String(Math.floor(minute / 60)).padStart(2, "0");
        const mm = String(minute % 60).padStart(2, "0");
        const local = date + "T" + hh + ":" + mm;
        const resolved = resolveLocal(local, restaurant.timezone);
        if (!resolved.instant) continue;
        const start = resolved.instant;
        const end = new Date(start.getTime() + restaurant.reservation_duration_minutes * 60000);
        if (!close || end.getTime() > close.getTime()) continue;
        const available = [];
        for (const table of restaurant.tables || []) {
          if (table.capacity < partySize) continue;
          if (!tableTaken(restaurant.id, table.id, start, end)) available.push(table.id);
        }
        slots.push({
          starts_at_local: local,
          starts_at: formatInstant(start, restaurant.timezone),
          available_table_ids: available
        });
      }
    }
    send(res, 200, {
      restaurant_id: restaurant.id,
      date,
      timezone: restaurant.timezone,
      slots
    });
    return;
  }

  if (req.method === "POST" && path === "/reservations") {
    const user = authenticate(req, res);
    if (!user) return;
    parseBody(req, res, body => {
      const ticket = idempotencyResolve(req, res, user, body, 201);
      if (!ticket) return;
      createReservation(req, res, user, body, ticket);
    });
    return;
  }

  if (req.method === "POST" && path === "/reservation-moves") {
    const user = authenticate(req, res);
    if (!user) return;
    parseBody(req, res, body => {
      const ticket = idempotencyResolve(req, res, user, body, 201);
      if (!ticket) return;
      handleReservationMove(req, res, user, body, ticket);
    });
    return;
  }

  if (req.method === "GET" && path === "/reservations") {
    const user = authenticate(req, res);
    if (!user) return;
    send(res, 200, { reservations: getUserReservations(user.id).map(reservationResponse) });
    return;
  }

  if (req.method === "GET" && /^\/reservations\/[^/]+$/.test(path)) {
    const user = authenticate(req, res);
    if (!user) return;
    listReservationCheck(res, req, user);
    return;
  }

  if (req.method === "POST" && /^\/reservations\/[^/]+\/cancel$/.test(path)) {
    const user = authenticate(req, res);
    if (!user) return;
    const ref = safeDecode(path.split("/")[2]);
    if (ref === null) { error(res, 404, "not_found"); return; }
    const found = state.reservations.get(ref);
    if (!found || found.user_id !== user.id) { error(res, 404, "not_found"); return; }
    if (found.status === "cancelled") { send(res, 200, reservationResponse(found)); return; }
    const restaurant = state.restaurants.get(found.restaurant_id);
    if (cutoffPassed(found, restaurant)) { error(res, 409, "cutoff_passed"); return; }
    found.status = "cancelled";
    send(res, 200, reservationResponse(found));
    return;
  }

  if (req.method === "PATCH" && /^\/reservations\/[^/]+$/.test(path)) {
    const user = authenticate(req, res);
    if (!user) return;
    const ref = safeDecode(path.split("/")[2]);
    if (ref === null) { error(res, 404, "not_found"); return; }
    parseBody(req, res, body => amendReservation(req, res, user, body, null, ref));
    return;
  }

  error(res, 404, "not_found");
});

const port = Number(process.env.PORT || "8080");
server.listen(port, "0.0.0.0", () => {
  console.log("Tablekeeper listening on 0.0.0.0:" + port);
});
