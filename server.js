require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const helmet = require("helmet");
const cors = require("cors");
const morgan = require("morgan");
const cookieParser = require("cookie-parser");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");

const app = express();
app.set("trust proxy", true);
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "super_secret_change_me";
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin12345";
const LOGIN_MAX_ATTEMPTS = 3;
const LOGIN_LOCK_MINUTES = 10;

const dataDir = path.join(__dirname, "data");
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new Database(path.join(dataDir, "app.db"));
db.pragma("journal_mode = WAL");

const DEFAULT_RATING_OPTIONS = [
  { value: "excellent", label: "подойдет под игровой (очень хорошо)", sortOrder: 1 },
  { value: "good", label: "нет лагов (хорошо)", sortOrder: 2 },
  { value: "medium", label: "лаги проскакивают (требует вторичной проверки в игре, средне)", sortOrder: 3 },
  { value: "bad", label: "заметные лаги (плохо)", sortOrder: 4 },
  { value: "terrible", label: "пиздец лагает (говнище)", sortOrder: 5 }
];

function getRatingOptions() {
  return db
    .prepare("SELECT value, label, sort_order as sortOrder FROM rating_options ORDER BY sort_order ASC")
    .all();
}

function getAllowedRatingsSet() {
  return new Set(getRatingOptions().map((r) => r.value));
}

