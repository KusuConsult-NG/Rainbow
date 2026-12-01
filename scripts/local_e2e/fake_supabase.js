/**
 * A local stand-in for Supabase: Auth, a PostgREST subset, and enough of the
 * realtime socket that subscriptions reach SUBSCRIBED instead of erroring.
 *
 * Why this exists. Every console finding in this repository so far came from
 * reading code or from unit tests of logic deliberately lifted out so it could
 * be tested. No screen had ever been rendered. A screen that renders is a
 * different claim from logic that passes: it covers the wiring between them,
 * which is where this system's worst defects lived.
 *
 * What it is NOT. It does not enforce row-level security, and it must never be
 * read as evidence that the deployed database does. Policies can only be proven
 * against a real PostgREST — `scripts/verify_rls.js` against a staging project.
 * This fake answers every query as the service role would.
 *
 * What it does enforce, because it is the one thing a fake can get wrong in a
 * way that HIDES a bug: unknown columns. PostgREST rejects a query naming a
 * column that does not exist, in full, both on read and on write. A tolerant
 * fake would turn the system's most expensive defect class into a pass. So the
 * column list comes from `supabase/migrations/` and an unknown column is a 400,
 * the same as production. An unknown TABLE — one no migration creates — is a
 * 404, likewise. A table the migrations DO create but `fixtures.js` does not
 * declare is served empty and accepts writes; it used to answer 201 and drop
 * them. See E2E_AUDIT_REPORT.md T-75.
 */

const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { tables, PEOPLE, PASSWORD, DOMAIN } = require('./fixtures');
const buildSchema = require('./schema');

// The schema is held in containers that are REFILLED rather than replaced, so
// every reference below keeps working when the migrations change under a
// stand-in that is already running. See `refreshSchema`.
const schema = {};
const relationships = {};
const columnDefaults = {};
let loadedGeneration = '';

function refreshSchema(reason) {
  const built = buildSchema.build();
  for (const target of [schema, relationships, columnDefaults]) {
    for (const key of Object.keys(target)) delete target[key];
  }
  Object.assign(schema, built.columns);
  Object.assign(relationships, built.relationships);
  Object.assign(columnDefaults, built.defaults);
  loadedGeneration = buildSchema.generation();
  if (reason) {
    console.log(
      `[fake] ${reason}: schema REBUILT — ${Object.keys(schema).length} tables, `
      + `alerts has ${(schema.alerts || []).length} columns`,
    );
  }
}
refreshSchema();

/**
 * Re-read the migrations when they have changed on disk.
 *
 * A stand-in left running across a migration otherwise rejects the column that
 * migration adds, exactly as it rejects one that does not exist — and the
 * screen built on it comes back empty while the harness names the screen. One
 * `stat` per file, at most once a second, and nothing is read unless the
 * fingerprint has moved.
 */
let lastChecked = 0;
function refreshSchemaIfStale() {
  const now = Date.now();
  if (now - lastChecked < 1000) return;
  lastChecked = now;
  if (buildSchema.generation() !== loadedGeneration) {
    refreshSchema('supabase/migrations/ changed while this stand-in was running');
  }
}

const PORT = Number(process.env.FAKE_SUPABASE_PORT || 54321);

/**
 * The fixtures as loaded, kept aside so a flow that dispatches an incident does
 * not change what the next flow sees. Without this the run's assertions depend
 * on their own order, which is the kind of test that passes until someone adds
 * a case in the middle.
 */
const PRISTINE = JSON.parse(JSON.stringify(tables));

/** Requests are recorded so the run can assert on what the app actually asked for. */
const log = [];
/** Columns the app named that the migrations do not define. Any entry fails the run. */
const unknownColumns = [];
/**
 * Tables the app named that NO migration creates. Any entry fails the run, for
 * the same reason an unknown column does: a tolerant fake turns a defect into a
 * pass.
 */
const unknownTables = [];
/** Writes the app performed, so a "did the broadcast actually send?" claim has evidence. */
const writes = [];
/** Every rpc the app called and this stand-in answered. */
const rpcCalls = [];
/**
 * Every rpc the app called that this stand-in does NOT implement. Any entry is a
 * screen or a flow running against a 501, and a harness that does not look at
 * this cannot tell that apart from a screen that works — which is exactly how
 * the Audit Logs screen was photographed empty and reported as rendering.
 */
const rpcMisses = [];

