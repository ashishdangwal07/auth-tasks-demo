const request = require("supertest");
const { expect } = require("chai");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test_secret";
const app = require("../app");

const unique = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

describe("Taskflow web app", function () {
  this.timeout(15000);
  it("serves the frontend at the root route", async () => {
    const res = await request(app).get("/");
    expect(res.status).to.equal(200);
    expect(res.text).to.include("Taskflow");
  });

  it("exposes the API health endpoint", async () => {
    const res = await request(app).get("/health");
    expect(res.status).to.equal(200);
    expect(res.body.status).to.equal("API is running");
    expect(res.body.endpoints).to.include("POST /auth/login");
  });
});

describe("JWT Auth API", function () {
  this.timeout(15000);
  it("registers a new user successfully", async () => {
    const username = unique("alice");
    const email = `${username}@example.com`;

    const res = await request(app)
      .post("/auth/register")
      .send({ username, email, password: "123456" });

    expect(res.status).to.equal(200);
    expect(res.body).to.have.property("userId");
  });

  it("rejects registration without a username", async () => {
    const res = await request(app)
      .post("/auth/register")
      .send({ email: `${unique("no-username")}@example.com`, password: "123456" });

    expect(res.status).to.equal(400);
    expect(res.body.errors.some((err) => err.msg === "Username is required" && err.path === "username")).to.equal(true);
  });

  it("logs in and returns a JWT", async () => {
    const username = unique("bob");
    const email = `${username}@example.com`;

    await request(app)
      .post("/auth/register")
      .send({ username, email, password: "123456" });

    const res = await request(app)
      .post("/auth/login")
      .send({ email, password: "123456" });

    expect(res.status).to.equal(200);
    expect(res.body).to.have.property("token");
  });

  it("restores a signed-in session from the HttpOnly refresh cookie", async () => {
    const agent = request.agent(app);
    const username = unique("p");
    const email = `${username}@example.com`;
    const registration = await request(app).post("/auth/register").send({ username, email, password: "123456" });
    expect(registration.status, JSON.stringify(registration.body)).to.equal(200);
    const login = await agent.post("/auth/login").send({ email, password: "123456" });
    expect(login.status).to.equal(200);
    expect(login.headers["set-cookie"].some(cookie => cookie.includes("taskflow_refresh=") && cookie.includes("HttpOnly"))).to.equal(true);
    const refreshCookie = login.headers["set-cookie"].find(cookie => cookie.startsWith("taskflow_refresh=")).split(";")[0];
    const restored = await agent.post("/auth/refresh").set("Cookie", refreshCookie);
    expect(restored.status).to.equal(200);
    expect(restored.body).to.have.property("token");
    const profile = await agent.get("/auth/profile").set("Authorization", "Bearer " + restored.body.token);
    expect(profile.status).to.equal(200);
    expect(profile.body.email).to.equal(email);
  });

  it("revokes the refresh session on logout", async () => {
    const agent = request.agent(app);
    const username = unique("revoke");
    const email = `${username}@example.com`;
    await request(app).post("/auth/register").send({ username, email, password: "123456" });
    const login = await agent.post("/auth/login").send({ email, password: "123456" });
    expect(login.status).to.equal(200);
    const logout = await agent.post("/auth/logout").set("Authorization", "Bearer " + login.body.token);
    expect(logout.status).to.equal(200);
    const refresh = await agent.post("/auth/refresh");
    expect(refresh.status).to.equal(401);
  });

  it("rejects a refresh token when used as an access token", async () => {
    const agent = request.agent(app);
    const username = unique("wrong-type");
    const email = `${username}@example.com`;
    await request(app).post("/auth/register").send({ username, email, password: "123456" });
    const login = await agent.post("/auth/login").send({ email, password: "123456" });
    const cookie = login.headers["set-cookie"].find(value => value.startsWith("taskflow_refresh=")).split(";")[0];
    const refreshToken = decodeURIComponent(cookie.slice("taskflow_refresh=".length));
    const response = await request(app).get("/auth/profile").set("Authorization", "Bearer " + refreshToken);
    expect(response.status).to.equal(401);
  });

  it("rejects login with a wrong password", async () => {
    const username = unique("wrong-password");
    const email = `${username}@example.com`;

    await request(app)
      .post("/auth/register")
      .send({ username, email, password: "123456" });

    const res = await request(app)
      .post("/auth/login")
      .send({ email, password: "654321" });

    expect(res.status).to.equal(401);
    expect(res.body.error).to.equal("Invalid credentials");
  });

  it("rejects registration with a duplicate email", async () => {
    const username = unique("dup");
    const email = `${username}@example.com`;

    await request(app)
      .post("/auth/register")
      .send({ username, email, password: "123456" });

    const res = await request(app)
      .post("/auth/register")
      .send({ username: unique("dup2"), email, password: "123456" });

    expect(res.status).to.equal(400);
    expect(res.body.error).to.equal("Email/Username already exists");
  });

  it("rejects an expired JWT on the profile route", async () => {
    const token = jwt.sign({ email: "expired@example.com" }, process.env.JWT_SECRET, { expiresIn: -1 });

    const res = await request(app)
      .get("/auth/profile")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).to.equal(401);
    expect(res.body.error).to.equal("Invalid token");
  });

  it("rejects a blacklisted JWT on the profile route", async () => {
    const username = unique("logout");
    const email = `${username}@example.com`;

    await request(app)
      .post("/auth/register")
      .send({ username, email, password: "123456" });

    const loginRes = await request(app)
      .post("/auth/login")
      .send({ email, password: "123456" });

    const token = loginRes.body.token;
    const logoutRes = await request(app)
      .post("/auth/logout")
      .set("Authorization", `Bearer ${token}`);

    expect(logoutRes.status).to.equal(200);

    const profileRes = await request(app)
      .get("/auth/profile")
      .set("Authorization", `Bearer ${token}`);

    expect(profileRes.status).to.equal(401);
    expect(profileRes.body.error).to.equal("Token expired");
  });

  it("returns the profile for a valid JWT", async () => {
    const username = unique("charlie");
    const email = `${username}@example.com`;

    await request(app)
      .post("/auth/register")
      .send({ username, email, password: "123456" });

    const loginRes = await request(app)
      .post("/auth/login")
      .send({ email, password: "123456" });

    const profileRes = await request(app)
      .get("/auth/profile")
      .set("Authorization", `Bearer ${loginRes.body.token}`);

    expect(profileRes.status).to.equal(200);
    expect(profileRes.body.email).to.equal(email);
    expect(profileRes.body.username).to.equal(username);
  });
});