function migrateEvaluationSessionsIfNeeded() {
  const table = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'evaluation_sessions'")
    .get();
  if (!table?.sql) return;
  if (!table.sql.includes("cycle_date TEXT NOT NULL UNIQUE")) return;

  db.pragma("foreign_keys = OFF");
  const tx = db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS evaluation_sessions_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cycle_date TEXT NOT NULL,
        created_by INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY(created_by) REFERENCES users(id)
      );
    `);
    db.exec(`
      INSERT INTO evaluation_sessions_new (id, cycle_date, created_by, created_at)
      SELECT id, cycle_date, created_by, created_at
      FROM evaluation_sessions;
    `);
    db.exec(`DROP TABLE evaluation_sessions;`);
    db.exec(`ALTER TABLE evaluation_sessions_new RENAME TO evaluation_sessions;`);
  });
  tx();
  db.pragma("foreign_keys = ON");
}

function migrateEvaluationItemsIfNeeded() {
  const cols = db.prepare("PRAGMA table_info(evaluation_items)").all();
  const names = new Set(cols.map((c) => c.name));
  if (!names.has("download_speed")) {
    db.exec("ALTER TABLE evaluation_items ADD COLUMN download_speed REAL");
  }
  if (!names.has("upload_speed")) {
    db.exec("ALTER TABLE evaluation_items ADD COLUMN upload_speed REAL");
  }
  if (!names.has("ping_ms")) {
    db.exec("ALTER TABLE evaluation_items ADD COLUMN ping_ms REAL");
  }
  if (!names.has("ad_present")) {
    db.exec("ALTER TABLE evaluation_items ADD COLUMN ad_present TEXT");
  }
}

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','user')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS evaluation_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_date TEXT NOT NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(created_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS evaluation_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      server_id INTEGER NOT NULL,
      rating TEXT NOT NULL,
      note TEXT,
      download_speed REAL,
      upload_speed REAL,
      ping_ms REAL,
      ad_present TEXT CHECK (ad_present IN ('yes','no') OR ad_present IS NULL),
      FOREIGN KEY(session_id) REFERENCES evaluation_sessions(id) ON DELETE CASCADE,
      FOREIGN KEY(server_id) REFERENCES servers(id)
    );

    CREATE TABLE IF NOT EXISTS rating_options (
      value TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      sort_order INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_content (
      key TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      updated_by INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(updated_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT NOT NULL,
      details TEXT,
      ip TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS login_security (
      key TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      ip TEXT NOT NULL,
      failed_count INTEGER NOT NULL DEFAULT 0,
      lock_until TEXT,
      last_failed_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  migrateEvaluationSessionsIfNeeded();
  migrateEvaluationItemsIfNeeded();

  const ratingCount = db.prepare("SELECT COUNT(*) as count FROM rating_options").get().count;
  if (ratingCount === 0) {
    const stmt = db.prepare("INSERT INTO rating_options (value, label, sort_order) VALUES (?, ?, ?)");
    const tx = db.transaction(() => {
      for (const r of DEFAULT_RATING_OPTIONS) {
        stmt.run(r.value, r.label, r.sortOrder);
      }
    });
    tx();
  }

  const contentExists = db.prepare("SELECT key FROM app_content WHERE key = 'instruction'").get();
  if (!contentExists) {
    db.prepare("INSERT INTO app_content (key, content) VALUES ('instruction', ?)")
      .run("Инструкция:\n1. Выберите цикл.\n2. Оцените каждый сервер.\n3. Для user обязательны: оценка, входящая, исходящая, пинг и наличие рекламы.");
  }

  const serverCount = db.prepare("SELECT COUNT(*) as count FROM servers").get().count;
  if (serverCount === 0) {
    const initialServers = [
      "Игровой (Германия)",
      "Финляндия 1",
      "Финляндия 2",
      "Нидерланды 1",
      "Нидерланды 2",
      "Нидерланды 3",
      "Польша 1",
      "Польша 2",
      "Германия 1"
    ];
    const insertServer = db.prepare("INSERT INTO servers (name) VALUES (?)");
    const tx = db.transaction(() => {
      for (const server of initialServers) {
        insertServer.run(server);
      }
    });
    tx();
  }
}

function logAction(userId, action, details, ip) {
  db.prepare("INSERT INTO audit_logs (user_id, action, details, ip) VALUES (?, ?, ?, ?)")
    .run(userId || null, action, details || null, ip || null);
}

function getClientIp(req) {
  const fromHeader = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fromHeader || req.ip || req.socket?.remoteAddress || "unknown";
}

function loginSecurityKey(username, ip) {
  return `${String(username || "").trim().toLowerCase()}|${ip}`;
}

function getLoginSecurityState(username, ip) {
  return db.prepare("SELECT key, failed_count as failedCount, lock_until as lockUntil FROM login_security WHERE key = ?")
    .get(loginSecurityKey(username, ip));
}

function clearLoginSecurity(username, ip) {
  db.prepare("DELETE FROM login_security WHERE key = ?").run(loginSecurityKey(username, ip));
}

function registerFailedLogin(username, ip) {
  const key = loginSecurityKey(username, ip);
  const state = db.prepare("SELECT failed_count as failedCount FROM login_security WHERE key = ?").get(key);
  const failed = Number(state?.failedCount || 0) + 1;
  const nowIso = new Date().toISOString();
  let lockUntil = null;
  if (failed >= LOGIN_MAX_ATTEMPTS) {
    lockUntil = new Date(Date.now() + LOGIN_LOCK_MINUTES * 60 * 1000).toISOString();
  }

  db.prepare(`
    INSERT INTO login_security (key, username, ip, failed_count, lock_until, last_failed_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET
      failed_count = excluded.failed_count,
      lock_until = excluded.lock_until,
      last_failed_at = excluded.last_failed_at,
      updated_at = datetime('now')
  `).run(key, String(username || "").trim(), ip, lockUntil ? 0 : failed, lockUntil, nowIso);

  return { failedCount: failed, lockUntil };
}

function lockRemainingMinutes(lockUntil) {
  const ms = new Date(lockUntil).getTime() - Date.now();
  return Math.max(1, Math.ceil(ms / 60000));
}

function ensureAdmin() {
  const existing = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
  if (!existing) {
    const hash = bcrypt.hashSync(ADMIN_PASSWORD, 12);
    db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')")
      .run(ADMIN_USERNAME, hash);
  }
}

function authRequired(req, res, next) {
  const token = req.cookies.token || req.headers.authorization?.replace("Bearer ", "");
  if (!token) return res.status(401).json({ error: "Требуется авторизация" });

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.prepare("SELECT id, username, role, active FROM users WHERE id = ?").get(payload.id);
    if (!user || !user.active) return res.status(401).json({ error: "Пользователь неактивен или не найден" });
    req.user = user;
    next();
  } catch (_e) {
    return res.status(401).json({ error: "Неверный токен" });
  }
}

function adminRequired(req, res, next) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Только для администратора" });
  next();
}

function sanitizeNum(v) {
  if (v === null || typeof v === "undefined" || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function validateRatingsPayload(ratings, role) {
  if (!Array.isArray(ratings) || ratings.length === 0) return "Нужен список оценок";
  const allowed = getAllowedRatingsSet();
  const allowedAd = new Set(["yes", "no", "", null, undefined]);
  for (const row of ratings) {
    if (!row.serverId || !allowed.has(String(row.rating || ""))) {
      return "Некорректная оценка или сервер";
    }
    if (!allowedAd.has(row.adPresent)) {
      return "Некорректное значение поля рекламы";
    }
    if (role !== "admin") {
      const dl = sanitizeNum(row.downloadSpeed);
      const ul = sanitizeNum(row.uploadSpeed);
      const ping = sanitizeNum(row.pingMs);
      if (dl === null || ul === null || ping === null || dl < 0 || ul < 0 || ping < 0 || !["yes", "no"].includes(row.adPresent)) {
        return "Для user обязательны оценка, входящая, исходящая, пинг и наличие рекламы";
      }
    }
  }
  return null;
}

function getSessionWithItems(sessionId) {
  const session = db.prepare(`
    SELECT es.id, es.cycle_date as cycleDate, es.created_at as createdAt, es.created_by as createdBy, u.username as author
    FROM evaluation_sessions es
    JOIN users u ON u.id = es.created_by
    WHERE es.id = ?
  `).get(sessionId);
  if (!session) return null;

  const items = db.prepare(`
    SELECT
      ei.server_id as serverId,
      s.name as serverName,
      ei.rating,
      ei.note,
      ei.download_speed as downloadSpeed,
      ei.upload_speed as uploadSpeed,
      ei.ping_ms as pingMs,
      ei.ad_present as adPresent
    FROM evaluation_items ei
    JOIN servers s ON s.id = ei.server_id
    WHERE ei.session_id = ?
    ORDER BY s.id ASC
  `).all(sessionId);

  return { session, items };
}

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());
app.use(morgan("dev"));
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/config", (_req, res) => {
  res.json({ ratingOptions: getRatingOptions() });
});

app.post("/api/auth/login", (req, res) => {
  const { username, password } = req.body || {};
  const safeUsername = String(username || "").trim();
  const ip = getClientIp(req);
  logAction(null, "LOGIN_ATTEMPT", `username=${safeUsername || "-"}`, ip);

  if (!safeUsername || !password) {
    logAction(null, "LOGIN_FAILED", `username=${safeUsername || "-"},reason=missing_credentials`, ip);
    return res.status(400).json({ error: "Введите логин и пароль" });
  }

  const lockState = getLoginSecurityState(safeUsername, ip);
  if (lockState?.lockUntil && new Date(lockState.lockUntil).getTime() > Date.now()) {
    const minutes = lockRemainingMinutes(lockState.lockUntil);
    logAction(null, "LOGIN_BLOCKED", `username=${safeUsername},remaining=${minutes}m`, ip);
    return res.status(429).json({ error: `Слишком много попыток входа. Повторите через ${minutes} мин.` });
  }

  const user = db
    .prepare("SELECT id, username, password_hash, role, active FROM users WHERE username = ?")
    .get(safeUsername);
  if (!user || !user.active || !bcrypt.compareSync(password, user.password_hash)) {
    const failed = registerFailedLogin(safeUsername, ip);
    const lockMsg = failed.lockUntil ? `,lock_until=${failed.lockUntil}` : "";
    logAction(null, "LOGIN_FAILED", `username=${safeUsername},failed_count=${failed.failedCount}${lockMsg}`, ip);
    if (failed.lockUntil) {
      return res.status(429).json({ error: `Слишком много попыток входа. Блокировка на ${LOGIN_LOCK_MINUTES} минут.` });
    }
    return res.status(401).json({ error: "Неверные учетные данные" });
  }

  clearLoginSecurity(safeUsername, ip);
  const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: "30d" });
  res.cookie("token", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: false,
    maxAge: 30 * 24 * 60 * 60 * 1000
  });
  logAction(user.id, "LOGIN_SUCCESS", `role=${user.role}`, ip);
  res.json({ id: user.id, username: user.username, role: user.role });
});

app.post("/api/auth/logout", authRequired, (req, res) => {
  res.clearCookie("token");
  logAction(req.user.id, "LOGOUT", "", getClientIp(req));
  res.json({ ok: true });
});

app.get("/api/me", authRequired, (req, res) => {
  res.json({ id: req.user.id, username: req.user.username, role: req.user.role });
});

app.get("/api/servers", authRequired, (_req, res) => {
  const rows = db.prepare("SELECT id, name, active, created_at FROM servers ORDER BY id ASC").all();
  res.json(rows);
});

app.post("/api/servers", authRequired, adminRequired, (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "Введите название сервера" });
  try {
    const result = db.prepare("INSERT INTO servers (name) VALUES (?)").run(name);
    logAction(req.user.id, "SERVER_CREATED", `server_id=${result.lastInsertRowid}`, req.ip);
    res.json({ id: result.lastInsertRowid });
  } catch (_e) {
    res.status(400).json({ error: "Сервер с таким именем уже существует" });
  }
});

app.patch("/api/servers/:id", authRequired, adminRequired, (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Неверный id" });
  const existing = db.prepare("SELECT id FROM servers WHERE id = ?").get(id);
  if (!existing) return res.status(404).json({ error: "Сервер не найден" });

  const name = typeof req.body?.name === "string" ? req.body.name.trim() : null;
  const active = typeof req.body?.active === "boolean" ? req.body.active : null;

  if (name !== null && !name) return res.status(400).json({ error: "Название не может быть пустым" });
  try {
    if (name !== null) db.prepare("UPDATE servers SET name = ? WHERE id = ?").run(name, id);
    if (active !== null) db.prepare("UPDATE servers SET active = ? WHERE id = ?").run(active ? 1 : 0, id);
    logAction(req.user.id, "SERVER_UPDATED", `server_id=${id}`, req.ip);
    res.json({ ok: true });
  } catch (_e) {
    res.status(400).json({ error: "Сервер с таким именем уже существует" });
  }
});

app.get("/api/rating-options", authRequired, adminRequired, (_req, res) => {
  res.json(getRatingOptions());
});

app.patch("/api/rating-options/:value", authRequired, adminRequired, (req, res) => {
  const value = String(req.params.value || "");
  const label = String(req.body?.label || "").trim();
  if (!label) return res.status(400).json({ error: "Нужен новый текст оценки" });

  const existing = db.prepare("SELECT value FROM rating_options WHERE value = ?").get(value);
  if (!existing) return res.status(404).json({ error: "Оценка не найдена" });

  db.prepare("UPDATE rating_options SET label = ? WHERE value = ?").run(label, value);
  logAction(req.user.id, "RATING_LABEL_UPDATED", `rating=${value}`, req.ip);
  res.json({ ok: true });
});

app.get("/api/users", authRequired, adminRequired, (_req, res) => {
  const users = db.prepare("SELECT id, username, role, active, created_at FROM users ORDER BY id ASC").all();
  res.json(users);
});

app.post("/api/users", authRequired, adminRequired, (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const role = req.body?.role === "admin" ? "admin" : "user";
  if (!username || !password) return res.status(400).json({ error: "Нужны username и password" });

  const hash = bcrypt.hashSync(password, 12);
  try {
    const result = db
      .prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)")
      .run(username, hash, role);
    logAction(req.user.id, "USER_CREATED", `user_id=${result.lastInsertRowid},role=${role}`, req.ip);
    res.json({ id: result.lastInsertRowid });
  } catch (_e) {
    res.status(400).json({ error: "Пользователь с таким логином уже существует" });
  }
});

app.patch("/api/users/:id", authRequired, adminRequired, (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Неверный id" });
  const target = db.prepare("SELECT id FROM users WHERE id = ?").get(id);
  if (!target) return res.status(404).json({ error: "Пользователь не найден" });

  const active = typeof req.body?.active === "boolean" ? req.body.active : null;
  const role = req.body?.role === "admin" || req.body?.role === "user" ? req.body.role : null;
  const password = String(req.body?.password || "").trim();

  if (active !== null) db.prepare("UPDATE users SET active = ? WHERE id = ?").run(active ? 1 : 0, id);
  if (role !== null) db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, id);
  if (password) {
    const hash = bcrypt.hashSync(password, 12);
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hash, id);
  }

  logAction(req.user.id, "USER_UPDATED", `user_id=${id}`, req.ip);
  res.json({ ok: true });
});

app.post("/api/evaluations/save", authRequired, (req, res) => {
  const cycleDate = String(req.body?.cycleDate || "");
  const ratings = req.body?.ratings;
  if (!cycleDate) return res.status(400).json({ error: "Нужна дата цикла" });

  const validationError = validateRatingsPayload(ratings, req.user.role);
  if (validationError) return res.status(400).json({ error: validationError });

  const tx = db.transaction(() => {
    const sessionId = db
      .prepare("INSERT INTO evaluation_sessions (cycle_date, created_by) VALUES (?, ?)")
      .run(cycleDate, req.user.id).lastInsertRowid;
    const stmt = db.prepare(`
      INSERT INTO evaluation_items
      (session_id, server_id, rating, note, download_speed, upload_speed, ping_ms, ad_present)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of ratings) {
      stmt.run(
        sessionId,
        row.serverId,
        row.rating,
        row.note || null,
        sanitizeNum(row.downloadSpeed),
        sanitizeNum(row.uploadSpeed),
        sanitizeNum(row.pingMs),
        row.adPresent === "yes" || row.adPresent === "no" ? row.adPresent : null
      );
    }
    return sessionId;
  });

  const sessionId = tx();
  logAction(req.user.id, "EVALUATION_SAVED", `cycle_date=${cycleDate},session_id=${sessionId},rows=${ratings.length}`, getClientIp(req));
  res.json({ ok: true, sessionId });
});

