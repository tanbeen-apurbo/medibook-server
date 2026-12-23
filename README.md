# MediBook Server — Express 5 + MongoDB API

The backend for **MediBook**, a doctor appointment booking platform. One readable `index.js` (~2,800 commented lines) exposes a REST API with JWT authentication (verified with `jose` against Better Auth's JWKS), role-based authorization, booking logic with a database-level double-booking guard, Stripe Checkout payments with webhooks, reviews, dashboards statistics, admin tools and ImgBB image uploads.

> Frontend repository: [MediBook Client](https://github.com/tanbeen-apurbo/medibook-client) (Next.js 16 + Better Auth). It runs on `http://localhost:3000`; this API runs on `http://localhost:5000`.
> New to the stack? Read **[LEARNING_GUIDE.md](./LEARNING_GUIDE.md)** for concepts, a stage-by-stage build walkthrough (A–F), testing notes and interview Q&A.

---

## What problem does it solve?

Clinics lose time to phone bookings, double-booked slots and untracked payments. This API is the single source of truth for:

- **Patients** — browse verified doctors, see real availability, book a slot without races, pay through Stripe, manage appointments, write reviews.
- **Doctors** — maintain a profile and weekly availability, approve (only paid) or decline requests, complete past visits, see earnings and monthly charts.
- **Admins** — manage users/roles/blocks, verify doctor profiles, oversee all appointments and payments, issue refunds.

---

## Tech stack

| Concern | Choice |
| --- | --- |
| Runtime | Node.js 20.9+ (ES modules, plain JavaScript) |
| Web framework | **Express 5.3** (single `index.js`) |
| Database | **MongoDB** via the native **`mongodb` 8** driver (no Mongoose), database `MediBook` |
| Auth verification | **`jose` 6** — `createRemoteJWKSet` + `jwtVerify` using Better Auth's public keys (`/api/auth/jwks`) |
| Payments | **`stripe` 23** — Checkout Sessions, signed webhooks, refunds (test mode) |
| Uploads | ImgBB API (server proxies base64 images so the key stays secret) |
| Dev tooling | `nodemon`, `dotenv`, `cors` |

---

## Getting started

```bash
cd MediBook-Server
npm install
cp .env.example .env      # Windows PowerShell: Copy-Item .env.example .env
# edit .env with your MongoDB URI, Stripe test key, etc.

# The seed script creates real accounts through the client's Better Auth endpoint,
# so start the client on http://localhost:3000 first.
npm run seed

npm run dev               # http://localhost:5000 (auto-restarts on edits)
```

Verify: `GET http://localhost:5000/api/health` → `{"status":"ok","database":"connected","stripe":"configured",...}`.

### Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start with nodemon |
| `npm start` | Start with plain node |
| `npm run seed` | Create demo accounts via Better Auth and (re)generate demo activity. Keeps manually created users. Requires the client running on `CLIENT_URL` |

### Demo accounts (after seeding; password `MediBook@123`)

| Role | Email |
| --- | --- |
| Admin | `admin@medibook.com` |
| Patient | `patient@medibook.com` (also `nadia@medibook.com`, `chris@medibook.com`) |
| Doctor | `sarah.mitchell@medibook.com` (also `james.carter@`, `ayesha.rahman@`, `daniel.kim@`, `emily.chen@`, `michael.ross@`, `priya.nair@`, `omar.haddad@` `medibook.com`) |

Seed output: **8 verified doctors, 3 patients, 31 appointments, 27 payments, 24 reviews** + notifications.

---

## Environment variables (`.env`)

| Variable | Required | Example | Purpose |
| --- | --- | --- | --- |
| `MONGODB_URI` | ✅ | `mongodb+srv://user:pass@cluster.mongodb.net/...` | MongoDB connection string (the code uses database `MediBook`) |
| `PORT` | ✅ | `5000` | API port |
| `CLIENT_URL` | ✅ | `http://localhost:3000` | CORS origin(s) and base for Stripe redirect URLs (comma-separated list allowed) |
| `ADMIN_EMAILS` | ✅ | `admin@medibook.com` | Comma-separated emails auto-promoted to admin |
| `STRIPE_SECRET_KEY` | ✅ | `sk_test_...` | Stripe **test** secret key |
| `STRIPE_WEBHOOK_SECRET` | optional | `whsec_...` | Webhook signing secret. Without it `POST /api/payments/webhook` returns 503 |
| `IMGBB_API_KEY` | optional | — | Enables `POST /api/uploads/image`; without it uploads return 503. ImgBB may also reject a key/network with `code 103` — registration still succeeds without a photo |

`.env` is git-ignored. Commit only `.env.example`.

---

## Architecture of `index.js`

The file is split into 28 numbered sections so it can be read top to bottom:

1. Dependencies · 2. Env · 3–4. MongoDB client & connection · 5–6. Express, CORS and raw-body webhook · 7. Small helper functions (`sendError`, `cleanText`, `escapeRegex`, `toObjectId`, `sameId`, validators, pagination) · 8. `verifyToken` (JWT → JWKS → DB user → blocked check) · 9. `verifyRole` + `verifyAdmin/Doctor/Patient` · 10. `createNotification` · 11. Health · 12. User sync & profile · 13. Public stats · 14. Public doctor discovery · 15. Doctor own profile · 16. Appointment APIs · 17. Stripe helpers (`confirmPaymentFromStripeSession`) · 18. Payment APIs · 19. Review APIs · 20. Dashboard stats · 21–24. Admin APIs (users, doctors, appointments, payments) · 25. Image upload · 26. Notifications · 27. 404 + error handler · 28. Start server after MongoDB connects.

### Authentication model (important)

```
Next.js (Better Auth)                         Express (this repo)
─────────────────────                         ───────────────────
POST /api/auth/sign-in/email  ──▶ session cookie (httpOnly)
GET  /api/auth/token          ──▶ short-lived JWT (EdDSA)
GET  /api/auth/jwks           ◀── fetched & cached by jose
                                              jwtVerify(token, JWKS)
                                              ensureUserRecord(payload)  ← reads MongoDB user
                                              blocked? → 403
                                              req.user = { id, role, status, ... }
                                              verifyRole(...) + ownership checks
```

- The JWT is only proof of **identity** (`sub`). `role` and `status` are always read from the `user` document in MongoDB on each request — changing a role or blocking a user takes effect immediately.
- Blocking a user also deletes their Better Auth sessions.
- Ownership checks compare ids with `sameId(a, b)` (`String(a) === String(b)`) because two `ObjectId` objects with the same value are not `===`.

---

## API reference

Base URL: `http://localhost:5000`. Errors: `{ "message": "..." }`. List endpoints accept `page` and `limit` (max 50) and return `{ items, total, page, limit, totalPages }` unless noted. Access codes: **P** public, **A** any signed-in user. Public doctor responses omit `email` and `userId`; public review responses omit `patientId`, `patientEmail` and `doctorUserId`.

### Health & users

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| GET | `/api/health` | P | `{ status, database, stripe, time }` |
| POST | `/api/users/sync` | A | Set initial role (`patient` or `doctor`) on first sign-in; accounts without a role default to `patient`; stores an optional `https://` profile photo URL. Admin emails are auto-promoted |
| GET | `/api/users/me` | A | Current user + doctor profile (if any) |
| PATCH | `/api/users/me` | A | Update own name, phone, image (`image` must be `https://`; other values ignored) |

### Public discovery & stats

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| GET | `/api/stats/public` | P | Landing-page counters |
| GET | `/api/doctors` | P | Verified doctors — `search`, `specialization`, `minFee`, `maxFee`, `sort` (`rating`, `fee_asc`, `fee_desc`, `experience`, `name`), `page`, `limit` |
| GET | `/api/doctors/specializations` | P | Specializations with counts |
| GET | `/api/doctors/featured` | P | Top 4 rated doctors |
| GET | `/api/doctors/:id` | P | One verified doctor's profile |
| GET | `/api/doctors/:id/availability?date=YYYY-MM-DD` | P | `{ date, availableDay, allSlots, bookedSlots }` |
| GET | `/api/doctors/:id/reviews` | P | Paginated reviews |
| GET | `/api/reviews/featured` | P | Featured patient stories |

### Doctor profile (role: doctor)

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| GET | `/api/doctors/me` | Doctor | Own doctor profile *(declared before `/api/doctors/:id` on purpose)* |
| POST | `/api/doctors` | Doctor | Create profile |
| PATCH | `/api/doctors/me` | Doctor | Update profile fields |
| PATCH | `/api/doctors/me/availability` | Doctor | Update `availableDays` and `availableSlots`; returns `409` when removing a day/slot that still has an upcoming `pending`/`approved` appointment |
| DELETE | `/api/doctors/me` | Doctor | Delete own profile |
| GET | `/api/doctors/me/appointments` | Doctor | Own appointments — `status`, `search`, `page`, `limit` |

### Appointments

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| POST | `/api/appointments` | Patient | Book (`doctorId`, `date`, `time`, `reason`). Server validates everything; 409 if the slot is taken (also enforced by a partial unique index) |
| GET | `/api/appointments/my` | Patient | Own appointments — `status`, `paymentStatus`, `search`, `sort`, `page`, `limit` |
| GET | `/api/appointments/:id` | Owner / Doctor / Admin | Single appointment (403 otherwise) |
| PATCH | `/api/appointments/:id` | Patient (owner) | Edit the `reason` of own `pending` appointment (date/time are not changed) |
| PATCH | `/api/appointments/:id/cancel` | Patient (owner) / Admin | Cancel (releases the slot, `cancelledBy`); a paid appointment stays paid until refunded by an admin |
| PATCH | `/api/appointments/:id/status` | Doctor (owner) / Admin | `approved` (pending + paid only), `declined` (releases slot), `completed` (approved and only after date/time) |
| DELETE | `/api/appointments/:id` | Patient (owner) only | Delete own appointment; only `cancelled` or `declined` records |

### Payments

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| POST | `/api/payments/checkout` | Patient | Create/reuse a pending payment + Stripe Checkout Session → `{ checkoutUrl, paymentId }` |
| GET | `/api/payments/verify?session_id=...` | Patient (owner) / Admin | Server asks Stripe, checks amount & currency, confirms payment idempotently |
| POST | `/api/payments/webhook` | Stripe | Raw-body signature verification; handles `checkout.session.completed`, `checkout.session.async_payment_succeeded` (confirms only when `payment_status === "paid"`) and `checkout.session.expired`; 503 if `STRIPE_WEBHOOK_SECRET` is missing |
| GET | `/api/payments/my` | Patient | Own payments — `status`, `search`, `page`, `limit` |
| GET | `/api/payments/:id/receipt` | Owner / Admin | `{ payment, appointment }` for the receipt page |

### Reviews, stats, uploads, notifications

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| POST | `/api/reviews` | Patient | Review own `completed` appointment (one per appointment; 409 on duplicate) |
| GET | `/api/reviews/my` | Patient | Own reviews |
| PATCH | `/api/reviews/:id` | Patient (owner) | Edit review; doctor rating recalculated |
| DELETE | `/api/reviews/:id` | Patient (owner) / Admin | Delete review; doctor rating recalculated |
| GET | `/api/stats/patient` | Patient | Patient dashboard stats |
| GET | `/api/stats/doctor` | Doctor | Doctor dashboard stats + 6-month chart data |
| GET | `/api/stats/admin` | Admin | Admin dashboard stats (revenue by month, status breakdown, etc.) |
| POST | `/api/uploads/image` | A | `{ image: "data:image/png\|jpeg\|webp;base64,..." }` (max ~2 MB) → uploaded to ImgBB, returns `{ url }`; other formats/oversized images → 400; used by registration and the doctor profile photo |
| GET | `/api/notifications` | A | Own notifications |
| PATCH | `/api/notifications/read-all` | A | Mark all own notifications read |

### Admin

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| GET | `/api/admin/users` | Admin | `search`, `role`, `status`, `sort`, `page`, `limit` |
| PATCH | `/api/admin/users/:id/role` | Admin | Change role; creates a draft doctor profile when promoting to doctor; suspends the profile when demoting; cannot change own role or demote the last admin |
| PATCH | `/api/admin/users/:id/status` | Admin | `active` / `blocked`; blocking deletes sessions; cannot block yourself |
| GET | `/api/admin/doctors` | Admin | `status`, `search`, `page`, `limit` |
| PATCH | `/api/admin/doctors/:id/verify` | Admin | `verified` / `rejected` / `pending` / `suspended`; verifying requires a complete profile (specialty, hospital, at least one day and one slot) |
| DELETE | `/api/admin/doctors/:id` | Admin | Delete a doctor profile |
| GET | `/api/admin/appointments` | Admin | `status`, `paymentStatus`, `search`, `sort`, `page`, `limit` |
| GET | `/api/admin/payments` | Admin | `status`, `search`, `sort`, `page`, `limit` + `totals: [{ status, total }]` |
| POST | `/api/admin/payments/:id/refund` | Admin | Refunds paid payments (Stripe for real payments, DB-only for `seeded: true` demo payments); sets payment `refunded` and appointment `paymentStatus: "refunded"` |

---

## Database collections & indexes

Database: **`MediBook`**. The Express app owns `doctors`, `appointments`, `payments`, `reviews`, `notifications`. It **reads** Better Auth's `user` collection (adding `role`, `status`, `phone`). Better Auth owns `user`, `session`, `account`, `verification`, `jwks`.

| Collection | Key indexes |
| --- | --- |
| `user` (Better Auth) | `email` unique, `role` |
| `doctors` | `userId` unique, `specialization`, `verificationStatus` |
| `appointments` | **`{ doctorId, date, time }` unique partial where `active: true`** (`unique_active_slot`), `{ patientId, createdAt }`, `{ doctorUserId, createdAt }` |
| `payments` | `sessionId` unique sparse, `patientId`, `status` |
| `reviews` | `appointmentId` unique, `doctorId` |
| `notifications` | `{ userId, createdAt }` |

### How double booking is prevented

1. The route validates the doctor, date, weekday, slot and reason, then checks for an existing active appointment for that doctor/date/time (friendly 409).
2. It inserts with `active: true`. If two requests race past the check, the partial unique index rejects the second insert (MongoDB error `11000`) and the API returns `409`.
3. Cancelling or declining sets `active: false`, removing it from the partial index so the slot can be booked again. Completing keeps `active: true`.

### Status flows

- **Appointment:** `pending → approved → completed`; `pending → declined`; `pending/approved → cancelled`.
- **Payment:** `pending → paid`; `pending → failed` (session expired); `paid → refunded` (admin).

---

## Stripe setup

1. Put your **test** secret key (`sk_test_...`) in `STRIPE_SECRET_KEY`.
2. Payments work immediately without webhooks: after Stripe redirects to the success page, the server verifies the session with Stripe (`/api/payments/verify`).
3. To enable webhooks locally:
   ```bash
   stripe listen --forward-to localhost:5000/api/payments/webhook
   ```
   Copy the printed `whsec_...` into `STRIPE_WEBHOOK_SECRET` and restart.
4. Refunds: payments with `seeded: true` (or a `seed_...` payment intent id) are demo-only and marked refunded without calling Stripe. Real Checkout payments call `stripe.refunds.create`.
5. If Stripe rejects a parameter after an SDK/API update, read the exact Stripe error message — e.g. current API versions reject `payment_method_types` on Checkout Sessions, so we rely on Dashboard defaults.

---

## Design decisions

- **Independent JWT verification in Express (`jose` + JWKS)** instead of sharing Better Auth secrets or sessions. Express trusts only tokens signed by the issuer's published keys and pins `iss`/`aud` to the allowed `CLIENT_URL` origin(s).
- **Roles/status from MongoDB on every request** — revocation and role changes are instant; blocking removes sessions too.
- **Native MongoDB driver** — explicit queries, aggregations and indexes (as requested); statistics are real aggregation results.
- **Database-level invariant for slot uniqueness** — a partial unique index, not just an application check.
- **Server-side confirmation for payments** — the browser redirect never marks an appointment paid; Stripe (verify or signed webhook) is always asked, and amount + currency are checked before updating.
- **Idempotent confirm function** shared by `/verify` and the webhook; conditional update `{ status: { $ne: "paid" } }`.
- **Safe field handling** — only allow-listed fields are read from `req.body`; ids are converted with `toObjectId`; ownership uses `sameId`.
- **Seed uses real sign-ups** — demo passwords are hashed by Better Auth, so seeded accounts work with the normal login flow. Seeded activity is tagged `seeded: true` so re-seeding replaces only demo data and keeps user-created records.
- **One `index.js` with numbered sections and comments** — easy to navigate and explain.

---

## Testing & verification

- An end-to-end assertion script (outside the repo) exercised **93 checks** against the live API and Better Auth: health, public discovery filters/sort/pagination, availability, user sync, validation errors, ownership (403s), double-booking (409), checkout session creation, payment reuse, fake-session verification, webhook misconfiguration (503), doctor approve/decline/complete rules, slot release and re-booking, reviews (create/duplicate/edit/delete + rating recalc), admin user/role/block rules, doctor draft profile creation and verification checklist, admin payments + refund, receipt access control, and patient cancel/delete rules. Result: **93 passed, 0 failed**.
- After testing, the seeded demo state was regenerated: 8 doctors, 3 patients, 31 appointments, 27 payments, 24 reviews.
- A **security probe (153 checks, all passing)** covered: `401` on all 39 protected routes without a token; `401` for garbage, tampered-payload and `alg:none` JWTs; the full patient/doctor/admin role matrix (`403` outside each role); blocked privilege escalation through `PATCH /api/users/me` and `POST /api/users/sync`; ownership `403`s for appointments, payments, receipts and reviews; unsigned webhook rejection; public payloads exposing no `email`/`userId`/`patientId`/`patientEmail`/`doctorUserId`/secrets; the availability guard (`409` when removing a day/slot with an upcoming appointment); image URL validation (`javascript:`/`data:`/`http:` ignored, `https://` saved); and immediate rejection of a blocked user's existing JWT. The probe's throwaway accounts were deleted afterwards. Residual recommendations: add rate limiting and security headers (`helmet`) before production.
- Webhooks require `STRIPE_WEBHOOK_SECRET` (e.g. from `stripe listen`); without it the endpoint intentionally returns 503. Only sessions with `payment_status === "paid"` are confirmed by webhooks (including `checkout.session.async_payment_succeeded`).

### Notable bugs found and fixed during development

- String JWT `sub` vs `ObjectId` `_id` → `toObjectId` in `ensureUserRecord`.
- Ownership comparisons using `===` on ids → `sameId`.
- Admin `:id` params not converted → `toObjectId` in admin routes.
- `/api/doctors/me` shadowed by `/api/doctors/:id` → reordered route declarations.
- Stripe metadata contained a non-string (`ObjectId`) → `String(...)`.
- Stripe API rejected `payment_method_types` on Checkout Sessions → removed and documented.
- Seed sign-up was rejected by Better Auth's origin check → send `Origin: CLIENT_URL`.

---

## Deployment (Render / Railway / Fly.io)

- Root directory: this folder. Build: `npm install`. Start: `npm start`.
- Set all environment variables from the table above. `PORT` is usually provided by the host.
- Set `CLIENT_URL` to the exact deployed frontend origin (e.g. `https://your-client.vercel.app`).
- Add a Stripe webhook endpoint `https://your-api-host/api/payments/webhook` (events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`) and put its signing secret in `STRIPE_WEBHOOK_SECRET`.
- Allow your host's IPs in MongoDB Atlas network access.

---

## License

Built as a hiring/practice project — free to use for learning and demos.