describe("Profile and password settings", function () {
  this.timeout(15000);
  async function signedIn() {
    const username = unique("profile"), email = username + "@example.com";
    await request(app).post("/auth/register").send({ username, email, password: "123456" });
    const login = await request(app).post("/auth/login").send({ email, password: "123456" });
    return { token: login.body.token, username, email };
  }
  it("updates only the authenticated user's username", async () => {
    const user = await signedIn();
    const response = await request(app).patch("/auth/profile").set({ Authorization: "Bearer " + user.token }).send({ username: "updated-name" });
    expect(response.status).to.equal(200);
    expect(response.body.profile.username).to.equal("updated-name");
    expect(response.body.profile.email).to.equal(user.email);
  });
  it("requires the current password before changing password", async () => {
    const user = await signedIn(), auth = { Authorization: "Bearer " + user.token };
    const rejected = await request(app).post("/auth/password").set(auth).send({ currentPassword: "wrongpass", newPassword: "newpassword123" });
    expect(rejected.status).to.equal(400);
    const changed = await request(app).post("/auth/password").set(auth).send({ currentPassword: "123456", newPassword: "newpassword123" });
    expect(changed.status).to.equal(200);
    const oldLogin = await request(app).post("/auth/login").send({ email: user.email, password: "123456" });
    const newLogin = await request(app).post("/auth/login").send({ email: user.email, password: "newpassword123" });
    expect(oldLogin.status).to.equal(401);
    expect(newLogin.status).to.equal(200);
  });
});

describe("User task API", function () {
  this.timeout(15000);
  async function createLoggedInUser() {
    const username = unique("task-user"), email = username + "@example.com";
    await request(app).post("/auth/register").send({ username, email, password: "123456" });
    const login = await request(app).post("/auth/login").send({ email, password: "123456" });
    return login.body.token;
  }
  it("creates, lists, updates, and deletes a task", async () => {
    const token = await createLoggedInUser(), auth = { Authorization: "Bearer " + token };
    const created = await request(app).post("/api/tasks").set(auth).send({ title:"Finish project",priority:"high",dueDate:"2026-12-20" });
    expect(created.status).to.equal(201); expect(created.body.task.title).to.equal("Finish project");
    const listed = await request(app).get("/api/tasks").set(auth); expect(listed.body.tasks).to.have.length(1);
    const updated = await request(app).patch("/api/tasks/" + created.body.task.id).set(auth).send({ completed:true });
    expect(updated.status).to.equal(200); expect(updated.body.task.completed).to.equal(1);
    const deleted = await request(app).delete("/api/tasks/" + created.body.task.id).set(auth); expect(deleted.status).to.equal(200);
    const after = await request(app).get("/api/tasks").set(auth); expect(after.body.tasks).to.have.length(0);
  });
  it("keeps tasks private between users", async () => {
    const first = await createLoggedInUser(), second = await createLoggedInUser();
    const created = await request(app).post("/api/tasks").set({Authorization:"Bearer "+first}).send({title:"Private task"});
    const list = await request(app).get("/api/tasks").set({Authorization:"Bearer "+second});
    expect(list.body.tasks).to.have.length(0);
    const update = await request(app).patch("/api/tasks/" + created.body.task.id).set({Authorization:"Bearer "+second}).send({title:"Changed"});
    expect(update.status).to.equal(404);
  });
  it("requires authentication", async () => {
    const res = await request(app).get("/api/tasks"); expect(res.status).to.equal(401);
  });
});

