require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");
const { randomUUID } = require("crypto");
const { Pool } = require("pg");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { body, validationResult } = require("express-validator");

if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is required. Set it in the environment before starting the server.");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required. Configure a PostgreSQL connection string.");

// Neon URLs commonly include sslmode=require. The pg driver now handles
// TLS explicitly below, so remove sslmode to avoid its legacy-mode warning.
const databaseUrl = new URL(process.env.DATABASE_URL);
databaseUrl.searchParams.delete("sslmode");

const pool = new Pool({
  connectionString: databaseUrl.toString(),
  // Validate the server certificate in production; local CI can opt out with PGSSL=disable.
  ssl: process.env.PGSSL === "disable" ? false : (process.env.NODE_ENV === "production" ? { rejectUnauthorized: true } : undefined),
  max: Number(process.env.PGPOOL_MAX || 10),
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000
});
pool.on("error", (err) => console.error("Unexpected PostgreSQL pool error:", err.message));

const schemaPath = path.join(__dirname, "db", "postgres-schema.sql");
const dbReady = pool.query(fs.readFileSync(schemaPath, "utf8"))
  .then(() => pool.query("DELETE FROM token_blacklist WHERE expires_at < $1", [Date.now()]))
  .then(() => console.log("PostgreSQL schema ready"))
  .catch((err) => { console.error("PostgreSQL initialization failed:", err); throw err; });

const app = express();
app.use(express.json());
app.use(async (req, res, next) => {
  try { await dbReady; next(); } catch (_) { res.status(503).json({ error: "Database is temporarily unavailable" }); }
});
app.use(express.static(path.join(__dirname, "public")));
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "API is running", database: "connected", endpoints: ["POST /auth/register", "POST /auth/login", "GET /auth/profile", "POST /auth/logout"] });
  } catch (_) { res.status(503).json({ status: "API is running", database: "unavailable" }); }
});

