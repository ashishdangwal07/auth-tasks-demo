# Auth + Task Queue Demo

A Node.js + Express authentication API with JWT sessions, SQLite storage, a background task queue, and a responsive Taskflow web interface.

## Live demo

- App: https://auth-tasks-demo-1.onrender.com
- Health check: https://auth-tasks-demo-1.onrender.com/health

The root route serves the Taskflow frontend. The health route returns API status and available authentication endpoints. A free hosting instance may take a little time to wake up.

## Features

- User registration with username, email, and password validation
- Password hashing with bcrypt
- JWT login, protected profile endpoint, and token-blacklist logout
- Rate limiting on authentication routes
- SQLite storage for users, queued jobs, and revoked tokens
- Background worker with completion timestamps and a five-attempt retry limit
- Responsive landing page, authentication screens, and profile dashboard
- Browser-local checklist, separate from the server-side task queue

## Project structure

```text
.
├── app.js
├── server.js
├── agent-worker.js
├── public/
│   └── index.html
├── test/
│   └── auth.test.js
├── package.json
└── README.md
```

## Run locally

Requirements: Node.js 22+ and npm.

```bash
npm install
```

Create a `.env` file in the project root:

```env
JWT_SECRET=replace_this_with_a_long_random_secret
```

Start the app:

```bash
npm start
```

Open http://localhost:3000. In a separate terminal, start the worker:

```bash
node agent-worker.js
```

Run tests:

```bash
npm test
```

## API reference

| Method | Endpoint | Request | Success response |
| --- | --- | --- | --- |
| GET | `/` | — | Taskflow frontend |
| GET | `/health` | — | API status and endpoint list |
| POST | `/auth/register` | JSON: `username`, `email`, `password` | Registration confirmation and `userId` |
| POST | `/auth/login` | JSON: `email`, `password` | JWT `token` |
| GET | `/auth/profile` | `Authorization: Bearer <token>` | Username and email |
| POST | `/auth/logout` | `Authorization: Bearer <token>` | Logout confirmation |

Registration requires a username between 3 and 30 characters, a valid email, and a password of at least 6 characters. Use a stronger password in any real deployment.

## Background task flow

Registration queues two demonstration jobs: `send_welcome` and `claude_orchestrate`. Run `node agent-worker.js` to process them. Current handlers only log their work; they do not send real emails or call an AI service. Successful jobs are marked completed with a timestamp. Failed jobs are retried up to five times, then marked failed.

The checklist in the dashboard is stored in the current browser's local storage. It is not connected to the background queue and does not sync across devices.

## Deployment notes

Set `JWT_SECRET` as an environment variable in the hosting provider. SQLite data is stored in `mydb.sqlite`; configure persistent storage if user accounts and queued jobs must survive instance replacement or redeployment. Never commit real secrets or production database files.