describe("Task editing and deadlines", function () {
  this.timeout(15000);
  async function authToken() {
    const username = unique("due"), email = username + "@example.com";
    await request(app).post("/auth/register").send({ username, email, password: "123456" });
    const login = await request(app).post("/auth/login").send({ email, password: "123456" });
    return login.body.token;
  }
  it("updates a task title and due date, and can clear the due date", async () => {
    const token = await authToken(), auth = { Authorization: "Bearer " + token };
    const created = await request(app).post("/api/tasks").set(auth).send({ title: "Draft report", dueDate: "2026-12-20" });
    expect(created.status).to.equal(201); expect(created.body.task.dueDate).to.equal("2026-12-20");
    const edited = await request(app).patch("/api/tasks/" + created.body.task.id).set(auth).send({ title: "Submit report", dueDate: "2026-12-22" });
    expect(edited.status).to.equal(200); expect(edited.body.task.title).to.equal("Submit report"); expect(edited.body.task.dueDate).to.equal("2026-12-22");
    const cleared = await request(app).patch("/api/tasks/" + created.body.task.id).set(auth).send({ dueDate: null });
    expect(cleared.status).to.equal(200); expect(cleared.body.task.dueDate).to.equal(null);
  });
  it("rejects an invalid due date", async () => {
    const token = await authToken(), auth = { Authorization: "Bearer " + token };
    const created = await request(app).post("/api/tasks").set(auth).send({ title: "Check date" });
    const edited = await request(app).patch("/api/tasks/" + created.body.task.id).set(auth).send({ dueDate: "not-a-date" });
    expect(edited.status).to.equal(400);
  });
});

describe("Task filters and analytics", function () {
  this.timeout(15000);
  async function tokenForTasks() {
    const username = unique("filter"), email = username + "@example.com";
    await request(app).post("/auth/register").send({ username, email, password: "123456" });
    return (await request(app).post("/auth/login").send({ email, password: "123456" })).body.token;
  }
  it("filters tasks and returns account-scoped analytics", async () => {
    const token = await tokenForTasks(), auth = { Authorization: "Bearer " + token };
    const first = await request(app).post("/api/tasks").set(auth).send({ title: "Buy groceries", priority: "high" });
    await request(app).post("/api/tasks").set(auth).send({ title: "Read a book", priority: "low" });
    await request(app).patch("/api/tasks/" + first.body.task.id).set(auth).send({ completed: true });
    const completed = await request(app).get("/api/tasks?status=completed").set(auth);
    expect(completed.body.tasks).to.have.length(1);
    const high = await request(app).get("/api/tasks?priority=high").set(auth);
    expect(high.body.tasks).to.have.length(1);
    const search = await request(app).get("/api/tasks?search=book").set(auth);
    expect(search.body.tasks).to.have.length(1);
    const stats = await request(app).get("/api/tasks/stats").set(auth);
    expect(stats.body.total).to.equal(2);
    expect(stats.body.completed).to.equal(1);
    expect(stats.body.pending).to.equal(1);
    expect(stats.body.completionRate).to.equal(50);
  });
  it("rejects invalid task filters", async () => {
    const token = await tokenForTasks();
    const res = await request(app).get("/api/tasks?status=unknown").set({ Authorization: "Bearer " + token });
    expect(res.status).to.equal(400);
  });
});