const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: process.env.NODE_ENV === "test" ? 100 : 5,
  standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many requests. Please try again later." },
  keyGenerator: (req) => ipKeyGenerator(req.ip)
});
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const validationErrors = (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return true; }
  return false;
};
const refreshCookieOptions = () => ({ httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/auth", maxAge: 30 * 24 * 60 * 60 * 1000 });
const clearRefreshCookie = (res) => res.clearCookie("taskflow_refresh", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/auth" });
const getRefreshCookie = (req) => {
  const part = (req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith("taskflow_refresh="));
  return part ? decodeURIComponent(part.slice("taskflow_refresh=".length)) : null;
};

app.post("/auth/register", authRateLimiter, [
  body("username").trim().notEmpty().withMessage("Username is required").isLength({ min: 3, max: 30 }).withMessage("Username must be between 3 and 30 characters"),
  body("email").isEmail(), body("password").isLength({ min: 6 })
], asyncRoute(async (req, res) => {
  if (validationErrors(req, res)) return;
  const { username, email, password } = req.body;
  const hashed = await bcrypt.hash(password, 12);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query("INSERT INTO users (username,email,password_hash) VALUES ($1,$2,$3) RETURNING id", [username, email, hashed]);
    const newId = Number(inserted.rows[0].id);
    await client.query("INSERT INTO tasks (type,payload) VALUES ($1,$2),($3,$4)", [
      "send_welcome", JSON.stringify({ userId: newId, email }),
      "claude_orchestrate", JSON.stringify({ userId: newId, prompt: "Generate onboarding steps" })
    ]);
    await client.query("COMMIT");
    res.status(200).json({ message: "User registered", userId: newId });
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") return res.status(400).json({ error: "Email/Username already exists" });
    throw err;
  } finally { client.release(); }
}));

app.post("/auth/login", authRateLimiter, asyncRoute(async (req, res) => {
  const { email, password } = req.body || {};
  const result = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
  const row = result.rows[0];
  if (!row || typeof password !== "string" || !(await bcrypt.compare(password, row.password_hash))) return res.status(401).json({ error: "Invalid credentials" });
  const token = jwt.sign({ email: row.email, type: "access" }, process.env.JWT_SECRET, { expiresIn: "15m" });
  const jti = randomUUID();
  const refreshToken = jwt.sign({ email: row.email, type: "refresh" }, process.env.JWT_SECRET, { expiresIn: "30d", jwtid: jti });
  await pool.query("INSERT INTO auth_sessions (jti,user_id,expires_at) VALUES ($1,$2,$3)", [jti, row.id, Date.now() + 30 * 24 * 60 * 60 * 1000]);
  res.cookie("taskflow_refresh", refreshToken, refreshCookieOptions());
  res.json({ token });
}));

app.post("/auth/refresh", asyncRoute(async (req, res) => {
  const refreshToken = getRefreshCookie(req);
  if (!refreshToken) return res.status(401).json({ error: "No refresh session" });
  try {
    const decoded = jwt.verify(refreshToken, process.env.JWT_SECRET);
    if (decoded.type !== "refresh" || !decoded.jti) return res.status(401).json({ error: "Invalid refresh session" });
    const result = await pool.query("SELECT s.jti,s.expires_at,s.revoked_at,u.email FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.jti=$1 AND u.email=$2", [decoded.jti, decoded.email]);
    const session = result.rows[0];
    if (!session || session.revoked_at || Number(session.expires_at) <= Date.now()) return res.status(401).json({ error: "Refresh session revoked or expired" });
    res.json({ token: jwt.sign({ email: session.email, type: "access" }, process.env.JWT_SECRET, { expiresIn: "15m" }) });
  } catch (_) {
    clearRefreshCookie(res);
    return res.status(401).json({ error: "Refresh session expired. Please sign in again." });
  }
}));

async function requireAuth(req, res, next) {
  const [scheme, token] = (req.headers.authorization || "").split(" ");
  if (scheme !== "Bearer" || !token) return res.status(401).json({ error: "No token" });
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.type !== "access") return res.status(401).json({ error: "Invalid token type" });
    const blacklisted = await pool.query("SELECT 1 FROM token_blacklist WHERE token=$1", [token]);
    if (blacklisted.rowCount) return res.status(401).json({ error: "Token expired" });
    const result = await pool.query("SELECT id,username,email FROM users WHERE email=$1", [decoded.email]);
    if (!result.rows[0]) return res.status(401).json({ error: "Invalid token" });
    req.user = { ...result.rows[0], id: Number(result.rows[0].id) };
    next();
  } catch (_) { return res.status(401).json({ error: "Invalid token" }); }
}
app.get("/auth/profile", requireAuth, asyncRoute(async (req, res) => {
  const result = await pool.query('SELECT username,email,created_at AS "createdAt" FROM users WHERE id=$1', [req.user.id]);
  if (!result.rows[0]) return res.status(404).json({ error: "Account not found" });
  res.json(result.rows[0]);
}));
app.post("/auth/logout", asyncRoute(async (req, res) => {
  const refreshToken = getRefreshCookie(req);
  if (refreshToken) {
    try {
      const decoded = jwt.verify(refreshToken, process.env.JWT_SECRET);
      if (decoded.type === "refresh" && decoded.jti) await pool.query("UPDATE auth_sessions SET revoked_at=$1 WHERE jti=$2 AND revoked_at IS NULL", [Date.now(), decoded.jti]);
    } catch (_) { /* Clear invalid cookies too. */ }
  }
  const [scheme, token] = (req.headers.authorization || "").split(" ");
  if (scheme === "Bearer" && token) {
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (decoded.type === "access") await pool.query("INSERT INTO token_blacklist(token,expires_at) VALUES($1,$2) ON CONFLICT(token) DO UPDATE SET expires_at=EXCLUDED.expires_at", [token, Number(decoded.exp) * 1000]);
    } catch (_) { /* Logout remains idempotent. */ }
  }
  clearRefreshCookie(res);
  res.json({ message: "Logged out" });
}));
app.patch("/auth/profile", requireAuth, [
  body("username").trim().notEmpty().isLength({ min: 3, max: 30 }).withMessage("Username must be between 3 and 30 characters")
], asyncRoute(async (req, res) => {
  if (validationErrors(req, res)) return;
  try {
    await pool.query("UPDATE users SET username=$1 WHERE id=$2", [req.body.username.trim(), req.user.id]);
    const result = await pool.query('SELECT username,email,created_at AS "createdAt" FROM users WHERE id=$1', [req.user.id]);
    res.json({ profile: result.rows[0] });
  } catch (err) { if (err.code === "23505") return res.status(409).json({ error: "That username is already taken." }); throw err; }
}));
app.post("/auth/password", requireAuth, [
  body("currentPassword").isLength({ min: 6 }),
  body("newPassword").isLength({ min: 8 }).withMessage("New password must be at least 8 characters")
], asyncRoute(async (req, res) => {
  if (validationErrors(req, res)) return;
  const result = await pool.query("SELECT password_hash FROM users WHERE id=$1", [req.user.id]);
  if (!result.rows[0] || !(await bcrypt.compare(req.body.currentPassword, result.rows[0].password_hash))) return res.status(400).json({ error: "Current password is incorrect." });
  const hash = await bcrypt.hash(req.body.newPassword, 12);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE users SET password_hash=$1 WHERE id=$2", [hash, req.user.id]);
    await client.query("UPDATE auth_sessions SET revoked_at=$1 WHERE user_id=$2 AND revoked_at IS NULL", [Date.now(), req.user.id]);
    await client.query("COMMIT");
  } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
  clearRefreshCookie(res);
  res.json({ message: "Password updated. Please sign in again on this device." });
}));