// ---------------------------------------------------------------------------
// Fixture self-check: a fixture column the schema does not define is a bug in
// the fixture, and would make the fake serve a field production cannot.
// ---------------------------------------------------------------------------
{
  const bad = [];
  for (const [table, rows] of Object.entries(tables)) {
    const allowed = schema[table];
    if (!allowed) {
      bad.push(`${table}: no such table in supabase/migrations/`);
      continue;
    }
    for (const key of new Set(rows.flatMap((r) => Object.keys(r)))) {
      if (!allowed.includes(key)) bad.push(`${table}.${key}`);
    }
  }
  if (bad.length) {
    console.error('[fake] FIXTURES NAME COLUMNS THAT DO NOT EXIST:\n  ' + bad.join('\n  '));
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

const b64url = (obj) =>
  Buffer.from(JSON.stringify(obj)).toString('base64url');

/**
 * A structurally real JWT. supabase-js reads `exp` off the payload to decide
 * whether to refresh, so a placeholder string is not enough; nothing local
 * verifies the signature.
 */
function mintToken(user) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url({ alg: 'HS256', typ: 'JWT' });
  const payload = b64url({
    aud: 'authenticated',
    exp: now + 3600,
    iat: now,
    iss: `http://127.0.0.1:${PORT}/auth/v1`,
    sub: user.id,
    email: user.email,
    role: 'authenticated',
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
  });
  const sig = crypto
    .createHmac('sha256', 'local-e2e-not-a-secret')
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

/** Digits only, so `0803…`, `+234803…` and `234803…` compare equal. */
function normalisePhone(value) {
  const digits = String(value || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  const national = digits.startsWith('234') ? digits.slice(3) : digits.replace(/^0/, '');
  return national;
}

const authUsers = PEOPLE.map((p) => ({
  id: p.id,
  aud: 'authenticated',
  role: 'authenticated',
  email: `${p.key}@${DOMAIN}`,
  email_confirmed_at: '2026-09-01T08:00:00.000Z',
  // The number the account was created with. A citizen has no email and no
  // password in production — the phone IS the identity — so the stand-in has
  // to know it in order to answer a real OTP sign-in.
  phone: PEOPLE.find((q) => q.key === p.key)?.phone || '',
  phone_confirmed_at: '2026-09-01T08:00:00.000Z',
  confirmed_at: '2026-09-01T08:00:00.000Z',
  last_sign_in_at: new Date().toISOString(),
  app_metadata: { provider: 'email', providers: ['email'] },
  user_metadata: {},
  identities: [],
  created_at: '2026-09-01T08:00:00.000Z',
  updated_at: '2026-09-01T08:00:00.000Z',
  is_anonymous: false,
}));

/** access_token -> user. Held in memory; the process is per-run. */
const sessions = new Map();

function session(user) {
  // Real Supabase stamps this at each sign-in. The stand-in used to set it once
  // when the user list was built, so every sign-in in a run carried the same
  // timestamp — which made two different sign-ins indistinguishable to anything
  // keying off it, and hid a re-entry-lock defect behind a backend that was not
  // behaving like the real one.
  user.last_sign_in_at = new Date().toISOString();
  const access_token = mintToken(user);
  sessions.set(access_token, user);
  return {
    access_token,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: crypto.randomBytes(16).toString('hex'),
    user,
  };
}

function bearer(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  return sessions.get(m[1]) || null;
}

// ---------------------------------------------------------------------------
// PostgREST subset
// ---------------------------------------------------------------------------

/**
 * Split `select=` into its own columns and its embedded resources.
 *
 * `select=*,profiles(full_name,role)` is two different things: a column list
 * and a request to embed another table. PostgREST will only do the second if a
 * foreign key joins them, so they have to be told apart rather than flattened —
 * an earlier version of this function concatenated the embed's columns into one
 * nonsense identifier and reported a fault that did not exist.
 *
 * Returns { columns, embeds } where `columns` is null for `*`.
 */
function parseSelect(select) {
  if (!select) return { columns: null, embeds: [] };
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of select) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur) parts.push(cur);

  const columns = [];
  const embeds = [];
  let sawStar = false;
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    const embed = part.match(/^([a-z_][a-z0-9_]*)\s*\(([\s\S]*)\)$/i);
    if (embed) {
      embeds.push({
        table: embed[1],
        columns: embed[2].split(',').map((c) => c.trim().split(':').pop().trim()).filter(Boolean),
      });
      continue;
    }
    const name = part.split(':').pop().trim();
    if (name === '*') { sawStar = true; continue; }
    columns.push(name);
  }
  return { columns: sawStar && !columns.length ? null : columns, embeds, sawStar };
}

const OPS = {
  eq: (a, b) => String(a) === b,
  neq: (a, b) => String(a) !== b,
  gt: (a, b) => Number(a) > Number(b),
  gte: (a, b) => Number(a) >= Number(b),
  lt: (a, b) => Number(a) < Number(b),
  lte: (a, b) => Number(a) <= Number(b),
  like: (a, b) => new RegExp('^' + b.replace(/%/g, '.*') + '$').test(String(a)),
  ilike: (a, b) => new RegExp('^' + b.replace(/%/g, '.*') + '$', 'i').test(String(a)),
  is: (a, b) => (b === 'null' ? a === null || a === undefined : String(a) === b),
  in: (a, b) =>
    b.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"|"$/g, '')).includes(String(a)),
};

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'and', 'or', 'not']);