describe("Overdue tasks and dashboard metrics", function () {
  this.timeout(15000);
  async function signedIn() {
    const username = unique("late"), email = username + "@example.com";
    await request(app).post("/auth/register").send({ username, email, password: "123456" });
    return (await request(app).post("/auth/login").send({ email, password: "123456" })).body.token;
  }
  it("identifies overdue pending tasks but excludes completed tasks", async () => {
    const token = await signedIn(), auth = { Authorization: "Bearer " + token };
    const late = await request(app).post("/api/tasks").set(auth).send({ title: "Past deadline", dueDate: "2020-01-01", priority: "high" });
    const done = await request(app).post("/api/tasks").set(auth).send({ title: "Completed old task", dueDate: "2020-01-01" });
    await request(app).patch("/api/tasks/" + done.body.task.id).set(auth).send({ completed: true });
    const overdue = await request(app).get("/api/tasks?status=overdue").set(auth);
    expect(overdue.status).to.equal(200);
    expect(overdue.body.tasks.map(task => task.id)).to.deep.equal([late.body.task.id]);
    const stats = await request(app).get("/api/tasks/stats").set(auth);
    expect(stats.body.overdue).to.equal(1);
    expect(stats.body.priorityCounts.high).to.equal(1);
  });
});

 
describe("Task categories and CSV export", function () {
  this.timeout(15000);
  async function userToken() {
    const username = unique("category"), email = username + "@example.com";
    await request(app).post("/auth/register").send({ username, email, password: "123456" });
    return (await request(app).post("/auth/login").send({ email, password: "123456" })).body.token;
  }
  it("creates and updates a task category", async () => {
    const token = await userToken(), auth = { Authorization: "Bearer " + token };
    const created = await request(app).post("/api/tasks").set(auth).send({ title: "Prepare report", category: "Work" });
    expect(created.status).to.equal(201);
    expect(created.body.task.category).to.equal("Work");
    const updated = await request(app).patch("/api/tasks/" + created.body.task.id).set(auth).send({ category: "Study" });
    expect(updated.status).to.equal(200);
    expect(updated.body.task.category).to.equal("Study");
  });
  it("exports only the signed-in user's tasks as CSV", async () => {
    const first = await userToken(), second = await userToken();
    await request(app).post("/api/tasks").set({ Authorization: "Bearer " + first }).send({ title: "My export task", category: "Personal" });
    await request(app).post("/api/tasks").set({ Authorization: "Bearer " + second }).send({ title: "Another user's task" });
    const exported = await request(app).get("/api/tasks/export.csv").set({ Authorization: "Bearer " + first });
    expect(exported.status).to.equal(200);
    expect(exported.headers["content-type"]).to.include("text/csv");
    expect(exported.text).to.include("My export task");
    expect(exported.text).not.to.include("Another user's task");
  });
});

describe("Task reminders and ordering", function () {
  this.timeout(15000);
  async function signedInUser() {
    const username = unique("reminder"), email = username + "@example.com";
    await request(app).post("/auth/register").send({ username, email, password: "123456" });
    return (await request(app).post("/auth/login").send({ email, password: "123456" })).body.token;
  }
  it("stores custom reminder times and returns task ordering", async () => {
    const token = await signedInUser(), auth = { Authorization: "Bearer " + token };
    const reminderAt = "2027-01-02T10:30:00.000Z";
    const first = await request(app).post("/api/tasks").set(auth).send({ title: "Reminder task", reminderAt });
    const second = await request(app).post("/api/tasks").set(auth).send({ title: "Second task" });
    expect(first.status).to.equal(201);
    expect(first.body.task.reminderAt).to.equal(reminderAt);
    expect(second.body.task.sortOrder).to.equal(0);
    const ordered = await request(app).get("/api/tasks").set(auth);
    expect(ordered.body.tasks[0].id).to.equal(second.body.task.id);
    expect(ordered.body.tasks[0].sortOrder).to.equal(0);
    expect(ordered.body.tasks[1].id).to.equal(first.body.task.id);
    expect(ordered.body.tasks[1].sortOrder).to.equal(1);
    const reordered = await request(app).patch("/api/tasks/" + second.body.task.id).set(auth).send({ sortOrder: 0 });
    expect(reordered.status).to.equal(200);
    expect(reordered.body.task.sortOrder).to.equal(0);
  });
  it("does not expose another user's reminder or ordering", async () => {
    const first = await signedInUser(), second = await signedInUser();
    const created = await request(app).post("/api/tasks").set({ Authorization: "Bearer " + first }).send({ title: "Private reminder", reminderAt: "2027-01-02T10:30:00.000Z" });
    const list = await request(app).get("/api/tasks").set({ Authorization: "Bearer " + second });
    expect(list.body.tasks).to.have.length(0);
    const update = await request(app).patch("/api/tasks/" + created.body.task.id).set({ Authorization: "Bearer " + second }).send({ sortOrder: 0 });
    expect(update.status).to.equal(404);
  });
});
