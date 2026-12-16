require("dotenv").config();
const express = require("express");
const path = require("path");
const { randomUUID } = require("crypto");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { body, validationResult } = require("express-validator");
const Database = require("better-sqlite3");

if (!process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET is required. Set it in a .env file before starting the server.");
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/health", (req, res) => {
  res.json({
    status: "API is running",
    endpoints: [
      "POST /auth/register",
      "POST /auth/login",
      "GET /auth/profile",
      "POST /auth/logout"
    ]
  });
});

const db = new Database(process.env.DATABASE_PATH || path.join(__dirname, "mydb.sqlite"));
db.pragma("foreign_keys = ON");

// Users table
db.prepare(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`).run();

// Tasks table (important!)
db.prepare(`
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT,
    payload TEXT,
    status TEXT DEFAULT 'queued',
    retries INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    completed_at DATETIME
  )
`).run();

// Migrate databases created before completed_at was added.
const taskColumns = db.prepare("PRAGMA table_info(tasks)").all();
if (!taskColumns.some((column) => column.name === "completed_at")) {
  db.exec("ALTER TABLE tasks ADD COLUMN completed_at DATETIME");
}

// Token blacklist is persisted in SQLite so logouts continue to work across server restarts.
db.prepare(`
  CREATE TABLE IF NOT EXISTS token_blacklist (
    token TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  )
`).run();
db.prepare("DELETE FROM token_blacklist WHERE expires_at < ?").run(Date.now());
db.prepare(`CREATE TABLE IF NOT EXISTS auth_sessions (
  jti TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`).run();
db.prepare("CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id ON auth_sessions(user_id)").run();


db.prepare(`CREATE TABLE IF NOT EXISTS user_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0, priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high')), due_date TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`).run();
// Add task categories to existing databases without losing current tasks.
const userTaskColumns = db.prepare("PRAGMA table_info(user_tasks)").all();
if (!userTaskColumns.some((column) => column.name === "category")) {
  db.exec("ALTER TABLE user_tasks ADD COLUMN category TEXT NOT NULL DEFAULT 'General'");
}
if (!userTaskColumns.some((column) => column.name === "sort_order")) {
  db.exec("ALTER TABLE user_tasks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0");
  db.exec("UPDATE user_tasks SET sort_order = (SELECT COUNT(*) FROM user_tasks AS newer WHERE newer.user_id = user_tasks.user_id AND (newer.created_at > user_tasks.created_at OR (newer.created_at = user_tasks.created_at AND newer.id > user_tasks.id)))");
}
if (!userTaskColumns.some((column) => column.name === "reminder_at")) db.exec("ALTER TABLE user_tasks ADD COLUMN reminder_at TEXT");
db.prepare('CREATE INDEX IF NOT EXISTS idx_user_tasks_user_id ON user_tasks(user_id)').run();

const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === "test" ? 100 : 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Please try again later." },
  keyGenerator: (req) => ipKeyGenerator(req.ip),
});

// REGISTER
app.post("/auth/register",
  authRateLimiter,
  [
    body("username").trim().notEmpty().withMessage("Username is required").isLength({ min: 3, max: 30 }).withMessage("Username must be between 3 and 30 characters"),
    body("email").isEmail(),
    body("password").isLength({ min: 6 })
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const { username, email, password } = req.body;
    const hashed = await bcrypt.hash(password, 12);

    try {
      const stmt = db.prepare("INSERT INTO users (username,email,password_hash) VALUES (?,?,?)");
      const info = stmt.run(username, email, hashed);
      const newId = info.lastInsertRowid;

      // ✅ Enqueue tasks right after user creation
      const insertTask = db.prepare("INSERT INTO tasks (type,payload) VALUES (?,?)");
      insertTask.run("send_welcome", JSON.stringify({ userId: newId, email }));
      insertTask.run("claude_orchestrate", JSON.stringify({ userId: newId, prompt: "Generate onboarding steps" }));

      res.status(200).json({ message: "User registered", userId: newId });
    } catch (err) {
      res.status(400).json({ error: "Email/Username already exists" });
    }
  }
);