/** Returns {rows} or {error}. `error` mirrors PostgREST's unknown-column 400. */
function query(table, params, noteUnknown) {
  const allowed = schema[table];
  if (!allowed) {
    return { error: { code: '42P01', message: `relation "public.${table}" does not exist` } };
  }

  const bad = [];
  const { columns: cols, embeds, sawStar } = parseSelect(params.get('select'));
  for (const c of cols || []) if (!allowed.includes(c)) bad.push(c);
  for (const [key] of params) {
    if (RESERVED.has(key)) continue;
    if (!allowed.includes(key)) bad.push(key);
  }
  // `order=` names a column too, and it is the one place a bad name is easiest
  // to miss: the query looks right, and the column only appears in a modifier.
  const order = params.get('order');
  if (order) {
    const c = order.split('.')[0];
    if (c && !allowed.includes(c)) bad.push(c);
  }
  if (bad.length) {
    for (const c of new Set(bad)) noteUnknown(table, c, 'read');
    return {
      error: {
        code: '42703',
        message: `column ${table}.${[...new Set(bad)][0]} does not exist`,
      },
    };
  }

  // Embedding needs a declared foreign key. Without one PostgREST refuses the
  // whole query, exactly as it does for an unknown column.
  for (const e of embeds) {
    const joined =
      (relationships[table] || []).includes(e.table) ||
      (relationships[e.table] || []).includes(table);
    if (!joined) {
      noteUnknown(table, `${e.table}(…) — no foreign key joins them`, 'embed');
      return {
        error: {
          code: 'PGRST200',
          message: `Could not find a relationship between '${table}' and '${e.table}' in the schema cache`,
        },
      };
    }
    for (const c of e.columns) {
      if (!(schema[e.table] || []).includes(c)) {
        noteUnknown(e.table, c, 'embed');
        return { error: { code: '42703', message: `column ${e.table}.${c} does not exist` } };
      }
    }
  }

  let rows = (tables[table] || []).slice();
  for (const [key, raw] of params) {
    if (RESERVED.has(key)) continue;
    const dot = raw.indexOf('.');
    const op = raw.slice(0, dot);
    const val = raw.slice(dot + 1);
    if (!OPS[op]) continue;
    rows = rows.filter((r) => OPS[op](r[key], val));
  }

  if (order) {
    const [col, ...rest] = order.split('.');
    const asc = !rest.includes('desc');
    rows.sort((a, b) => {
      const x = a[col], y = b[col];
      if (x === y) return 0;
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      return (x > y ? 1 : -1) * (asc ? 1 : -1);
    });
  }

  const total = rows.length;
  const limit = params.get('limit');
  if (limit) rows = rows.slice(0, Number(limit));

  if (cols && !sawStar) {
    rows = rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
  }
  return { rows, total };
}