app.put("/api/evaluations/session/:id", authRequired, (req, res) => {
  const sessionId = Number(req.params.id);
  if (Number.isNaN(sessionId)) return res.status(400).json({ error: "Неверный id сессии" });

  const target = db
    .prepare("SELECT id, created_by as createdBy FROM evaluation_sessions WHERE id = ?")
    .get(sessionId);
  if (!target) return res.status(404).json({ error: "Сессия не найдена" });
  if (req.user.role !== "admin" && target.createdBy !== req.user.id) {
    return res.status(403).json({ error: "Можно редактировать только свои циклы" });
  }

  const ratings = req.body?.ratings;
  const validationError = validateRatingsPayload(ratings, req.user.role);
  if (validationError) return res.status(400).json({ error: validationError });

  const tx = db.transaction(() => {
    db.prepare("DELETE FROM evaluation_items WHERE session_id = ?").run(sessionId);
    const stmt = db.prepare(`
      INSERT INTO evaluation_items
      (session_id, server_id, rating, note, download_speed, upload_speed, ping_ms, ad_present)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of ratings) {
      stmt.run(
        sessionId,
        row.serverId,
        row.rating,
        row.note || null,
        sanitizeNum(row.downloadSpeed),
        sanitizeNum(row.uploadSpeed),
        sanitizeNum(row.pingMs),
        row.adPresent === "yes" || row.adPresent === "no" ? row.adPresent : null
      );
    }
  });
  tx();

  logAction(req.user.id, "EVALUATION_EDITED", `session_id=${sessionId},rows=${ratings.length}`, getClientIp(req));
  res.json({ ok: true });
});

app.delete("/api/evaluations/session/:id", authRequired, (req, res) => {
  const sessionId = Number(req.params.id);
  if (Number.isNaN(sessionId)) return res.status(400).json({ error: "Неверный id сессии" });

  const target = db
    .prepare("SELECT id, created_by as createdBy FROM evaluation_sessions WHERE id = ?")
    .get(sessionId);
  if (!target) return res.status(404).json({ error: "Сессия не найдена" });
  if (req.user.role !== "admin" && target.createdBy !== req.user.id) {
    return res.status(403).json({ error: "Можно удалять только свои циклы" });
  }

  const rowsCount = db
    .prepare("SELECT COUNT(*) as count FROM evaluation_items WHERE session_id = ?")
    .get(sessionId).count;

  db.prepare("DELETE FROM evaluation_sessions WHERE id = ?").run(sessionId);
  logAction(req.user.id, "EVALUATION_DELETED", `session_id=${sessionId},rows=${rowsCount}`, getClientIp(req));
  res.json({ ok: true });
});

app.get("/api/evaluations/history", authRequired, (_req, res) => {
  const rows = db.prepare(`
    SELECT es.id, es.cycle_date, es.created_at, es.created_by as createdBy, u.username as author, COUNT(ei.id) as rowsCount
    FROM evaluation_sessions es
    JOIN users u ON u.id = es.created_by
    LEFT JOIN evaluation_items ei ON ei.session_id = es.id
    GROUP BY es.id, es.cycle_date, es.created_at, es.created_by, u.username
    ORDER BY es.created_at DESC, es.id DESC
    LIMIT 300
  `).all();
  res.json(rows);
});

app.get("/api/evaluations/session/:id", authRequired, (req, res) => {
  const id = Number(req.params.id);
  if (Number.isNaN(id)) return res.status(400).json({ error: "Неверный id сессии" });
  const data = getSessionWithItems(id);
  if (!data) return res.status(404).json({ error: "Сессия не найдена" });
  if (req.user.role !== "admin" && data.session.createdBy !== req.user.id) {
    return res.status(403).json({ error: "Доступ только к своим циклам" });
  }
  res.json(data);
});

app.get("/api/evaluations/:cycleDate", authRequired, (req, res) => {
  const cycleDate = req.params.cycleDate;
  const session = db.prepare(`
    SELECT id, cycle_date as cycleDate, created_at as createdAt, created_by as createdBy
    FROM evaluation_sessions
    WHERE cycle_date = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `).get(cycleDate);
  if (!session) return res.json({ cycleDate, session: null, items: [] });

  const items = db.prepare(`
    SELECT
      ei.server_id as serverId,
      ei.rating,
      ei.note,
      ei.download_speed as downloadSpeed,
      ei.upload_speed as uploadSpeed,
      ei.ping_ms as pingMs,
      ei.ad_present as adPresent,
      s.name as serverName
    FROM evaluation_items ei
    JOIN servers s ON s.id = ei.server_id
    WHERE ei.session_id = ?
    ORDER BY s.id ASC
  `).all(session.id);

  res.json({ cycleDate, session, items });
});

app.get("/api/analytics/summary", authRequired, adminRequired, (_req, res) => {
  const totalUsers = db.prepare("SELECT COUNT(*) as count FROM users").get().count;
  const totalServers = db.prepare("SELECT COUNT(*) as count FROM servers WHERE active = 1").get().count;
  const totalCycles = db.prepare("SELECT COUNT(*) as count FROM evaluation_sessions").get().count;
  const latestSession = db.prepare(`
    SELECT id, cycle_date as cycleDate, created_at as createdAt
    FROM evaluation_sessions
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `).get();

  const distribution = latestSession
    ? db.prepare(`
        SELECT rating, COUNT(*) as count
        FROM evaluation_items
        WHERE session_id = ?
        GROUP BY rating
        ORDER BY count DESC
      `).all(latestSession.id)
    : [];

  const trends = db.prepare(`
    SELECT
      es.id,
      es.cycle_date,
      es.created_at,
      SUM(CASE WHEN ei.rating = 'excellent' THEN 1 ELSE 0 END) as excellent,
      SUM(CASE WHEN ei.rating = 'good' THEN 1 ELSE 0 END) as good,
      SUM(CASE WHEN ei.rating = 'medium' THEN 1 ELSE 0 END) as medium,
      SUM(CASE WHEN ei.rating = 'bad' THEN 1 ELSE 0 END) as bad,
      SUM(CASE WHEN ei.rating = 'terrible' THEN 1 ELSE 0 END) as terrible
    FROM evaluation_sessions es
    LEFT JOIN evaluation_items ei ON ei.session_id = es.id
    GROUP BY es.id, es.cycle_date, es.created_at
    ORDER BY es.created_at DESC, es.id DESC
    LIMIT 14
  `).all().reverse();

  res.json({
    totalUsers,
    totalServers,
    totalCycles,
    latestCycle: latestSession ? latestSession.cycleDate : null,
    latestSessionId: latestSession ? latestSession.id : null,
    latestSessionCreatedAt: latestSession ? latestSession.createdAt : null,
    distribution,
    trends
  });
});

app.get("/api/analytics/rating-details", authRequired, adminRequired, (req, res) => {
  const rating = String(req.query.rating || "");
  const allowed = getAllowedRatingsSet();
  if (!allowed.has(rating)) return res.status(400).json({ error: "Неизвестная оценка" });

  const requestedSessionId = Number(req.query.sessionId || 0);
  const session = requestedSessionId
    ? db.prepare("SELECT id, cycle_date as cycleDate, created_at as createdAt FROM evaluation_sessions WHERE id = ?").get(requestedSessionId)
    : db.prepare("SELECT id, cycle_date as cycleDate, created_at as createdAt FROM evaluation_sessions ORDER BY created_at DESC, id DESC LIMIT 1").get();
  if (!session) return res.json({ session: null, rating, servers: [] });

  const servers = db.prepare(`
    SELECT s.id, s.name, ei.note
    FROM evaluation_items ei
    JOIN servers s ON s.id = ei.server_id
    WHERE ei.session_id = ? AND ei.rating = ?
    ORDER BY s.name ASC
  `).all(session.id, rating);

  res.json({ session, rating, servers });
});

app.get("/api/instruction", authRequired, (_req, res) => {
  const row = db.prepare(`
    SELECT a.content, a.updated_at as updatedAt, u.username as updatedBy
    FROM app_content a
    LEFT JOIN users u ON u.id = a.updated_by
    WHERE a.key = 'instruction'
  `).get();
  res.json(row || { content: "", updatedAt: null, updatedBy: null });
});

app.put("/api/instruction", authRequired, adminRequired, (req, res) => {
  const content = String(req.body?.content || "").trim();
  if (!content) return res.status(400).json({ error: "Текст инструкции не может быть пустым" });
  db.prepare(`
    UPDATE app_content
    SET content = ?, updated_by = ?, updated_at = datetime('now')
    WHERE key = 'instruction'
  `).run(content, req.user.id);
  logAction(req.user.id, "INSTRUCTION_UPDATED", "", req.ip);
  res.json({ ok: true });
});

app.get("/api/audit", authRequired, adminRequired, (_req, res) => {
  const logs = db.prepare(`
    SELECT a.id, a.action, a.details, a.ip, a.created_at, u.username
    FROM audit_logs a
    LEFT JOIN users u ON u.id = a.user_id
    ORDER BY a.id DESC
    LIMIT 400
  `).all();
  res.json(logs);
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

initDb();
ensureAdmin();

app.listen(PORT, () => {
  console.log(`Server started on http://localhost:${PORT}`);
});