// LOGIN
app.post("/auth/login", authRateLimiter, async (req, res) => {
  const { email, password } = req.body;
  const row = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!row) return res.status(401).json({ error: "Invalid credentials" });

  const match = await bcrypt.compare(password, row.password_hash);
  if (!match) return res.status(401).json({ error: "Invalid credentials" });

  const token = jwt.sign({ email: row.email, type: "access" }, process.env.JWT_SECRET, { expiresIn: "15m" });
  const jti = randomUUID();
  const refreshToken = jwt.sign({ email: row.email, type: "refresh" }, process.env.JWT_SECRET, { expiresIn: "30d", jwtid: jti });
  db.prepare("INSERT INTO auth_sessions (jti, user_id, expires_at) VALUES (?, ?, ?)").run(jti, row.id, Date.now() + 30 * 24 * 60 * 60 * 1000);
  res.cookie("taskflow_refresh", refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/auth",
    maxAge: 30 * 24 * 60 * 60 * 1000
  });
  res.json({ token });
});

// Restore a session after a page reload or deployment using the HttpOnly refresh cookie.
app.post("/auth/refresh", (req, res) => {
  const cookieHeader = req.headers.cookie || "";
  const refreshCookie = cookieHeader.split(";").map(part => part.trim()).find(part => part.startsWith("taskflow_refresh="));
  if (!refreshCookie) return res.status(401).json({ error: "No refresh session" });
  const refreshToken = decodeURIComponent(refreshCookie.slice("taskflow_refresh=".length));
  try {
    const decoded = jwt.verify(refreshToken, process.env.JWT_SECRET);
    if (decoded.type !== "refresh" || !decoded.jti) return res.status(401).json({ error: "Invalid refresh session" });
    const session = db.prepare("SELECT s.jti, s.expires_at, s.revoked_at, u.email FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.jti = ? AND u.email = ?").get(decoded.jti, decoded.email);
    if (!session || session.revoked_at || session.expires_at <= Date.now()) return res.status(401).json({ error: "Refresh session revoked or expired" });
    const token = jwt.sign({ email: session.email, type: "access" }, process.env.JWT_SECRET, { expiresIn: "15m" });
    res.json({ token });
  } catch (err) {
    res.clearCookie("taskflow_refresh", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/auth" });
    return res.status(401).json({ error: "Refresh session expired. Please sign in again." });
  }
});

// PROFILE
app.get("/auth/profile", requireAuth, (req, res) => {
  try {
    if (decoded.type !== "access") return res.status(401).json({ error: "Invalid token type" });
    const isBlacklisted = db.prepare("SELECT 1 FROM token_blacklist WHERE token = ?").get(token);
    if (isBlacklisted) return res.status(401).json({ error: "Token expired" });

    const row = db.prepare("SELECT username,email,created_at AS createdAt FROM users WHERE id = ?").get(req.user.id);
    res.json(row);
  } catch (err) {
    res.status(401).json({ error: "Invalid token" });
  }
});

// LOGOUT
app.post("/auth/logout", (req, res) => {
  const cookieHeader = req.headers.cookie || "";
  const refreshCookie = cookieHeader.split(";").map(part => part.trim()).find(part => part.startsWith("taskflow_refresh="));
  if (refreshCookie) {
    try {
      const refreshToken = decodeURIComponent(refreshCookie.slice("taskflow_refresh=".length));
      const refresh = jwt.verify(refreshToken, process.env.JWT_SECRET);
      if (refresh.type === "refresh" && refresh.jti) {
        db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL").run(Date.now(), refresh.jti);
      }
    } catch (_) { /* Always clear the browser cookie, even if it is invalid or expired. */ }
  }
  const authHeader = req.headers["authorization"];
  if (authHeader) {
    const [scheme, token] = authHeader.split(" ");
    if (scheme === "Bearer" && token) {
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded.type === "access") {
          db.prepare("INSERT OR REPLACE INTO token_blacklist (token, expires_at) VALUES (?, ?)").run(token, Number(decoded.exp) * 1000);
        }
      } catch (_) { /* Logout remains idempotent for expired access tokens. */ }
    }
  }
  res.clearCookie("taskflow_refresh", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/auth" });
  return res.json({ message: "Logged out" });
});