function checkWriteColumns(table, body, noteUnknown) {
  const allowed = schema[table];
  if (!allowed) return { code: '42P01', message: `relation "public.${table}" does not exist` };
  const rows = Array.isArray(body) ? body : [body];
  const bad = new Set();
  for (const r of rows) for (const k of Object.keys(r || {})) if (!allowed.includes(k)) bad.add(k);
  if (bad.size) {
    for (const c of bad) noteUnknown(table, c, 'write');
    return { code: 'PGRST204', message: `Could not find the '${[...bad][0]}' column of '${table}' in the schema cache` };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const noteUnknown = (table, column, direction) => {
  const entry = `${table}.${column} (${direction})`;
  if (!unknownColumns.includes(entry)) unknownColumns.push(entry);
  console.error(`[fake] UNKNOWN COLUMN ${entry} — rejected, as PostgREST would`);
};

/**
 * Make sure `tables[table]` exists before a read or a write touches it.
 *
 * Returns true when the table is servable, false when nothing in
 * `supabase/migrations/` creates it — which in production is a 404 from
 * PostgREST, and here fails the run.
 *
 * A table the MIGRATIONS create but the FIXTURES do not declare is created
 * here, empty: the honest answer, and what a real project with that migration
 * applied and no rows in it returns.
 *
 * It used to be neither. `(tables[table] || [])` served every read and
 * `if (tables[table]) tables[table].push(row)` served every write, so a POST to
 * such a table came back **201 Created with the row echoed back** and nothing
 * was stored. Five tables the shipped product reads were in that state —
 * `incident_tracks` among them, the live route a dispatcher follows for the
 * length of an emergency. Every write to it was answered success and dropped,
 * every read came back empty, and no assertion could tell that apart from a
 * feature nobody had built. See E2E_AUDIT_REPORT.md T-75.
 */
function ensureTable(table) {
  if (tables[table]) return true;
  if (schema[table]) {
    tables[table] = [];
    console.log(
      `[fake] ${table} is in the migrations but not in fixtures.js — serving it `
      + 'EMPTY, and writes to it will now land',
    );
    return true;
  }
  if (!unknownTables.includes(table)) unknownTables.push(table);
  console.error(`[fake] UNKNOWN TABLE ${table} — rejected, as PostgREST would`);
  return false;
}

function body(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : null); } catch { resolve(null); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const send = (status, payload, extraHeaders = {}) => {
    const text = payload === null ? '' : JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-expose-headers': 'content-range',
      'access-control-allow-methods': 'GET,POST,PATCH,DELETE,HEAD,OPTIONS',
      ...extraHeaders,
    });
    res.end(req.method === 'HEAD' ? '' : text);
  };

  log.push({ method: req.method, path: url.pathname, search: url.search });

  // Before anything is answered from the schema, make sure the schema is the
  // one on disk. A migration applied while this process was up must not read
  // back as a column that does not exist.
  refreshSchemaIfStale();

  if (req.method === 'OPTIONS') return send(204, null);

  // ---- Auth -------------------------------------------------------------
  if (url.pathname === '/auth/v1/health') return send(200, { name: 'GoTrue', version: 'local-e2e' });

  if (url.pathname === '/auth/v1/settings') {
    return send(200, { external: { email: true }, disable_signup: false, mailer_autoconfirm: true });
  }

  if (url.pathname === '/auth/v1/token') {
    const grant = url.searchParams.get('grant_type');
    const b = await body(req);
    if (grant === 'password') {
      const user = authUsers.find((u) => u.email === String(b?.email || '').toLowerCase());
      if (!user || b?.password !== PASSWORD) {
        return send(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
      }
      return send(200, session(user));
    }
    if (grant === 'refresh_token') {
      const user = [...sessions.values()][0];
      if (!user) return send(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' });
      return send(200, session(user));
    }
    return send(400, { error: 'unsupported_grant_type' });
  }

  // ── Phone OTP: the only way a citizen signs in ─────────────────────────────
  //
  // The harness used to sign the citizen in through the app's demo bypass —
  // 08000000000 with the code 123456, which swapped in an email/password login
  // behind the scenes. That bypass is compiled out of release builds now
  // (AuthService.isDemoNumber returns false under kReleaseMode), because in a
  // shipped APK it was a published credential: the number is in the source and
  // the password is in the bundled .env, which extracts with `unzip`.
  //
  // So the harness could no longer sign a citizen in at all — which is itself
  // worth recording, because it means every citizen test in this suite had been
  // travelling through a door that production does not have. The stand-in
  // answers the REAL endpoints now, and the harness exercises the path a
  // citizen actually takes.
  //
  // The code is not checked against anything sent: there is no SMS here. Any
  // six digits are accepted for a known number, and an unknown number is
  // refused — which is the part that matters, because "the number decides which
  // account you land in" is the behaviour being relied on.
  if (url.pathname === '/auth/v1/otp' && req.method === 'POST') {
    const b = await body(req);
    const phone = normalisePhone(b?.phone);
    if (!phone) return send(400, { error: 'validation_failed', msg: 'phone is required' });
    const user = authUsers.find((u) => normalisePhone(u.phone) === phone);
    if (!user) {
      // GoTrue answers 200 whether or not the number is known, so that this
      // endpoint cannot be used to find out who has an account. The stand-in
      // does the same, and the sign-in fails at the verify step instead.
      return send(200, {});
    }
    return send(200, {});
  }

  if (url.pathname === '/auth/v1/verify' && req.method === 'POST') {
    const b = await body(req);
    const phone = normalisePhone(b?.phone);
    const token = String(b?.token || '');
    const user = authUsers.find((u) => normalisePhone(u.phone) === phone);
    if (!user || !/^\d{6}$/.test(token)) {
      return send(400, { error: 'invalid_grant', error_description: 'Token has expired or is invalid' });
    }
    return send(200, session(user));
  }

  if (url.pathname === '/auth/v1/user') {
    const user = bearer(req);
    if (!user) return send(401, { code: 401, message: 'invalid claim: missing sub claim' });
    return send(200, user);
  }

  // Admin user management, used by /api/admin/provision. Staff accounts can no
  // longer be created from the browser — a signup may not choose its own role —
  // so this is the path a commander's provisioning actually takes.
  if (url.pathname === '/auth/v1/admin/users' && req.method === 'POST') {
    const b = await body(req);
    const email = String(b?.email || '').toLowerCase();
    if (authUsers.some((u) => u.email === email)) {
      return send(422, { code: 'email_exists', message: 'A user with this email address has already been registered' });
    }
    const user = {
      id: crypto.randomUUID(),
      aud: 'authenticated',
      role: 'authenticated',
      email,
      email_confirmed_at: new Date().toISOString(),
      phone: '',
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: b?.user_metadata ?? {},
      identities: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      is_anonymous: false,
    };
    authUsers.push(user);
    // The database trigger creates the profile, as a CITIZEN whatever the
    // metadata asked for. Modelling that here is the point: if the route stopped
    // setting the role afterwards, the account would silently be a citizen and
    // the run would catch it.
    tables.profiles.push({
      id: user.id,
      email,
      full_name: b?.user_metadata?.full_name ?? 'User',
      role: 'CITIZEN',
      badge_number: null,
      agency: null,
      tier: null,
      geo_lga: null,
      geo_ward: null,
      geo_pu: null,
      phone: b?.user_metadata?.phone ?? null,
      fcm_token: null,
      push_enabled: true,
      profile_complete: false,
      is_active: true,
      last_seen: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    return send(200, { user });
  }

  if (url.pathname.startsWith('/auth/v1/admin/users/') && req.method === 'DELETE') {
    const id = url.pathname.split('/').pop();
    const i = authUsers.findIndex((u) => u.id === id);
    if (i >= 0) authUsers.splice(i, 1);
    tables.profiles = tables.profiles.filter((p) => p.id !== id);
    return send(200, {});
  }

  if (url.pathname === '/auth/v1/logout') {
    const h = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    sessions.delete(h);
    return send(204, null);
  }

  // ---- RPC ---------------------------------------------------------------
  //
  // THIS STAND-IN HAD NO RPC AT ALL, AND NOTHING NOTICED.
  //
  // `/rest/v1/rpc/audit_trail` fell through to the table router below, which
  // took the whole path segment as a relation name and answered
  //
  //     400 {"code":"42P01","message":"relation \"public.rpc/audit_trail\" does not exist"}
  //
  // So every RPC either app makes — fifteen functions, including the one the
  // Audit Logs screen is built on and the one that issues a handset's SMS
  // fallback key on every sign-in — was refused, in a run that reported
  // 46/46 and 15/15. The console's own report file holds the proof:
  //
  //     ('hq:audit', 'Failed to load resource: ... 400 (Bad Request)')
  //     ('hq:audit', '[AUDIT_TRAIL_ERR] [object Object]')
  //
  // recorded in `browserProblems`, which nothing asserts on. An empty audit
  // screen was photographed as evidence that the audit screen renders.
  //
  // Two changes. The functions the browser flows actually reach are
  // implemented over the same in-memory tables as everything else; and anything
  // NOT implemented answers 501 with its own name, so the next one to be added
  // in the apps shows up as "the stand-in does not implement X" instead of as a
  // lie about a missing relation.
  const RPCS = {
    /**
     * The ward check-in (20261201000000_ward_check_ins.sql), mirrored: takes
     * nothing from the phone, counts the caller once per 15 minutes in the
     * ward their PROFILE is registered to, and answers whether it counted.
     * Keys are a simple upper-case trim here; the SQL uses geo_key().
     */
    check_in(_body, user) {
      if (!user) return false;
      const profile = (tables.profiles || []).find((p) => p.id === user.id);
      const lga = String(profile?.geo_lga || '').trim();
      const ward = String(profile?.geo_ward || '').trim();
      if (!lga || !ward) return false;
      const bucket = new Date(Math.floor(Date.now() / 900000) * 900000).toISOString();
      tables.ward_check_in_once = tables.ward_check_in_once || [];
      if (tables.ward_check_in_once.some((r) => r.user_id === user.id && r.bucket === bucket)) return false;
      tables.ward_check_in_once.push({ user_id: user.id, bucket });
      tables.ward_check_ins = tables.ward_check_ins || [];
      const key = (v) => v.toUpperCase().replace(/\s+/g, ' ');
      const row = tables.ward_check_ins.find(
        (r) => r.bucket === bucket && r.lga_key === key(lga) && r.ward_key === key(ward),
      );
      if (row) row.phones += 1;
      else tables.ward_check_ins.push({ bucket, lga_key: key(lga), ward_key: key(ward), geo_lga: lga, geo_ward: ward, phones: 1 });
      return true;
    },

    /**
     * Flattens `alerts.escalation_log` the way the SQL does: one row per entry,
     * newest first. Deliberately mirrors the column ORDER and the coalesce
     * chain of public.audit_trail(), because the console reads these by name
     * and renders `from_tier → to_tier` out of `detail`.
     */
    audit_trail(body) {
      const limit = Math.max(1, Math.min(Number(body?.p_limit) || 100, 500));
      const out = [];
      for (const a of tables.alerts || []) {
        const log = Array.isArray(a.escalation_log) ? a.escalation_log : [];
        for (const e of log) {
          out.push({
            alert_id: a.id,
            reference: a.public_reference || String(a.id).slice(0, 8),
            incident: a.type,
            at: e.at || a.updated_at || a.created_at,
            action: String(
              e.action || (e.from_tier ? 'ESCALATED' : 'UPDATED'),
            ).toUpperCase(),
            actor: e.by || e.by_email || 'SYSTEM',
            detail: e.from_tier
              ? `${e.from_tier} → ${e.to_tier}`
                + (e.reason ? ` (${e.reason})` : '')
              : (e.reason || ''),
          });
        }
      }
      out.sort((x, y) => String(y.at).localeCompare(String(x.at)));
      return out.slice(0, limit);
    },

    /**
     * Issues a device key, as `RETURNS TABLE (device_ref BYTEA, secret BYTEA)`.
     * PostgREST renders BYTEA as a `\x…` hex string and the app decodes exactly
     * that, so the shape matters as much as the values: returning base64 here
     * would be read as hex and produce a key the ingest route cannot match.
     */
    register_sms_device(body, user) {
      if (!user) {
        return { error: { code: 'P0001', message: 'not signed in' } };
      }
      const ref = crypto.randomBytes(4);
      const secret = crypto.randomBytes(32);
      tables.sms_device_keys = tables.sms_device_keys || [];
      for (const row of tables.sms_device_keys) {
        if (row.user_id === user.id && !row.revoked_at) {
          row.revoked_at = new Date().toISOString();
        }
      }
      tables.sms_device_keys.push({
        device_ref: `\\x${ref.toString('hex')}`,
        user_id: user.id,
        secret: `\\x${secret.toString('hex')}`,
        created_at: new Date().toISOString(),
        last_used_at: null,
        revoked_at: null,
      });
      return [{
        device_ref: `\\x${ref.toString('hex')}`,
        secret: `\\x${secret.toString('hex')}`,
      }];
    },

    /**
     * The persisted AI debrief for one incident, newest first.
     *
     * `RETURNS TABLE (body, model, requested_by, created_at)`, so a list even
     * though the dossier reads one. The console was reading this through a 400
     * and showing "no AI summary" for every incident, which is also what a
     * genuinely ungenerated report looks like (T-7 is the same confusion, one
     * layer up).
     */
    latest_ai_report(args) {
      const id = args?.p_alert_id;
      // p_kind IS PART OF THE CONTRACT, not an optional filter. 'summary' is the
      // forensic debrief and 'triage' is a classification recommendation; the
      // migration keeps them apart because, in its own words, "a triage
      // recommendation is not a report". Ignoring it here would have handed the
      // dossier a triage row and rendered it as the debrief.
      const kind = args?.p_kind;
      const rows = (tables.incident_ai_reports || [])
        .filter((r) => r.alert_id === id && (!kind || r.kind === kind))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      return rows.slice(0, 1).map((r) => ({
        body: r.body, model: r.model,
        requested_by: r.requested_by, created_at: r.created_at,
      }));
    },

    /**
     * How much to believe a USSD report, from the caller's history and from
     * independent reports near the same place.
     *
     * Counted off the same in-memory alerts, with `geo_key` folding applied the
     * crude way (upper-case, collapse runs of whitespace) — enough for the panel
     * to render a verdict, and NOT a reimplementation of public.geo_key(), which
     * the SQL behaviour harness covers against real PostgreSQL.
     */
    ussd_report_credibility(args) {
      const key = (v) => String(v || '').toUpperCase().replace(/\s+/g, ' ').trim();
      const all = tables.alerts || [];
      const it = all.find((a) => a.id === args?.p_alert_id);
      if (!it) return [];
      const byCaller = all.filter(
        (a) => a.reporter_msisdn && a.reporter_msisdn === it.reporter_msisdn);
      const near = all.filter(
        (a) => a.id !== it.id
          && key(a.geo_lga) === key(it.geo_lga)
          && key(a.geo_ward) === key(it.geo_ward));
      return [{
        first_time_caller: byCaller.length <= 1,
        caller_report_count: byCaller.length,
        caller_false_reports: byCaller.filter((a) => a.false_report_at).length,
        caller_known_days: 0,
        callback_offered: !!it.caller_may_be_called,
        corroborating_reports: near.length,
        corroborating_numbers: new Set(
          near.map((a) => a.reporter_msisdn).filter(Boolean)).size,
      }];
    },

    /** Marks a USSD report confirmed. `RETURNS TABLE (confirmed, tier)`. */
    confirm_ussd_report(args) {
      const row = (tables.alerts || []).find((a) => a.id === args?.p_alert_id);
      if (!row || !row.assigned_tier) return [];
      row.ussd_confirmed_at = new Date().toISOString();
      return [{ confirmed: true, tier: row.assigned_tier }];
    },

    /** Marks a report false. `RETURNS BOOLEAN`, so a bare value, not a row. */
    mark_false_report(args) {
      const row = (tables.alerts || []).find((a) => a.id === args?.p_alert_id);
      if (!row) return false;
      row.false_report_at = new Date().toISOString();
      return true;
    },

    /** Retires this user's keys on sign-out. Returns the count, as the SQL does. */
    revoke_sms_device_keys(body, user) {
      if (!user) return 0;
      let n = 0;
      for (const row of tables.sms_device_keys || []) {
        if (row.user_id === user.id && !row.revoked_at) {
          row.revoked_at = new Date().toISOString();
          n += 1;
        }
      }
      return n;
    },
  };

  if (url.pathname.startsWith('/rest/v1/rpc/')) {
    const fn = url.pathname.slice('/rest/v1/rpc/'.length);
    const impl = RPCS[fn];
    if (!impl) {
      rpcMisses.push(fn);
      return send(501, {
        code: 'FAKE_NO_RPC',
        message: `the local stand-in does not implement rpc ${fn}(). `
          + `It is defined in supabase/migrations/ and real PostgREST would run `
          + `it; add it to RPCS in scripts/local_e2e/fake_supabase.js, or assert `
          + `on this refusal instead of letting the screen render empty.`,
      });
    }
    const args = req.method === 'POST' ? await body(req) : null;
    const result = impl(args, bearer(req));
    if (result && result.error) return send(400, result.error);
    rpcCalls.push({ fn, args });
    return send(200, result);
  }

  // ---- PostgREST --------------------------------------------------------
  if (url.pathname.startsWith('/rest/v1/')) {
    const table = url.pathname.slice('/rest/v1/'.length);
    const single = String(req.headers.accept || '').includes('vnd.pgrst.object');

    // One guard for every verb below, so a read and a write cannot disagree
    // about whether the table exists.
    if (!ensureTable(table)) {
      return send(404, {
        code: 'PGRST205',
        message: `Could not find the table 'public.${table}' in the schema cache`,
      });
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      const r = query(table, url.searchParams, noteUnknown);
      if (r.error) return send(400, r.error);
      const wantsCount = String(req.headers.prefer || '').includes('count=');
      const headers = wantsCount
        ? { 'content-range': `0-${Math.max(r.total - 1, 0)}/${r.total}` }
        : {};
      if (single) {
        if (r.rows.length !== 1) {
          return send(406, {
            code: 'PGRST116',
            message: `JSON object requested, multiple (or no) rows returned`,
          });
        }
        return send(200, r.rows[0], headers);
      }
      return send(200, r.rows, headers);
    }

    if (req.method === 'POST' || req.method === 'PATCH') {
      const b = await body(req);
      const err = checkWriteColumns(table, b, noteUnknown);
      if (err) return send(400, err);
      const rows = Array.isArray(b) ? b : [b];
      // Which key made the write, so a run can tell a browser write from a
      // server one. "The browser must never set a role" is only checkable if
      // the two are distinguishable, and they are: the service key never
      // reaches a browser (supabase-server.ts is import-guarded).
      const key = req.headers.apikey
        || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      writes.push({
        table,
        method: req.method,
        rows,
        filters: url.search,
        viaServiceKey: String(key).includes('service'),
      });

      if (req.method === 'PATCH') {
        // Apply the patch to the in-memory fixture so a screenshot taken after
        // an action shows the board the action produced.
        const r = query(table, url.searchParams, noteUnknown);
        if (r.error) return send(400, r.error);
        const ids = new Set(r.rows.map((x) => x.id));
        const changed = [];
        for (const row of tables[table] || []) {
          if (ids.has(row.id)) {
            const before = { ...row };
            Object.assign(row, rows[0]);
            changed.push([row, before]);
          }
        }
        for (const [after, before] of changed) emitChange(table, 'UPDATE', after, before);
        return send(200, [...ids].map((id) => (tables[table] || []).find((x) => x.id === id)));
      }

      // An upsert must MERGE, not append. PostgREST decides that from
      // `Prefer: resolution=merge-duplicates` (what supabase-js sends for
      // `.upsert()`) together with the conflict target, defaulting to the
      // primary key.
      //
      // Appending instead produced two `profiles` rows with the same id, and
      // the app's own profile lookup uses `.single()` — so it failed with
      // "Results contain 2 rows", the role stayed unknown, and the router
      // parked the user on the login screen forever. That read as a broken
      // login for an hour. It was this fake.
      const prefer = String(req.headers.prefer || '');
      const merging = prefer.includes('resolution=merge-duplicates');
      const conflictKey = url.searchParams.get('on_conflict') || 'id';

      // Apply the schema's own DEFAULTs for columns the caller omitted.
      //
      // Without this the fake stored exactly what was POSTed, so
      // `alerts.assigned_tier DEFAULT 'UNIT'` — the thing that puts an alert
      // at the bottom of the command chain — came back NULL, and a run
      // reported that citizen reports never reach the polling unit. They do:
      // the default is proven against real PostgreSQL. It was the stand-in
      // that did not model it.
      const defs = columnDefaults[table] || {};
      const created = [];
      for (const r of rows) {
        const withDefaults = {};
        for (const [col, val] of Object.entries(defs)) {
          if (r[col] === undefined) {
            withDefaults[col] = val === '__NOW__' ? new Date().toISOString() : val;
          }
        }
        const row = { id: r.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...withDefaults, ...r };
        const existing = (tables[table] || []).find(
          (x) => row[conflictKey] !== undefined && x[conflictKey] === row[conflictKey],
        );
        if (existing) {
          if (merging) {
            const before = { ...existing };
            Object.assign(existing, row);
            created.push(existing);
            emitChange(table, 'UPDATE', existing, before);
            continue;
          }
          return send(409, {
            code: '23505',
            message: `duplicate key value violates unique constraint "${table}_pkey"`,
          });
        }
        if (tables[table]) tables[table].push(row);
        created.push(row);
        emitChange(table, 'INSERT', row);
      }
      return send(201, single ? created[0] : created);
    }

    if (req.method === 'DELETE') {
      const r = query(table, url.searchParams, noteUnknown);
      if (r.error) return send(400, r.error);
      const ids = new Set(r.rows.map((x) => x.id));
      if (tables[table]) {
        tables[table] = tables[table].filter((x) => !ids.has(x.id));
      }
      writes.push({ table, method: 'DELETE', rows: [...ids], filters: url.search });
      return send(200, []);
    }
  }

  // ---- Storage (media URLs are rendered, not uploaded, in this run) ------
  if (url.pathname.startsWith('/storage/v1/')) return send(200, []);

  send(404, { message: `no route for ${req.method} ${url.pathname}` });
});

// ---- Realtime -------------------------------------------------------------
// Without this the console's three subscriptions sit in CHANNEL_ERROR, and the
// board renders in its "connection lost" state — which would make every
// screenshot a picture of a broken socket rather than of the screen.
let WebSocketServer;
try {
  ({ WebSocketServer } = require(path.join(
    __dirname, '..', '..', 'hq-dashboard-next', 'node_modules', 'ws',
  )));
} catch {
  console.error('[fake] ws not resolvable — realtime will not be served');
}

/**
 * Realtime, actually served.
 *
 * This block used to destructure `{ topic, event, ref, payload }` out of the
 * parsed frame. The Supabase Dart client does not send objects: it uses
 * Phoenix's ARRAY serializer, `[join_ref, ref, topic, event, payload]`. So
 * `event` was `undefined` on every frame, neither branch ever ran, and the fake
 * answered nothing at all — 37 frames received, 0 sent, in a representative
 * run.
 *
 * Nothing failed loudly, which is why it lasted. The client waits for a reply
 * to `phx_join` before reporting SUBSCRIBED, gives up after about ten seconds,
 * and each screen then shows its own degraded state: the dashboard's honest
 * "MISSION FEED NOT LIVE", and the chat screen's "Error loading channel
 * messages". Both look exactly like an app that cannot reach its backend.
 *
 * So every local run so far tested the app's OFFLINE behaviour and none tested
 * its live behaviour, and every "NOT LIVE" banner in the captured screenshots
 * is this fake rather than the app. Worth stating plainly, because a fake that
 * silently degrades the thing under test is the most expensive kind of wrong.
 */
const wsClients = new Set();

/**
 * Broadcast messages pushed over a realtime channel, kept so a run can assert
 * them.
 *
 * The live stream is the reason. `LiveStreamService` negotiates WebRTC over a
 * Supabase broadcast channel — it sends an `offer` with an SDP and waits for an
 * answer — and none of that touches the database, so nothing in a REST write
 * log could ever show whether the camera actually went live. Recording the
 * channel traffic is the only way to tell "the button lit up" from "the offer
 * left the device".
 */
const broadcasts = [];

/** `alert_id=eq.X` → does this row match? Only `eq` is used by this app. */
function filterMatches(filter, row) {
  if (!filter) return true;
  const m = String(filter).match(/^([a-z_][a-z0-9_]*)=eq\.(.*)$/i);
  if (!m) return true;
  const [, col, want] = m;
  const got = row?.[col];
  if (got === undefined || got === null) return false;
  if (want === 'true' || want === 'false') return String(got) === want;
  return String(got) === want;
}

/** Tell every subscriber that a row changed, the way Realtime does. */
function emitChange(table, type, record, oldRecord = {}) {
  if (!wsClients.size) return;
  const commit = new Date().toISOString();
  for (const client of wsClients) {
    for (const sub of client.subs.values()) {
      if (sub.table !== table) continue;
      const row = type === 'DELETE' ? oldRecord : record;
      if (!filterMatches(sub.filter, row)) continue;
      const frame = [
        null, null, sub.topic, 'postgres_changes',
        {
          ids: sub.ids,
          data: {
            schema: 'public',
            table,
            commit_timestamp: commit,
            eventType: type,
            type,
            new: type === 'DELETE' ? {} : record,
            old: type === 'INSERT' ? {} : oldRecord,
            record: type === 'DELETE' ? {} : record,
            old_record: type === 'INSERT' ? {} : oldRecord,
            columns: Object.keys(record || oldRecord || {}).map((name) => ({ name, type: 'text' })),
            errors: null,
          },
        },
      ];
      try { client.ws.send(JSON.stringify(frame)); } catch { /* client gone */ }
    }
  }
}

if (WebSocketServer) {
  const wss = new WebSocketServer({ server, path: '/realtime/v1/websocket' });
  wss.on('connection', (ws) => {
    const client = { ws, subs: new Map() };
    wsClients.add(client);
    ws.on('close', () => wsClients.delete(client));

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (process.env.FAKE_WS_DEBUG) console.log('[ws recv]', JSON.stringify(msg).slice(0, 300));

      // Both serializers, because reading only one is how this was broken.
      let joinRef, ref, topic, event, payload;
      if (Array.isArray(msg)) {
        [joinRef, ref, topic, event, payload] = msg;
      } else {
        ({ topic, event, ref, payload } = msg);
        joinRef = ref;
      }

      const reply = (body) => {
        const frame = Array.isArray(msg)
          ? [joinRef, ref, topic, 'phx_reply', body]
          : { topic, ref, event: 'phx_reply', payload: body };
        if (process.env.FAKE_WS_DEBUG) console.log('[ws send]', JSON.stringify(frame).slice(0, 300));
        ws.send(JSON.stringify(frame));
      };

      if (event === 'phx_join') {
        const requested = payload?.config?.postgres_changes || [];
        const withIds = requested.map((c, i) => ({ ...c, id: i + 1 }));
        // A broadcast-only channel asks for no postgres_changes at all — the
        // live stream's signalling channel is one — so record the topic even
        // when the list is empty, or a relay has nowhere to go.
        if (!withIds.length) {
          client.subs.set(`${topic}:broadcast`, { topic, table: null, filter: null, ids: [] });
        }
        // Remember what this topic wants, so a write can find it again.
        for (const c of withIds) {
          client.subs.set(`${topic}:${c.id}`, {
            topic, table: c.table, filter: c.filter, ids: withIds.map((x) => x.id),
          });
        }
        reply({ status: 'ok', response: { postgres_changes: withIds } });
        return;
      }
      if (event === 'phx_leave') {
        for (const key of [...client.subs.keys()]) {
          if (key.startsWith(`${topic}:`)) client.subs.delete(key);
        }
        reply({ status: 'ok', response: {} });
        return;
      }
      if (event === 'heartbeat') {
        reply({ status: 'ok', response: {} });
        return;
      }
      if (event === 'access_token') {
        reply({ status: 'ok', response: {} });
        return;
      }
      if (event === 'broadcast') {
        // Keep the envelope AND its contents. The first version stored only
        // `payload.payload` and recorded six signalling messages with a null
        // body each, which reads as "the stream sent nothing" when the stream
        // was in fact working — the nesting simply differs from what was
        // assumed.
        broadcasts.push({
          topic,
          event: payload?.event,
          payload: payload?.payload ?? payload,
          raw: payload,
          at: new Date().toISOString(),
        });
        // Relay to the other subscribers of this topic, which is what a real
        // broadcast channel does and what the HQ end would be listening for.
        for (const other of wsClients) {
          if (other.ws === ws) continue;
          const listening = [...other.subs.values()].some((s) => s.topic === topic);
          if (!listening) continue;
          try {
            other.ws.send(JSON.stringify([null, null, topic, 'broadcast', payload]));
          } catch { /* client gone */ }
        }
        reply({ status: 'ok', response: {} });
      }
    });
  });
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[fake] Supabase stand-in on http://127.0.0.1:${PORT}`);
  console.log(`[fake] ${Object.keys(schema).length} tables from migrations, strict column checking ON`);
});