const taskSelect = 'SELECT id,title,completed,priority,category,due_date AS "dueDate",reminder_at AS "reminderAt",sort_order AS "sortOrder",created_at AS "createdAt",updated_at AS "updatedAt" FROM user_tasks';
const normalizeTask = (row) => row ? { ...row, id: Number(row.id), completed: Number(row.completed), sortOrder: Number(row.sortOrder) } : row;
app.get("/api/tasks", requireAuth, asyncRoute(async (req, res) => {
  const { status = "all", priority = "all", search = "" } = req.query;
  if (!["all", "pending", "completed", "overdue"].includes(status)) return res.status(400).json({ error: "Invalid status filter" });
  if (!["all", "low", "medium", "high"].includes(priority)) return res.status(400).json({ error: "Invalid priority filter" });
  const conditions = ["user_id=$1"], params = [req.user.id];
  if (status === "pending") conditions.push("completed=0");
  if (status === "completed") conditions.push("completed=1");
  if (status === "overdue") conditions.push("completed=0 AND due_date IS NOT NULL AND due_date::date < CURRENT_DATE");
  if (priority !== "all") { params.push(priority); conditions.push("priority=$" + params.length); }
  if (typeof search === "string" && search.trim()) { params.push("%" + search.trim().slice(0,100) + "%"); conditions.push("title ILIKE $" + params.length); }
  const result = await pool.query(taskSelect + " WHERE " + conditions.join(" AND ") + " ORDER BY sort_order ASC,created_at DESC,id DESC", params);
  res.json({ tasks: result.rows.map(normalizeTask) });
}));
app.get("/api/tasks/stats", requireAuth, asyncRoute(async (req, res) => {
  const result = await pool.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE completed=1)::int AS completed,COUNT(*) FILTER (WHERE completed=0)::int AS pending,COUNT(*) FILTER (WHERE completed=0 AND due_date IS NOT NULL AND due_date::date<CURRENT_DATE)::int AS overdue FROM user_tasks WHERE user_id=$1", [req.user.id]);
  const stats = result.rows[0];
  const priorities = await pool.query("SELECT priority,COUNT(*)::int AS count FROM user_tasks WHERE user_id=$1 AND completed=0 GROUP BY priority", [req.user.id]);
  const priorityCounts = { low: 0, medium: 0, high: 0 };
  priorities.rows.forEach(item => { priorityCounts[item.priority] = item.count; });
  res.json({ ...stats, priorityCounts, completionRate: stats.total ? Math.round((stats.completed / stats.total) * 100) : 0 });
}));
app.post("/api/tasks", requireAuth, [
  body("category").optional().trim().isLength({ min: 1, max: 40 }).withMessage("Category must be 1 to 40 characters"),
  body("title").trim().notEmpty().withMessage("Task title is required").isLength({ max: 120 }).withMessage("Task title must be 120 characters or fewer"),
  body("priority").optional().isIn(["low","medium","high"]).withMessage("Priority must be low, medium, or high"),
  body("dueDate").optional({ values: "falsy" }).isISO8601().withMessage("Due date must be a valid date"),
  body("reminderAt").optional({ values: "null" }).isISO8601().withMessage("Reminder must be a valid date and time")
], asyncRoute(async (req, res) => {
  if (validationErrors(req, res)) return;
  const { title, priority = "medium", dueDate = null, category = "General", reminderAt = null } = req.body;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE user_tasks SET sort_order=sort_order+1 WHERE user_id=$1", [req.user.id]);
    const inserted = await client.query("INSERT INTO user_tasks(user_id,title,priority,due_date,category,reminder_at,sort_order) VALUES($1,$2,$3,$4,$5,$6,0) RETURNING id", [req.user.id,title,priority,dueDate,category.trim() || "General",reminderAt]);
    const task = await client.query(taskSelect + " WHERE id=$1 AND user_id=$2", [inserted.rows[0].id,req.user.id]);
    await client.query("COMMIT");
    res.status(201).json({ task: normalizeTask(task.rows[0]) });
  } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
}));
app.patch("/api/tasks/:id", requireAuth, [
  body("title").optional().trim().notEmpty().isLength({ max: 120 }),
  body("category").optional().trim().notEmpty().isLength({ max: 40 }).withMessage("Category must be 1 to 40 characters"),
  body("completed").optional().isBoolean(), body("priority").optional().isIn(["low","medium","high"]),
  body("dueDate").optional({ values: "null" }).isISO8601().withMessage("Due date must be a valid date"),
  body("reminderAt").optional({ values: "null" }).isISO8601().withMessage("Reminder must be a valid date and time"),
  body("sortOrder").optional().isInt({ min: 0 }).withMessage("Sort order must be a non-negative integer")
], asyncRoute(async (req, res) => {
  if (validationErrors(req, res)) return;
  const fields = ["title","category","completed","priority","dueDate","reminderAt","sortOrder"].filter(k => Object.prototype.hasOwnProperty.call(req.body,k));
  if (!fields.length) return res.status(400).json({ error: "Provide at least one task field to update" });
  const columns = { title:"title",category:"category",completed:"completed",priority:"priority",dueDate:"due_date",reminderAt:"reminder_at",sortOrder:"sort_order" };
  const params = fields.map(k => k === "completed" ? (req.body[k] ? 1 : 0) : req.body[k]);
  const assignments = fields.map((k,i) => columns[k] + "=$" + (i+1));
  params.push(Number(req.params.id),req.user.id);
  const updated = await pool.query("UPDATE user_tasks SET " + assignments.join(",") + ",updated_at=CURRENT_TIMESTAMP WHERE id=$" + (params.length-1) + " AND user_id=$" + params.length + " RETURNING id", params);
  if (!updated.rowCount) return res.status(404).json({ error: "Task not found" });
  const task = await pool.query(taskSelect + " WHERE id=$1 AND user_id=$2", [Number(req.params.id),req.user.id]);
  res.json({ task: normalizeTask(task.rows[0]) });
}));
app.get("/api/tasks/export.csv", requireAuth, asyncRoute(async (req, res) => {
  const result = await pool.query("SELECT title,category,priority,CASE WHEN completed=1 THEN 'Completed' ELSE 'Pending' END AS status,due_date AS \"dueDate\",created_at AS \"createdAt\" FROM user_tasks WHERE user_id=$1 ORDER BY created_at DESC,id DESC", [req.user.id]);
  const columns = ["title","category","priority","status","dueDate","createdAt"];
  const csvCell = (value) => { let text = value == null ? "" : String(value); if (/^[=+@\-\t\r]/.test(text)) text = "'" + text; return '"' + text.replace(/"/g,'""') + '"'; };
  const csv = [columns.join(","),...result.rows.map(row => columns.map(key => csvCell(row[key])).join(","))].join("\r\n");
  res.setHeader("Content-Type","text/csv; charset=utf-8");
  res.setHeader("Content-Disposition",'attachment; filename="taskflow-tasks.csv"');
  res.send("\uFEFF" + csv);
}));
app.delete("/api/tasks/:id", requireAuth, asyncRoute(async (req, res) => {
  const result = await pool.query("DELETE FROM user_tasks WHERE id=$1 AND user_id=$2", [Number(req.params.id),req.user.id]);
  if (!result.rowCount) return res.status(404).json({ error: "Task not found" });
  res.json({ message: "Task deleted" });
}));

app.use((err, req, res, next) => {
  console.error("Request failed:", err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Internal server error" });
});
module.exports = app;
module.exports.dbReady = dbReady;
module.exports.pool = pool;