function requireAuth(req, res, next) {
  const [scheme, token] = (req.headers.authorization || "").split(" ");
  if (scheme !== "Bearer" || !token) return res.status(401).json({ error: "No token" });
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.type !== "access") return res.status(401).json({ error: "Invalid token type" });
    if (db.prepare("SELECT 1 FROM token_blacklist WHERE token = ?").get(token)) return res.status(401).json({ error: "Token expired" });
    const user = db.prepare("SELECT id, username, email FROM users WHERE email = ?").get(decoded.email);
    if (!user) return res.status(401).json({ error: "Invalid token" });
    req.user = user; next();
  } catch (err) { return res.status(401).json({ error: "Invalid token" }); }
}
// Update the signed-in user's display name.
app.patch("/auth/profile", requireAuth, [
  body("username").trim().notEmpty().isLength({ min: 3, max: 30 }).withMessage("Username must be between 3 and 30 characters")
], (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  try {
    db.prepare("UPDATE users SET username = ? WHERE id = ?").run(req.body.username.trim(), req.user.id);
    const profile = db.prepare("SELECT username,email,created_at AS createdAt FROM users WHERE id = ?").get(req.user.id);
    res.json({ profile });
  } catch (err) {
    res.status(409).json({ error: "That username is already taken." });
  }
});

// Change password only after verifying the current password.
app.post("/auth/password", requireAuth, [
  body("currentPassword").isLength({ min: 6 }),
  body("newPassword").isLength({ min: 8 }).withMessage("New password must be at least 8 characters")
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user.id);
  if (!row || !(await bcrypt.compare(req.body.currentPassword, row.password_hash))) {
    return res.status(400).json({ error: "Current password is incorrect." });
  }
  const passwordHash = await bcrypt.hash(req.body.newPassword, 12);
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, req.user.id);
  db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(Date.now(), req.user.id);
  res.clearCookie("taskflow_refresh", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/auth" });
  res.json({ message: "Password updated. Please sign in again on this device." });
});