// The capture script asks for these over a control endpoint rather than by
// parsing stdout, so an assertion failure is a value, not a grep.
const control = http.createServer((req, res) => {
  // A run starts from a clean record. Without this, anything a human poked at
  // the fake with beforehand — a curl testing the 400 path, say — is reported
  // as something the application did.
  if (req.url === '/reset' || req.url === '/reset-data') {
    log.length = 0;
    unknownColumns.length = 0;
    unknownTables.length = 0;
    writes.length = 0;
    broadcasts.length = 0;
    rpcCalls.length = 0;
    rpcMisses.length = 0;
    if (req.url === '/reset-data') {
      const fresh = JSON.parse(JSON.stringify(PRISTINE));
      for (const name of Object.keys(tables)) {
        tables[name].length = 0;
        // `?? []` BECAUSE A TABLE CAN APPEAR AFTER PRISTINE WAS TAKEN.
        //
        // PRISTINE is snapshotted at startup. `register_sms_device()` wrote to a
        // table the fixtures had not declared, so the key existed in `tables`
        // and not in the snapshot — and `push(...undefined)` threw INSIDE this
        // request handler, which is an uncaught exception in an http server, so
        // the whole stand-in died. The harness that was mid-run got
        // `UND_ERR_SOCKET: other side closed` from the control plane and the
        // suite aborted after its fifth pass, forty-five minutes in, pointing
        // at a fetch in user_features.js that had nothing to do with it.
        //
        // The fixtures declare that table now, which is the real fix. This is
        // the second one: resetting an unknown table empties it instead of
        // killing the process, because the cost of being wrong here is every
        // result after the mistake.
        tables[name].push(...(fresh[name] ?? []));
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end('{"reset":true}');
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(
    { log, unknownColumns, unknownTables, writes, broadcasts, rpcCalls, rpcMisses },
      null, 1));
});
control.listen(PORT + 1, '127.0.0.1');
