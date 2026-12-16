// agent-worker.js
const Database = require("better-sqlite3");
const db = new Database("mydb.sqlite");

// Keep older databases compatible with task completion updates.
const taskColumns = db.prepare("PRAGMA table_info(tasks)").all();
if (!taskColumns.some((column) => column.name === "completed_at")) {
  db.exec("ALTER TABLE tasks ADD COLUMN completed_at DATETIME");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function processTask(task) {
  try {
    const payload = JSON.parse(task.payload || "{}");

    if (task.type === "send_welcome") {
      console.log("Sending welcome email to " + payload.email + " (userId=" + payload.userId + ")");
      // TODO: connect a real email provider.
    } else if (task.type === "claude_orchestrate") {
      console.log("Running orchestration for userId=" + payload.userId + ", prompt=" + payload.prompt);
      // TODO: connect the intended orchestration service.
    } else {
      throw new Error("Unknown task type: " + task.type);
    }

    db.prepare("UPDATE tasks SET status = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run("completed", task.id);
  } catch (err) {
    console.error("Task failed:", err.message);
    db.prepare("UPDATE tasks SET retries = retries + 1, status = CASE WHEN retries + 1 >= 5 THEN 'failed' ELSE 'queued' END WHERE id = ?")
      .run(task.id);
  }
}

(async function loop() {
  while (true) {
    const task = db.prepare("SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at, id LIMIT 1").get();

    if (!task) {
      await sleep(2000);
      continue;
    }

    db.prepare("UPDATE tasks SET status = ? WHERE id = ?").run("in_progress", task.id);
    await processTask(task);
  }
})();