app.get("/api/tasks", requireAuth, (req, res) => {
  const { status = "all", priority = "all", search = "" } = req.query;
  if (!["all", "pending", "completed", "overdue"].includes(status)) return res.status(400).json({ error: "Invalid status filter" });
  if (!["all", "low", "medium", "high"].includes(priority)) return res.status(400).json({ error: "Invalid priority filter" });
  const conditions = ["user_id = ?"], params = [req.user.id];
  if (status === "pending") conditions.push("completed = 0");
  if (status === "completed") conditions.push("completed = 1");
  if (status === "overdue") conditions.push("completed = 0 AND due_date IS NOT NULL AND date(due_date) < date('now')");
  if (priority !== "all") { conditions.push("priority = ?"); params.push(priority); }
  if (typeof search === "string" && search.trim()) { conditions.push("title LIKE ?"); params.push("%" + search.trim().slice(0, 100) + "%"); }
  const tasks = db.prepare("SELECT id,title,completed,priority,category,due_date AS dueDate,reminder_at AS reminderAt,sort_order AS sortOrder,created_at AS createdAt,updated_at AS updatedAt FROM user_tasks WHERE " + conditions.join(" AND ") + " ORDER BY sort_order ASC,created_at DESC,id DESC").all(...params);
  res.json({ tasks });
});
app.get("/api/tasks/stats", requireAuth, (req, res) => {
  const stats = db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN completed=1 THEN 1 ELSE 0 END) AS completed, SUM(CASE WHEN completed=0 THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN completed=0 AND due_date IS NOT NULL AND date(due_date) < date('now') THEN 1 ELSE 0 END) AS overdue FROM user_tasks WHERE user_id=?").get(req.user.id);
  const total = stats.total || 0;
  const priorities = db.prepare("SELECT priority, COUNT(*) AS count FROM user_tasks WHERE user_id=? AND completed=0 GROUP BY priority").all(req.user.id);
  const priorityCounts = { low: 0, medium: 0, high: 0 };
  priorities.forEach((item) => { priorityCounts[item.priority] = item.count; });
  res.json({ ...stats, completed: stats.completed || 0, pending: stats.pending || 0, overdue: stats.overdue || 0, priorityCounts, completionRate: total ? Math.round((stats.completed / total) * 100) : 0 });
});
app.post("/api/tasks", requireAuth, [
  body("category").optional().trim().isLength({ min: 1, max: 40 }).withMessage("Category must be 1 to 40 characters"),
  body("title").trim().notEmpty().withMessage("Task title is required").isLength({ max: 120 }).withMessage("Task title must be 120 characters or fewer"),
  body("priority").optional().isIn(["low","medium","high"]).withMessage("Priority must be low, medium, or high"),
  body("dueDate").optional({ values: "falsy" }).isISO8601().withMessage("Due date must be a valid date"),
  body("reminderAt").optional({ values: "null" }).isISO8601().withMessage("Reminder must be a valid date and time")
], (req, res) => {
  const errors = validationResult(req); if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const { title, priority = "medium", dueDate = null, category = "General", reminderAt = null } = req.body;
  db.prepare("UPDATE user_tasks SET sort_order = sort_order + 1 WHERE user_id=?").run(req.user.id);
  const result = db.prepare("INSERT INTO user_tasks (user_id,title,priority,due_date,category,reminder_at,sort_order) VALUES (?,?,?,?,?,?,0)").run(req.user.id,title,priority,dueDate,category.trim() || "General",reminderAt);
  const task = db.prepare("SELECT id,title,completed,priority,category,due_date AS dueDate,reminder_at AS reminderAt,sort_order AS sortOrder,created_at AS createdAt,updated_at AS updatedAt FROM user_tasks WHERE id=? AND user_id=?").get(result.lastInsertRowid,req.user.id);
  res.status(201).json({ task });
});
app.patch("/api/tasks/:id", requireAuth, [
  body("title").optional().trim().notEmpty().isLength({ max: 120 }),
  body("category").optional().trim().notEmpty().isLength({ max: 40 }).withMessage("Category must be 1 to 40 characters"),
  body("completed").optional().isBoolean(),
  body("priority").optional().isIn(["low","medium","high"]),
  body("dueDate").optional({ values: "null" }).isISO8601().withMessage("Due date must be a valid date"),
  body("reminderAt").optional({ values: "null" }).isISO8601().withMessage("Reminder must be a valid date and time"),
  body("sortOrder").optional().isInt({ min: 0 }).withMessage("Sort order must be a non-negative integer")
], (req, res) => {
  const errors = validationResult(req); if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const fields = ["title","category","completed","priority","dueDate","reminderAt","sortOrder"].filter(k => Object.prototype.hasOwnProperty.call(req.body,k));
  if (!fields.length) return res.status(400).json({ error: "Provide at least one task field to update" });
  const columns = { title:"title", category:"category", completed:"completed", priority:"priority", dueDate:"due_date", reminderAt:"reminder_at", sortOrder:"sort_order" };
  const values = fields.map(k => k === "completed" ? (req.body[k] ? 1 : 0) : req.body[k]);
  const assignments = fields.map(k => columns[k] + " = ?"); assignments.push("updated_at = CURRENT_TIMESTAMP");
  const result = db.prepare("UPDATE user_tasks SET " + assignments.join(", ") + " WHERE id = ? AND user_id = ?").run(...values,Number(req.params.id),req.user.id);
  if (!result.changes) return res.status(404).json({ error: "Task not found" });
  const task = db.prepare("SELECT id,title,completed,priority,category,due_date AS dueDate,reminder_at AS reminderAt,sort_order AS sortOrder,created_at AS createdAt,updated_at AS updatedAt FROM user_tasks WHERE id=? AND user_id=?").get(Number(req.params.id),req.user.id);
  res.json({ task });
});

app.get("/api/tasks/export.csv", requireAuth, (req, res) => {
  const rows = db.prepare("SELECT title,category,priority,CASE WHEN completed=1 THEN 'Completed' ELSE 'Pending' END AS status,due_date AS dueDate,created_at AS createdAt FROM user_tasks WHERE user_id=? ORDER BY created_at DESC,id DESC").all(req.user.id);
  const columns = ["title","category","priority","status","dueDate","createdAt"];
  const csvCell = (value) => {
    let text = value == null ? "" : String(value);
    if (/^[=+@\-\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  };
  const csv = [columns.join(","), ...rows.map(row => columns.map(key => csvCell(row[key])).join(","))].join("\r\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="taskflow-tasks.csv"');
  res.send("\uFEFF" + csv);
});

app.delete("/api/tasks/:id", requireAuth, (req, res) => {
  const result = db.prepare("DELETE FROM user_tasks WHERE id=? AND user_id=?").run(Number(req.params.id),req.user.id);
  if (!result.changes) return res.status(404).json({ error: "Task not found" });
  res.json({ message: "Task deleted" });
});

module.exports = app;
