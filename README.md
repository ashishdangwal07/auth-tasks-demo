# Taskflow — Authenticated Task Management

A full-stack task manager built with Node.js, Express, PostgreSQL and a responsive browser UI. Includes JWT authentication, account-scoped tasks, deadlines, filters and dashboard analytics.

## Live application
- App: https://auth-tasks-demo-1.onrender.com
- Health: https://auth-tasks-demo-1.onrender.com/health

Render's free service may take a short time to wake after inactivity.

## Features
- Registration, bcrypt password hashing and JWT login/logout
- Protected profile and task APIs; tasks are isolated by account
- Create, edit, complete and delete tasks
- Due dates and overdue detection for incomplete tasks past deadline
- Task categories such as Work, Study and Personal
- Monthly deadline calendar view
- Account-scoped CSV export for spreadsheet analysis
- Search by title; filter by status and priority
- Dashboard metrics: total, completed, pending, overdue and completion rate
- Visual charts for pending priority distribution and completion progress
- Responsive desktop, tablet and mobile layout
- API error handling, validation and authentication rate limiting
- Automated API tests with Mocha, Chai and Supertest

## Tech stack
Node.js · Express 5 · PostgreSQL · JWT · bcryptjs · express-validator · Mocha · Chai · Supertest

## Run locally
Requirements: Node.js 22+ and npm.

```bash
git clone https://github.com/ashishdangwal07/auth-tasks-demo.git
cd auth-tasks-demo
npm install
```

Create `.env` in the project root:
```env
JWT_SECRET=replace_with_a_long_random_secret
DATABASE_URL=postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require
```
Use your own PostgreSQL connection string. Keep `.env` private and never commit it.

Start the app:
```bash
npm start
```
Open http://localhost:3000.

Run tests:
```bash
npm test
```

Optional worker: `node agent-worker.js`.

## API reference
| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/` | Taskflow web app |
| GET | `/health` | API health |
| POST | `/auth/register` | Create account |
| POST | `/auth/login` | Get JWT |
| GET | `/auth/profile` | Signed-in profile |
| POST | `/auth/logout` | Revoke current JWT |
| GET | `/api/tasks` | List tasks; supports `status`, `priority`, `search` |
| GET | `/api/tasks/stats` | Account-scoped metrics and priority counts |
| GET | `/api/tasks/export.csv` | Download the signed-in user's tasks as CSV |
| POST | `/api/tasks` | Create task (optional category) |
| PATCH | `/api/tasks/:id` | Update title, category, completion, priority or due date |
| DELETE | `/api/tasks/:id` | Delete task |

Status filters: `all`, `pending`, `completed`, `overdue`. Priority filters: `all`, `low`, `medium`, `high`. All task endpoints require `Authorization: Bearer <token>`.

## Tests
Covers authentication, validation, token revocation, task CRUD, account isolation, deadline updates, filters, analytics, overdue behavior, task categories and CSV export isolation.

## Deployment notes
Set both `JWT_SECRET` and `DATABASE_URL` in your hosting provider's environment variables. `DATABASE_URL` should point to your managed PostgreSQL database (for example, Neon). Never commit secrets or production database files.
