# EuroGuru Web Application - Quick Start Guide

## 🚀 One-Command Startup

To fetch data and start both frontend and backend:

```bash
./run_euroguru.sh
```

This will:
1. ✅ Activate the Python virtual environment (`backend/venv`)
2. ✅ Fetch the latest data from the API
3. ✅ Start the backend server on `http://localhost:8000`
4. ✅ Start the frontend server on `http://localhost:5173`

Press `Ctrl+C` to stop all services.

---

## 📋 Manual Commands (Alternative)

If you prefer to run commands separately or need more control:

### 0. Activate Virtual Environment (Required)
```bash
source backend/venv/bin/activate
```

### 1. Fetch Data
```bash
cd backend
python run_dev_fetch.py
```

### 2. Start Backend
```bash
cd backend
uvicorn main:app --reload --host 0.0.0.0 --port 8000
```

### 3. Start Frontend (in a new terminal)
```bash
cd frontend
npm run dev
```

---

## 🔗 Access Points

- **Frontend UI**: http://localhost:5173
- **Backend API**: http://localhost:8000
- **API Docs**: http://localhost:8000/docs (FastAPI auto-generated)

---

## 🛠️ Requirements

### Backend
- Python 3.x
- Dependencies: `pip install -r backend/requirements.txt`
- A `backend/.env` file with `AWS_ACCESS_KEY`, `AWS_SECRET_KEY`, and optionally `BUCKET_NAME` (see `backend/.env.example`)

### Frontend
- Node.js and npm
- Dependencies: `npm install` (run once inside `frontend/`)

---

## 📝 Notes

- The fetch script updates data in the dev S3 bucket
- Backend runs with auto-reload enabled (changes will restart the server)
- Frontend runs with Vite's hot module replacement (instant updates)
- Both servers run in development mode

---

## 📊 Usage analytics (PostHog)

The site reports usage to PostHog, in the **EuroGuru** organization (US cloud), kept
apart from EvrTale's. All of it goes through `frontend/src/lib/analytics.js`; views call
`track(event, props)` and never import posthog-js directly.

- **Project:** EuroGuru org → project 831762 (token in `analytics.js`; it is public by design).
- **Only production is tracked.** Nothing is sent from localhost, `vite preview` or
  Vercel preview deployments: `analytics.js` checks the hostname is eurogurufantasy.com.
  To test events from localhost, put `VITE_POSTHOG_DEBUG=1` in `frontend/.env.local`.
- **Proxied through our domain.** Events go to `/ingest`, which `frontend/vercel.json`
  (and `vite.config.js` in dev) forwards to PostHog, so ad blockers don't drop them.
- **Signed-in users are identified** by their Supabase user id, with email as a property;
  their anonymous history before signing in is merged in.
- **Session recordings** are on, with every typed input masked.
- Automatic: page views, clicks (autocapture), JavaScript errors, web vitals.

Custom events:

| Event | When | Properties |
| --- | --- | --- |
| `tab_viewed` | landing on a tab, or switching tabs | `tab`, `previous_tab`, `landing` |
| `player_opened` | a player's detail view opens | `player`, `season` |
| `gate_wall_viewed` | a signed-out visitor reaches a "sign in to see more" wall | `title` |
| `auth_modal_opened` | the sign-in dialog opens | `reason` (what they reached for) |
| `signup_submitted` | the email signup form is sent | `method`, `ok`, `needs_confirmation` |
| `signed_up` / `signed_in` | first sign-in of a new account / any later sign-in | `method` (email, google) |
| `sign_in_failed`, `signed_out` | | |
| `team_created`, `team_deleted`, `team_lineup_changed` | My Teams | `players`, `action` |
| `watchlist_created`, `watchlist_player_added` | Live tab watchlists | `players`, `watched` |
| `room_created`, `room_joined`, `room_message_sent` | Watch Rooms | `visibility`, `via_invite` |
| `chart_created` | Court Vision chart builder | `x`, `y`, `layers` |

Every event also carries `tab`, the tab it happened on.
