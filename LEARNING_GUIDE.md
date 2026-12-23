# MediBook — Learning Guide (Beginner → Confident)

This guide explains MediBook from zero. It is written for someone who knows a little JavaScript but has never built a full-stack app. Read **Part 1–2** for concepts, **Part 3 (Stages A–F)** for how the project was built step by step, **Part 4** for testing, and **Part 5** for interview preparation. Every explanation points to real files in this repository.

> Companion document: [README.md](./README.md) has setup instructions, the API table, environment variables and deployment steps.

---

## Table of contents

- [Part 1 — The big picture](#part-1--the-big-picture)
- [Part 2 — Concepts explained from scratch](#part-2--concepts-explained-from-scratch)
- [Part 3 — The build, stage by stage (A–F)](#part-3--the-build-stage-by-stage-af)
  - [Stage A — Foundations & setup](#stage-a--foundations--setup)
  - [Stage B — Authentication, JWT & roles](#stage-b--authentication-jwt--roles)
  - [Stage C — Core CRUD, validation & ownership](#stage-c--core-crud-validation--ownership)
  - [Stage D — Booking safety & Stripe payments](#stage-d--booking-safety--stripe-payments)
  - [Stage E — Dashboards, statistics & admin tools](#stage-e--dashboards-statistics--admin-tools)
  - [Stage F — UI polish, testing, docs & deployment](#stage-f--ui-polish-testing-docs--deployment)
- [Part 4 — Testing & verification](#part-4--testing--verification)
- [Part 5 — Interview questions & answers](#part-5--interview-questions--answers)
- [Part 6 — Requirements checklist](#part-6--requirements-checklist)

---

## Part 1 — The big picture

Think of MediBook like a restaurant:

- The **frontend** (Next.js, `MediBook-Client/medibook-client`) is the dining room: menus, chairs, the place customers see and interact with.
- The **backend** (Express, `MediBook-Server`) is the kitchen: it has rules, checks orders, prepares data and never lets customers walk into the kitchen.
- The **database** (MongoDB, database `MediBook`) is the pantry: everything is stored there for the long term.
- **Stripe** is the cashier: it collects card details safely so our code never touches them.

There are two servers running while you develop:

| App | URL | Responsibility |
| --- | --- | --- |
| Next.js client | `http://localhost:3000` | Pages, forms, UI, Better Auth (sign up / sign in / session / JWT issuing) |
| Express API | `http://localhost:5000` | Business rules, database reads/writes, role checks, Stripe, uploads |

They are separate programs that talk over **HTTP + JSON**.

```
Browser ──(pages, forms)──▶ Next.js :3000
Browser ──(fetch + JWT)───▶ Express :5000 ──▶ MongoDB (MediBook)
Stripe ──(webhook)────────▶ Express :5000
Express ──(verify JWT)────▶ Next.js :3000/api/auth/jwks  (public keys)
```

**Why two apps at all?** The task asked to keep a Better Auth frontend on Next.js and protect an Express API using JWT. That separation is a realistic architecture: an authentication service (Better Auth running inside Next.js) and an API server (Express) that trusts tokens signed by the auth service after verifying them with public keys.

---

## Part 2 — Concepts explained from scratch

### 2.1 JavaScript, npm and packages

- **Node.js** runs JavaScript outside the browser. We use it for both the Express server and the Next.js build tools.
- **npm** downloads libraries listed in `package.json` into `node_modules/`.
- `package.json` scripts are shortcuts:
  - Server: `npm run dev` (nodemon restarts on file changes), `npm start`, `npm run seed`.
  - Client: `npm run dev`, `npm run build`, `npm start`, `npm run lint`.
- The server is an **ES module** project (`"type": "module"` in `package.json`), so we write `import ... from "..."` instead of `require(...)`.

### 2.2 HTTP, REST and JSON

- **HTTP** is the language browsers and servers use to exchange requests and responses.
- **REST** is a convention for URLs:
  - `GET /api/doctors` → read a list
  - `GET /api/doctors/123` → read one
  - `POST /api/appointments` → create
  - `PATCH /api/appointments/123` → update part of it
  - `DELETE /api/appointments/123` → remove
- Data is sent as **JSON**, e.g. `{"message":"Doctor not found."}`.
- **Status codes** tell the story of the response:
  - `200 OK`, `201 Created` — success
  - `400 Bad Request` — the input is invalid (e.g. missing reason, bad date)
  - `401 Unauthorized` — not signed in / token expired
  - `403 Forbidden` — signed in, but not allowed (not your appointment, not an admin, blocked account)
  - `404 Not Found` — the thing doesn't exist (or shouldn't be visible)
  - `409 Conflict` — clashes with existing data (slot already booked, duplicate review)
  - `500 Server Error` — something unexpected broke
  - `503 Service Unavailable` — a feature is not configured (webhook without a secret)
- Express helpers in `index.js`: `sendError(res, 400, "message")` and `res.json({...})`.

### 2.3 MongoDB in 60 seconds

MongoDB is a **document database**:

| SQL idea | MongoDB idea |
| --- | --- |
| Database | Database (`MediBook`) |
| Table | **Collection** (`doctors`, `appointments`, ...) |
| Row | **Document** (a JSON-like object with `_id`) |
| Column | **Field** |
| Index | **Index** (same idea — makes lookups fast and can enforce uniqueness) |

Example appointment document:

```js
{
  _id: ObjectId("..."),
  patientId: ObjectId("..."),       // who booked
  doctorUserId: ObjectId("..."),    // doctor's USER id (for permissions)
  doctorId: ObjectId("..."),        // doctor's PUBLIC PROFILE id
  doctorName: "Sarah Mitchell",     // snapshot so history stays readable
  date: "2026-12-30",
  time: "09:30",
  fee: 180,
  status: "pending",                // pending → approved → completed
  paymentStatus: "pending",         // pending → paid / failed / refunded
  active: true,                     // false when cancelled/declined → frees the slot
  createdAt: new Date()
}
```

**ObjectId** is MongoDB's 12-byte id. Two important traps:

1. `ObjectId("abc") === ObjectId("abc")` is **false** in JavaScript — they are different objects. Compare ids as strings (`sameId()` helper in `index.js`). Frontend JSON turns ids into strings, so the frontend compares strings.
2. A string id from a URL/JWT must be converted back with `new ObjectId(value)` before querying `_id`. Helper: `toObjectId()`.

**CRUD** = Create, Read, Update, Delete — the four basic operations every app needs.

**Index** = a sorted lookup structure. Example: `doctors.createIndex({ userId: 1 }, { unique: true })` means no two doctor profiles can belong to the same user, enforced by the database itself.

**Partial unique index** — our double-booking guard:

```js
appointments.createIndex(
  { doctorId: 1, date: 1, time: 1 },
  { unique: true, partialFilterExpression: { active: true }, name: "unique_active_slot" }
);
```

Translation: "among appointments where `active: true`, the combination (doctor, date, time) must be unique." Old cancelled (`active: false`) appointments don't count, so the slot can be booked again.

**Aggregation pipeline** — MongoDB's way of computing summaries. Example from `GET /api/stats/admin`:

```js
payments.aggregate([
  { $match: { status: "paid" } },
  { $group: { _id: null, total: { $sum: "$amount" } } },
]);
```

`$match` filters, `$group` groups rows, `$sum` adds values — like SQL `WHERE` + `GROUP BY` + `SUM`.

### 2.4 Authentication vs authorization

- **Authentication** = "Who are you?" (sign up, sign in, session, token)
- **Authorization** = "What are you allowed to do?" (role checks, ownership checks)

#### Session cookies (Better Auth)
When a user signs in, Better Auth creates a **session** in MongoDB and sets a cookie in the browser. The cookie is `httpOnly` — JavaScript in the page cannot read it, which protects against XSS token theft. Every request to `/api/auth/*` automatically includes the cookie, letting Better Auth know who is calling.

#### JWT (JSON Web Token)
A JWT is a signed, compact string with three parts: header, payload, signature. The payload can contain `sub` (user id), `email`, `iss` (issuer), `aud` (audience), and expiry. Anyone can **read** a JWT; only the holder of the private key can **create** a valid signature. If someone edits the payload, verification fails.

#### JWKS (JSON Web Key Set)
You should not verify JWTs with a shared secret if the issuer can publish **public keys**. Better Auth's `jwt()` plugin publishes them at `GET /api/auth/jwks` (on port 3000). Express downloads them using `jose`'s `createRemoteJWKSet` and verifies each token with `jwtVerify(token, JWKS)`. This is the same idea used by "Sign in with Google".

#### Why keep the JWT only in memory?
`src/lib/get-token-client.js` calls `authClient.token()` for every API request and returns the short-lived token. It is never written to `localStorage` or `sessionStorage`, so injected JavaScript cannot steal a long-lived credential. The long-lived credential stays in the httpOnly cookie. (Cost: if an attacker can run code on your page they can still call `authClient.token()`, which is true of any browser token — the real protection is avoiding XSS, and short expiry limits damage.)

#### Password hashing
Better Auth never stores plain passwords. It stores a salted hash (using scrypt). During sign-in it hashes the typed password with the same salt and compares. That is why the seed script signs users up through Better Auth instead of inserting user documents directly.

#### Roles (RBAC — Role-Based Access Control)
- Role is stored in `user.role`: `"patient"`, `"doctor"`, `"admin"`.
- **Express does not trust the role inside the JWT.** On every request `verifyToken` loads the user document from MongoDB (`ensureUserRecord`) and uses the role from the database. If an admin changes your role or blocks you, it takes effect on your very next request.
- `verifyRole("doctor")` returns a middleware; `verifyAdmin`, `verifyDoctor`, `verifyPatient` are pre-built from it.
- **Ownership** is a second layer: role `patient` is not enough to edit an appointment — the appointment's `patientId` must equal `req.user.id` (`sameId()`).

#### Blocked users
`user.status === "blocked"` → `verifyToken` returns 403 for every API call. Blocking also deletes the user's sessions so Better Auth can no longer issue tokens. The frontend has a `/blocked` page explaining this.

### 2.5 React essentials used here

- **Component**: a function returning JSX, e.g. `function DoctorCard({ doctor }) { return <article>...</article>; }`.
- **Props**: inputs passed from parent to child (read-only).
- **State** (`useState`): data that changes over time and triggers a re-render (form fields, modal open/closed, fetched data).
- **Effect** (`useEffect`): run code after render (fetch data, subscribe to events, update `document.title`).
- **`useMemo`**: cache a computed value so it is only recalculated when inputs change.
- **Custom hook `useApiData`** (`src/lib/hooks.js`): the pattern for loading API data:

```js
const { data, loading, error, reload } = useApiData(
  () => publicFetch(`/api/doctors/${id}`),
  [id],
);
```

It gives every page the same loading / error / success behavior and a `reload({ silent: true })` for refreshes after mutations. When a page shows a list, loading skeletons, an empty state, and an error state with Retry are always included.

- **Client Component**: starts with `"use client"`. Can use state, effects, browser APIs and event handlers. It still renders once on the server for the initial HTML ("SSR prerender"), then **hydrates** in the browser.
- **Server Component** (default in the App Router): no state or effects, can be `async`. Good for wrappers, metadata and static content.

### 2.6 Next.js 16 App Router

- Every folder under `src/app` with a `page.js` is a route. `src/app/doctors/[id]/page.js` is a **dynamic route**; `[id]` is the URL parameter.
- `layout.js` wraps pages (our root layout adds fonts, providers, theme script).
- `src/app/api/auth/[...all]/route.js` mounts Better Auth's handler at `/api/auth/*` (`[...all]` is a catch-all segment).
- `src/proxy.js` (Next.js 16's new name for middleware) runs before matched pages: if the Better Auth session cookie is missing, it redirects to `/login?next=<original path>`. After login the page reads `next` and sends the user back. It only checks the cookie (no database call) so it stays fast and works on serverless hosts; the Express API verifies the JWT and user on every request, so this is a **UX gate**, not the security boundary.
- **`cacheComponents: true`** (in `next.config.mjs`): Next.js 16 prerenders pages into a static shell and treats runtime data (cookies, headers, URL params, current time, random values) specially. Three practical rules we follow:
  1. A Client Component calling `useParams()` or `useSearchParams()` must be inside `<Suspense>`. That's why `doctors/[id]`, `book/[doctorId]`, `payment/receipt/[id]`, `login`, `register` wrap their inner component in `<Suspense>`. The small Server Component `page.js` gives Suspense a place to live and also exports page `metadata`.
  2. Don't call `new Date()` or `Math.random()` while a component renders during prerender. Our footer simply says "© MediBook. All rights reserved." instead of computing a year.
  3. Suspense fallbacks use skeleton UI so the static shell looks good immediately.
  4. **Instant-navigation validation (`instant-unrendered-segment`)**: Next.js 16.3+ validates that every segment can render instantly and warns when a segment was dropped from rendering. `DashboardShell` is a Client Component that shows a spinner until `/api/users/me` answers, so it does not render `{children}` during prerender. Each dashboard route therefore keeps a small Server Component `page.js` that exports `export const instant = false` and renders a Client Component (`PatientOverviewClient.jsx`, `AdminUsersClient.jsx`, …). This is the fix recommended in Next's docs for Client Component pages: it opts those segments out of validation without disabling validation for the rest of the app. `export const instant` cannot be placed in a `'use client'` file.
- **Hydration mismatch**: if server HTML and first client render differ, React warns. Our theme avoids this: a tiny inline script in `layout.js` sets the `dark` class on `<html>` **before** first paint (no flash), and components read theme state only after mount where needed.
- **Tailwind CSS v4**: utility classes in `className`, plus design tokens defined with `@theme` in `src/app/globals.css`. Custom component classes (`.btn`, `.card`, `.input`, `.select`, `.badge`) are defined once; `.input`/`.select` rules are duplicated on purpose because Tailwind v4 does not allow `@apply` of another custom component class.
- **Next 16 + ESLint 10**: `eslint-config-next` includes new React Compiler rules (`react-hooks/set-state-in-effect`, `react-hooks/refs`, `react-hooks/use-memo`, `react-hooks/immutability`). They flag patterns this app uses widely (fetching in effects, syncing forms from loaded data, refs for latest values). `eslint.config.mjs` downgrades those four to `"warn"` with an explanatory comment so real errors still fail the lint, while `npm run lint` passes with warnings.

### 2.7 Stripe in plain words

1. **Checkout Session**: Stripe's hosted payment page. Our server creates a session (`stripe.checkout.sessions.create`) with line items, metadata (`appointmentId`, `paymentId`, `patientId`), a `success_url` and a `cancel_url`, and returns `session.url`. The browser is sent there. Card data never touches our servers → much easier PCI compliance.
2. **Success URL is not proof of payment.** Anyone can type `/payment/success?session_id=whatever`. So our success page asks our server (`GET /api/payments/verify?session_id=...`), and the server asks Stripe (`stripe.checkout.sessions.retrieve(id)`), checks `payment_status === "paid"`, and only then updates the payment and appointment to paid. The operation is idempotent — running it twice doesn't double-apply anything.
3. **Webhook**: Stripe sends an HTTP POST to our server when events happen (`checkout.session.completed`, `checkout.session.expired`). Because the browser may close before redirecting back, the webhook is the reliable path. Stripe signs the raw request body, so the webhook route must be registered **before** `express.json()` and must read the raw body (`express.raw`) to verify the signature with `stripe.webhooks.constructEvent`. Without `STRIPE_WEBHOOK_SECRET` the route returns 503 by design.
4. **Metadata**: strings attached to the session so we can find our appointment/payment when the confirmation arrives. Stripe requires **string** values — passing an ObjectId or another object fails (this actually happened during development and was fixed with `String(...)`).
5. **Refunds**: `stripe.refunds.create({ payment_intent })` refunds a real payment. Seeded demo payments (`seeded: true`) have fake payment intent ids, so the admin refund route detects them and simply marks them refunded in MongoDB so the feature can be demonstrated safely.
6. **Test mode**: test keys start with `sk_test_`; test card `4242 4242 4242 4242` always succeeds.
7. **API version drift**: Stripe's API evolves. Our installed SDK targets a newer version where `payment_method_types` on Checkout Sessions is rejected, so we removed it and let the Dashboard defaults (card in test mode) apply. Lesson: read the Stripe error message — it usually says exactly what to change.

### 2.8 Validation & security checklist

- **Validate on the client** for fast feedback (required fields, fee range, slot selection) — in `src/lib/validation.js` and inside forms.
- **Validate again on the server** (`cleanText`, `isValidEmail`, `isValidDateString`, `isValidTime`, enum checks, numeric ranges) because clients can be bypassed with curl/Postman.
- **Profile images**: `POST /api/uploads/image` requires a valid JWT, accepts only `data:image/(png|jpeg|webp);base64,...` payloads under ~3,000,000 base64 characters, and keeps `IMGBB_API_KEY` on the server. URLs saved to `user.image` must be `https://` links (`cleanImageUrl` in `index.js`), so `data:` or `javascript:` values are rejected.
- **Never trust ids from the client**: always look up the real record and check its owner (`sameId(appointment.patientId, req.user.id)`).
- **Mass-assignment protection**: routes read only allow-listed fields from `req.body`; nobody can set `role: "admin"` or `status: "paid"` through a profile update.
- **Secrets only in `.env`** (ignored by git). `.env.example` documents variable names.
- **CORS**: Express allows only origins in `CLIENT_URL`.
- **ObjectId conversion**: `toObjectId()` turns invalid ids into `null` → clean 400 responses instead of crashes.
- **Rate of damage from blocked users**: `ensureUserRecord` runs on every request; blocked → 403.

### 2.9 Git basics

- `git init` creates a repository; `git add .` stages; `git commit -m "message"` saves a snapshot; `git log --oneline` shows history.
- `.gitignore` keeps `node_modules/`, `.next/`, and `.env` out of git.
- Commit small logical units with clear messages (`feat: ...`, `fix: ...`, `docs: ...`).

---

## Part 3 — The build, stage by stage (A–F)

Each stage has a **goal**, **what exists**, **files to read**, and **how to check it yourself**.

### Stage A — Foundations & setup

**Goal:** two runnable projects connected to one MongoDB database.

**What was built**
- `MediBook-Server`: Express 5 app with `cors`, `dotenv`, `mongodb`, `jose`, `stripe`. `index.js` is organised into numbered sections: dependencies → env → MongoDB → indexes → Express → CORS/body parsing → helpers → middleware → routes → 404/error handler → start server.
- The server **waits for MongoDB before listening**. If the database is down you get a clear error instead of a half-working API.
- Index creation happens at startup (`ensureIndexes`), including the partial unique index on appointments.
- `MediBook-Client/medibook-client`: Next.js 16.5.3 App Router, Tailwind CSS v4, `lucide-react`, Better Auth + MongoDB adapter, React Compiler enabled.
- Environment templates: `MediBook-Server/.env.example` and `MediBook-Client/medibook-client/.env.example`.
- `GET /api/health` reports `{ status, database, stripe }`.

**Read:** `MediBook-Server/index.js` lines 1–112 and the last section; `next.config.mjs`; `src/app/globals.css`.

**Check:** start both servers, open `http://localhost:5000/api/health` and `http://localhost:3000`.

**Beginner mistakes to avoid**
- MongoDB Atlas network access: add your IP (or `0.0.0.0/0` for practice).
- Connection string must include a database name or the code uses `client.db("MediBook")` explicitly (we do).
- Don't commit `.env`.

---

### Stage B — Authentication, JWT & roles

**Goal:** users can sign up, sign in (email/password or Google), get a role, and Express only lets the right people do the right things.

**What was built**
1. **Better Auth config** (`src/lib/auth.js`): `mongodbAdapter` on the shared `MediBook` database; `emailAndPassword` (min length 8); optional `socialProviders.google` only when both env keys exist; 7-day session with cookie cache; `jwt()` plugin giving `/api/auth/token` and `/api/auth/jwks`.
2. **Auth client** (`src/lib/auth-client.js`): `createAuthClient()` used by login/register/Google buttons and for fetching tokens.
3. **Token helper** (`src/lib/get-token-client.js`): `authClient.token()` → in-memory JWT.
4. **API client** (`src/lib/api.js`): `apiFetch` attaches `Authorization: Bearer <jwt>`, converts network failures and non-2xx responses into readable `ApiError`s. `publicFetch` is for public routes. `buildQuery` turns an object into `?search=...&page=...`.
5. **Express auth middleware** (`index.js` section 8–9):
   - `verifyToken`: read `Bearer` token → `jwtVerify(token, JWKS)` from `jose` → `ensureUserRecord(payload)` (convert `sub` string to ObjectId, find or create the user document, promote `ADMIN_EMAILS`, default `status: "active"`) → block if `status === "blocked"` → set `req.user = { id, name, email, image, role, status }`.
   - `verifyRole(...roles)` + `verifyAdmin`, `verifyDoctor`, `verifyPatient`.
   - `verifyPatient` is only used on routes that strictly require the patient role; many routes allow patient-or-admin or owner checks instead.
6. **User sync**: after sign-up/login the frontend calls `POST /api/users/sync` with `{ requestedRole }` once, to set `patient` or `doctor`. `GET /api/users/me` returns the profile plus `doctorProfile`. `PATCH /api/users/me` updates name/phone/image.
7. **Route protection**: `src/proxy.js` guards `/dashboard/:path*`, `/book/:path*`, `/payment/success`, `/payment/receipt/:path*` by checking for the Better Auth session cookie and appends `?next=` so login can redirect back (the login page validates `next` starts with `/` to avoid open redirects). It does not query MongoDB itself — the API rejects stale/forged cookies with 401. `/blocked` explains blocked accounts. When the API returns 401/403 for a blocked account, the dashboard shell sends the user to `/blocked`.
8. **Login/Register pages** use a shared `AuthShell`, show inline validation, loading button state, Google button, and redirect to `next` or `/dashboard`.
9. **Seed users**: `seed.js` signs up admin/patients/doctors through the client's Better Auth endpoint (with an `Origin` header so Better Auth trusts the request), then promotes/assigns roles directly in MongoDB, creates doctor profiles, appointments, payments, reviews and notifications.

**Read:** `src/lib/auth.js`, `src/lib/get-token-client.js`, `src/lib/api.js`, `src/proxy.js`, `src/app/login/page.js`, `src/app/register/page.js`, `index.js` sections 8–9, 12.

**Check:** register a new account → check the MongoDB `user` collection (role `patient`, hashed password, session). Call `GET /api/users/me` without a token (401). Sign in as `admin@medibook.com` and visit `/dashboard/admin/users`.

**Common pitfalls**
- `sub` in the JWT is a **string**; `user._id` in MongoDB is an **ObjectId**. Without `toObjectId()` the lookup fails. That's why `ensureUserRecord` converts it.
- Localhost ports matter: JWKS is fetched from `${CLIENT_URL}/api/auth/jwks`; if the client isn't running, every protected request fails.

---

### Stage C — Core CRUD, validation & ownership

**Goal:** real data for doctors, appointments and reviews with safe APIs and a polished public UI.

**What was built (backend)**
- **Helpers:** `sendError`, `cleanText` (trim + max length), `escapeRegex` (safe search), `toObjectId`, `sameId`, `isValidEmail`, `isValidDateString` (rejects `2026-02-31`), `isValidTime` (`HH:MM` 24h), `dayNameFromDate` (UTC-based so timezone never changes the weekday), `parsePagination` (page ≥ 1, limit 1–50), `paginationResult`.
- **Public discovery:** `GET /api/doctors` supports `search` (name/specialization/hospital), `specialization`, `minFee`, `maxFee`, `sort` (`rating`, `fee_asc`, `fee_desc`, `experience`, `name`), `page`, `limit`. Only verified doctors are returned. `GET /api/doctors/specializations`, `/api/doctors/featured`, `/api/doctors/:id`, `/api/doctors/:id/availability?date=`, `/api/doctors/:id/reviews`, `/api/reviews/featured`, `GET /api/stats/public`.
  - **Route order matters:** `/api/doctors/me` is declared *before* `/api/doctors/:id`; otherwise Express treats `"me"` as an `:id` and returns "Invalid doctor id".
- **Doctor profile:** `GET/POST/PATCH/DELETE /api/doctors/me`, `PATCH /api/doctors/me/availability`, `GET /api/doctors/me/appointments`.
- **Appointments:** create (server validation of doctor, date not in the past, valid time slot for that weekday and doctor availability, slot free, reason length), list own with filters/sort/pagination, read one with ownership, edit own pending one, cancel own, delete own cancelled one, doctor/admin status transitions, admin list.
- **Reviews:** create only for own `completed` appointment (one per appointment), list own, edit/delete own, and a helper that recalculates the doctor's average `rating` and `reviewCount` after every change.
- **Notifications helper** `createNotification(userId, title, message, link, type)` used across routes.

**What was built (frontend)**
- Home page sections (`src/components/home/*`): `Hero`, `HowItWorks`, `Specializations`, `FeaturedDoctors`, `StatsBand`, `WhyMediBook`, `Testimonials`, `Faq`, `DoctorCta`, plus `DoctorIllustration`.
- Layout: `Navbar` (scroll-aware, session-aware, notification bell, theme toggle, mobile menu), `Footer`, `Logo`.
- UI primitives (`src/components/ui/Primitives.jsx`): `Avatar`, `Badge/StatusBadge`, `Skeleton`, `Spinner`, `EmptyState`, `ErrorState`, `Pagination`, `StarRating`, plus `Modal` (focus/ESC/backdrop) and `ToastProvider` (success/error/info toasts).
- `/doctors`: `DoctorsClient` reads `useSearchParams`, keeps filters in the URL (`router.replace`), debounced search, specialization/fee/sort controls, skeleton cards while loading, empty state with "clear filters", pagination.
- `/doctors/[id]`: `DoctorDetailsClient` shows profile, 14-day calendar of working days, availability per date, reviews with pagination and star distribution, "Book appointment" button.
- `/book/[doctorId]`: `BookingClient` — date picker for the next 14 available days, slots grid from `/availability` (booked slots disabled), reason textarea with counter and validation, summary card, submit → `POST /api/appointments`. After success: if status allows payment, it calls `POST /api/payments/checkout` and redirects to Stripe; otherwise sends the patient to their appointments.
- Helpers in `src/lib/format.js`: `formatCurrency`, `formatDate`, `formatDateTime`, `formatTime`, `formatRelativeDay`, `getDayName`, `getUpcomingDates`, `todayString` (client-side only).
- Client validation in `src/lib/validation.js` (email, password strength, required fields, etc.).

**Read:** `index.js` sections 7, 14–16, 19; `src/app/doctors/*`, `src/app/book/[doctorId]/*`, `src/components/ui/Primitives.jsx`, `src/lib/format.js`.

**Check:** `/doctors?specialization=Cardiologist&sort=fee_asc` in the browser; try booking the same slot twice from two browsers (second gets a 409). Use the API test list in Part 4.

**Common pitfalls**
- Pagination needs both `items` and `total` to render page buttons; every list endpoint uses `paginationResult`.
- When editing a pending appointment to a new time, exclude the appointment itself from the slot-conflict check.
- Don't compare ObjectIds with `===`; use `sameId`.

---

### Stage D — Booking safety & Stripe payments

**Goal:** no double bookings, real payment confirmation, receipts and refunds.

**What was built**
- **Double-booking guard:** besides checking for a conflict before inserting (good error message), the partial unique index is the final authority. If two requests race, MongoDB throws a duplicate-key error (code `11000`) and the API returns `409 "This time slot was just booked by someone else..."`.
- **Status flow:**
  - Appointment: `pending → approved → completed`, or `pending → declined`, or `pending/approved → cancelled`.
  - Payment: `pending → paid`, `pending → failed` (session expired), `paid → refunded` (admin refund).
  - Rules enforced on the server:
    - Only the patient who owns a pending appointment (or an admin) can change it.
    - A doctor can only act on their own appointments.
    - Approval requires `paymentStatus === "paid"`.
    - Completion requires the appointment date+time to be in the past.
    - Declining or cancelling sets `active: false` → the partial unique index no longer blocks the slot.
    - Cancelling does not move money automatically. If the appointment was already paid, the payment stays `paid`; the patient is told to contact support and the admin refunds it from the Payments page, which sets the payment to `refunded` and the appointment's `paymentStatus` to `refunded`.
- **Payments API:**
  - `POST /api/payments/checkout`: checks owner/status/amount, reuses an existing `pending` payment for the appointment, creates a new one otherwise, creates a Stripe Checkout Session (line item with doctor name, date/time, amount in cents), saves `sessionId`, returns `{ checkoutUrl, paymentId }`. `success_url` is `${CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`, `cancel_url` is `${CLIENT_URL}/payment/cancel?appointment_id=...`. Metadata values are strings.
  - `GET /api/payments/verify?session_id=`: retrieves the session from Stripe, finds the payment by `sessionId`, and if `payment_status === "paid"` calls `confirmPaymentFromStripeSession(session)` which marks payment `paid` (storing `paymentIntentId`) and appointment `paymentStatus: "paid"` **only once**.
  - `POST /api/payments/webhook`: raw body + signature verification; `checkout.session.completed` → same confirm helper; `checkout.session.expired` → pending payment becomes `failed`.
  - `GET /api/payments/my`, `GET /api/payments/:id/receipt` (owner/doctor/admin only), `POST /api/admin/payments/:id/refund`.
- **Frontend payment pages:**
  - `/payment/success`: reads `session_id`, calls verify, shows verifying state, then success summary with receipt link and "what happens next".
  - `/payment/cancel`: explains nothing was charged and links back to the appointment to retry.
  - `/payment/receipt/[id]`: printable receipt (print CSS hides navigation/buttons) with payment and appointment details; access enforced by the API.
  - Patient payments page lists payments with tabs, search, pagination and receipt links.

**Read:** `index.js` lines 123–191 (webhook), section 17 (Stripe helpers — `confirmPaymentFromStripeSession`), section 18 (payments API), section 24 (admin payments); `src/app/payment/*`; `src/app/dashboard/patient/payments/page.js`.

**Check:** book + pay with `4242 4242 4242 4242`; verify the appointment shows "Paid" and the doctor can now approve it. Try opening someone else's receipt id (403). As admin refund a seeded payment; the appointment payment status becomes `refunded`.

**Common pitfalls**
- Registering the webhook after `express.json()` breaks signature verification (the raw body is gone).
- Passing non-strings in Stripe `metadata` fails.
- Never mark an appointment paid based on the browser redirect alone.
- Some Stripe API versions reject parameters you'll find in older tutorials (e.g. `payment_method_types` on Checkout Sessions) — always read the error message.

---

### Stage E — Dashboards, statistics & admin tools

**Goal:** each role gets a dashboard powered by real MongoDB data, and admins can run the platform.

**What was built (backend stats)**
- `GET /api/stats/patient`: total appointments, upcoming, completed, pending, total spent, recent appointments.
- `GET /api/stats/doctor`: totals by status, earnings (paid completed/approved), rating, last 6 months of appointments via aggregation (`$group` by `$dateToString` month), pending review count.
- `GET /api/stats/admin`: total users/doctors/patients, verified & pending doctors, appointment counts, total revenue, recent payments, revenue by month, appointment status breakdown.
- All stats endpoints use the authenticated user's id from `req.user` — no client-supplied ids.

**What was built (admin APIs)**
- `GET /api/admin/users` (search, role, status, sort, pagination), `PATCH /api/admin/users/:id/role`, `PATCH /api/admin/users/:id/status`.
  - Guard rails: cannot change own role, cannot block yourself, cannot demote the last admin, invalid roles rejected.
  - Promoting a patient to doctor creates a **draft doctor profile** (`verificationStatus: "pending"`, empty specialization) so the doctor dashboard has something to edit and the admin verification checklist has something to verify.
  - Demoting a doctor sets their profile `verificationStatus: "suspended"` (hidden from the public) instead of deleting data.
  - Blocking deletes the user's sessions and sends a notification.
- `GET /api/admin/doctors` (status filter/search/pagination), `PATCH /api/admin/doctors/:id/verify`, `DELETE /api/admin/doctors/:id`.
  - Verifying requires a complete profile: specialization, hospital/clinic, at least one available day, at least one available slot, plus valid fee/experience. Otherwise `400` with a clear message.
- `GET /api/admin/appointments` (status + paymentStatus + search + sort + pagination).
- `GET /api/admin/payments` (status + search + sort + pagination + `totals` grouped by status), `POST /api/admin/payments/:id/refund`.
- Bonus: `POST /api/uploads/image` (multipart-free JSON `{ image: "data:image/...;base64,..." }` proxied to ImgBB with `IMGBB_API_KEY`), `GET /api/notifications`, `PATCH /api/notifications/read-all`.
- **Registration photo flow**: `register/page.js` previews the chosen photo locally (JPG/PNG/WebP, max 2 MB), creates the account with Better Auth, uploads the data URL to `/api/uploads/image` using the new session's JWT, and sends the returned `https://` URL with `{ requestedRole, image }` to `/api/users/sync`. If ImgBB fails, the account is still created and a toast explains that the optional photo was skipped.

**What was built (frontend dashboards)**
- `DashboardShell`: sidebar (role-specific links), top bar with notifications + theme toggle + profile, mobile drawer, session check that redirects blocked users to `/blocked`.
- Shared `Widgets.jsx`: `PageHeader`, `StatCard`, `Panel`, custom `BarChart` and `DonutChart` (pure CSS/SVG-free using theme variables), `FilterChip`, `CardSkeleton`.
- **Patient dashboard** (`/dashboard/patient` + `appointments`, `payments`, `reviews`): stats cards, next appointment card, list with tabs, cancel/edit/delete, pay now, write/edit/delete reviews via `ReviewModal`.
- **Doctor dashboard** (`/dashboard/doctor` + `appointments`, `availability`, `profile`): stats + monthly chart, verification banner, appointment table with contextual actions (Approve only for pending+paid, Decline, Complete only for past approved, mailto link, payment hints), availability editor, profile form with image upload preview, public-profile link.
- **Admin dashboard** (`/dashboard/admin` + `users`, `doctors`, `appointments`, `payments`): 6 stat cards, revenue bar chart, status donut, recent payments, pending-verification CTA; user management with role modal (`ROLE_CHOICES` explaining what each role can do) and block confirm; doctor verification with a **missing-fields checklist** that disables Verify until the profile is complete; appointment filters and actions; payments with totals cards, tabs, search, receipts and refund confirm (explaining the seeded-demo behavior).
- Shared `ConfirmDialog` (built on `Modal`) for destructive actions; every mutation refreshes data with `reload({ silent: true })` and shows a toast.

**Read:** `index.js` sections 20–26; `src/components/dashboard/*`; all folders under `src/app/dashboard/`.

**Check:** each demo account sees a different sidebar and real numbers; admin cannot change own role; promoting a user to doctor then opening admin → Doctors shows an incomplete profile with a red checklist; after completing the profile (as that user) Verify becomes enabled.

---

### Stage F — UI polish, testing, docs & deployment

**Goal:** make it feel like a premium product, verify everything, document and ship.

**What was built**
- **Design system** in `src/app/globals.css`:
  - Brand palette: `#CC8C05`, `#ECA611`, `#FDCB23`, `#FFF36A`, `#FFFEAF`, `#FFFBD6`.
  - CSS variables `--bg`, `--surface`, `--text`, `--muted`, `--border`, `--gold` switch between light and dark under `.dark`. Tailwind utilities like `bg-bg`, `text-text`, `border-border`, `bg-gold` map to these tokens, so every component is theme-aware automatically.
  - Components: `.btn` variants (`btn-primary`, `btn-ghost`, `btn-outline`, `btn-danger`), `.card`, `.input`, `.select`, `.badge`, `.skeleton`, `.container-page`, `print-hidden` print rules.
- **Dark/light mode without flash**: `ThemeProvider` stores the choice in `localStorage`; an inline script in the root layout applies `dark` before React loads; `ThemeToggle` switches live.
- **Responsive layouts**: mobile nav drawer, stacking grids, horizontally scrollable tables where necessary.
- **States**: skeletons, empty states with helpful next steps, error states with Retry, disabled buttons while submitting, toasts.
- **Route-level Next 16 requirements**: Suspense wrappers for URL-reading client pages, no `new Date()` during prerender, metadata exported from server `page.js` files.
- **Lint config** (`eslint.config.mjs`): four React Compiler rules downgraded to warnings with an explanatory comment. Result: `0 errors, 22 warnings`.
- **Production build** (`npm run build`): passes; 27 routes listed as static (`○`), partial prerender (`◐`) or dynamic (`ƒ`).
- **Verification**: a 93-assertion API test script (kept outside the repo, run against the live local servers) exercised every route and permission rule; a cleanup script removed the test's temporary users/appointments; seed data was regenerated for a clean demo state.
- **Docs**: root `README.md` (overview, API, env, deployment), server `README.md`, client `README.md`, `LEARNING_GUIDE.md` (this file), `.env.example` files.
- **Git hygiene**: `.gitignore` excludes secrets and build output; meaningful commits per feature area.

---

## Part 4 — Testing & verification

### What was verified (and how)

| Check | Command / method | Result |
| --- | --- | --- |
| API end-to-end | Node script calling the live Express API + Better Auth (93 assertions) | ✅ 93 passed, 0 failed |
| Lint | `npm run lint` in client | ✅ 0 errors, 22 warnings (intentional) |
| Production build | `npm run build` in client | ✅ success, 27 routes |
| Dashboard segments (instant navigation) | Signed-in GET on all 14 dashboard URLs while reading `next dev` output | ✅ all 200, zero `instant-unrendered-segment` warnings after the `instant = false` wrappers |
| Registration photo endpoint | `POST /api/uploads/image` with a QA user | ⚠️ Auth + validation pass (bad image → 400); ImgBB itself replied `502` / `code 103` ("You have been forbidden to use this website") for the current key/network, so live upload needs an ImgBB key ImgBB accepts |
| Public pages | HTTP GET while dev server runs | `/`, `/doctors`, `/doctors/:id`, `/login`, `/register`, `/blocked`, `/payment/cancel` → 200 |
| Protected pages | HTTP GET while signed out | `/dashboard*`, `/book/*`, `/payment/success`, `/payment/receipt/*` → 307 to `/login?next=...` |
| Seed | `npm run seed` | 8 doctors, 3 patients, 31 appointments, 27 payments, 24 reviews |

### The 93 API assertions covered
- **Health & public:** health JSON, public stats, doctor listing defaults, search, specialization filter, fee filter, sorting, pagination (`page`, `limit`, `totalPages`), invalid query handling, specializations list, featured doctors, doctor detail (404 for unknown/invalid id), availability (valid date, past/invalid date, non-working day), reviews listing, featured reviews.
- **Users:** `/api/users/sync` role assignment, `/api/users/me`, profile update validation, unauthenticated requests → 401.
- **Appointments:** creation validation (missing fields, past date, wrong weekday, time not in doctor's slots, too-short reason), successful creation, double-booking → 409, editing own pending appointment, editing someone else's → 403, cancelling, permission checks on reading.
- **Payments:** creating a Checkout Session, reusing the pending payment for the same appointment, verifying a fake session fails safely, checkout on someone else's appointment → 403, webhook without secret → 503, payment not marked paid until verified.
- **Doctor workflow:** stats, pending list, other doctor cannot approve (403), approve paid appointment, cannot approve unpaid (400), cannot complete future (400), decline releases slot (`active: false`), slot can be re-booked, complete past approved appointment.
- **Reviews:** create only after completion, duplicate → 409, edit, delete restores doctor rating.
- **Admin:** stats, users list/search, cannot change own role, cannot block self, promoting a patient to doctor creates an incomplete draft profile, verifying incomplete profile → 400, completing profile then verify → 200 and publicly visible, reject, suspend, block/unblock effects, appointments list and status transitions, payments list + totals, refund of seeded payment updates appointment payment status, receipt ownership (403 for unrelated user), patient cancel/delete rules.

### Manual test script (10 minutes)

1. `cd MediBook-Client/medibook-client && npm run dev` (terminal 1)
2. `cd MediBook-Server && npm run seed && npm run dev` (terminal 2)
3. Open `http://localhost:3000`, toggle dark mode, reload — theme persists with no flash.
4. Register a new patient account (optionally add a profile photo) → you land on the patient dashboard with empty states. Book an appointment.
5. Pay with `4242 4242 4242 4242`. Land on success page; receipt opens; print preview looks clean.
6. Sign in as the doctor → approve the paid appointment.
7. Sign in as the patient → cancel another appointment, review a completed visit.
8. Sign in as admin → verify a pending doctor, change a user's role, block and unblock a patient (that patient's API calls get 403 while blocked), refund a payment.
9. Try visiting `/dashboard/admin/users` while signed out → redirected to login, and after login as a patient you stay on your own dashboard because the admin API rejects you with 403.

### What the seed does (and how to reset)
`npm run seed` first creates the demo accounts through Better Auth's sign-up endpoint (existing accounts are kept), upserts their roles and doctor profiles, then deletes only documents that were marked `seeded: true` in `appointments`, `payments`, `reviews` and `notifications` and generates fresh demo activity. Accounts you registered yourself and their appointments are **not** removed. To get a completely clean database, drop the `MediBook` database in Atlas (or delete its collections) and run `npm run seed` again with the client running. After re-seeding, existing sessions are still valid, but it is simplest to sign in again.

---

## Part 5 — Interview questions & answers

**1. What problem does MediBook solve and who are its users?**
It digitises clinic appointment booking. Patients search doctors, see real availability, book and pay online; doctors manage requests and schedules; admins verify doctors, manage users and oversee payments.

**2. Walk me through the architecture.**
Two Node apps and one MongoDB database. Next.js 16 serves the UI and hosts Better Auth (sessions, OAuth, JWT issuing, JWKS). Express 5 exposes a REST API, verifies JWTs with `jose` against Better Auth's JWKS, enforces roles and ownership, talks to MongoDB with the native driver, and integrates Stripe (Checkout, webhook, refunds). Stripe calls our webhook directly.

**3. Why keep Better Auth and verify JWTs in Express instead of sharing a session cookie?**
The task required JWT-protected Express routes alongside Better Auth. Using JWKS means Express doesn't need Better Auth's secret or session database code; it only trusts tokens signed by the issuer it knows. It also mirrors how third-party identity providers work.

**4. Why does Express read the role from the database instead of trusting the JWT role?**
Tokens live until they expire, so a role change or block in the JWT would be stale. Reading `role` and `status` from the user document on every request makes admin actions immediate. The JWT is only used to prove identity (`sub`).

**5. Where is the JWT stored and why?**
Only in memory, fetched per request via `authClient.token()`. The persistent credential is Better Auth's httpOnly session cookie, which JavaScript cannot read. This reduces the damage of XSS.

**6. How do you prevent double booking?**
Two layers: a pre-check for a friendly 409, and — the real guarantee — a partial unique index on `{ doctorId, date, time }` where `active: true`. If two inserts race, MongoDB rejects the second with duplicate key error 11000, which we translate to 409. Cancelling or declining sets `active: false`, which removes the slot from the index so it can be booked again.

**7. Why a partial index instead of a normal unique index?**
A normal unique index would keep blocking a slot even after the appointment was cancelled. The partial filter (`active: true`) only enforces uniqueness for live appointments.

**8. How do you stop patient A from reading or editing patient B's appointment?**
Every single-record route loads the appointment and compares `appointment.patientId` with `req.user.id` using `sameId()`; mismatches return 403 (or 404). Doctor routes also compare `doctorUserId`. The UI hiding a button is never the protection — the API is.

**9. Explain the payment flow end to end.**
Booking creates an appointment with `paymentStatus: "pending"`. "Pay now" calls `POST /api/payments/checkout`, which creates/reuses a pending payment and a Stripe Checkout Session and returns its URL. After paying on Stripe, the browser returns to `/payment/success?session_id=...`; that page calls the server's `/api/payments/verify`, which retrieves the session from Stripe and, if `payment_status === "paid"`, marks payment and appointment paid. Independently, Stripe sends a signed `checkout.session.completed` webhook that runs the same idempotent confirm function, so payment is confirmed even if the user closes the tab.

**10. Why isn't the success redirect enough to mark an appointment paid?**
Because the URL is user-controlled; anyone could open it with a fake `session_id`. Only Stripe can confirm a session is paid, so the server always asks Stripe.

**11. How is the webhook secured?**
Stripe signs the raw request body. We register the webhook route with `express.raw` before `express.json` and call `stripe.webhooks.constructEvent(rawBody, signature, STRIPE_WEBHOOK_SECRET)`. Invalid signatures return 400. Without a webhook secret the endpoint returns 503 instead of accepting unverified events.

**12. What makes the payment confirmation idempotent and trustworthy?**
`confirmPaymentFromStripeSession` does two things. First it checks the session against our own record: if the amount (`amount_total`) or currency differs from the payment document, it marks the payment `failed` and stops. Second, the paid update uses a conditional filter `{ _id, status: { $ne: "paid" } }` and an early return when the payment is already `paid`, so calling it twice (verify + webhook) yields the same final state without double-counting.

**13. How does the doctor approval workflow work?**
Doctor can approve only their own appointment, only when `status === "pending"` and `paymentStatus === "paid"`, transitioning to `approved`. Completion is allowed from `approved` only after the appointment date+time has passed. Declining sets `declined` and releases the slot.

**14. What happens to money if a patient cancels a paid appointment?**
Cancellation marks the appointment `cancelled` and releases the slot (`active: false`), but it does not automatically touch the payment. The patient sees a message to contact support, and an admin opens Payments and clicks Refund. For real payments that calls Stripe's refund API; for seeded demo payments it only updates MongoDB. Either way the payment becomes `refunded` and the appointment's `paymentStatus` becomes `refunded`, and the patient is notified.

**15. How are dashboard statistics computed?**
On the server with MongoDB aggregation pipelines scoped to the authenticated user (for patient/doctor) or platform-wide (admin): counts per status, sums of paid amounts, and monthly buckets using `$dateToString`. No client-supplied user ids are trusted and no numbers are hard-coded.

**16. How do search, filter, sort and pagination work?**
Query parameters are parsed and validated on the server: `search` is escaped (`escapeRegex`) and matched case-insensitively with `$or` across fields; filters add `$match` conditions; `sort` maps a small allow-list of values to sort objects; `page`/`limit` become `skip`/`limit` (limit capped at 50). Responses include `items`, `total`, `page`, `limit`, `totalPages`. On the client, the filters live in the URL so refresh/share keeps state.

**17. What is the difference between client-side and server-side validation here, with an example?**
Client validation gives instant feedback (e.g. the booking form disables the button until a date, slot and reason are provided). Server validation is the real gate: `POST /api/appointments` re-checks the doctor exists and is verified, the date is valid and not in the past, the weekday is in the doctor's `availableDays`, the time is one of their slots, the slot is free, and the reason is within length limits. Someone using Postman cannot bypass it.

**18. How do you handle ObjectIds and comparisons?**
JSON sends ObjectIds as strings; the client compares strings. On the server, route params and JWT `sub` are converted with `toObjectId()` before querying `_id`; ownership checks use `sameId(a, b)` (`String(a) === String(b)`) because two ObjectId instances with the same value are not `===`. A real bug this prevented: `ensureUserRecord` first failed because JWT `sub` was a string but `user._id` was an ObjectId.

**19. What is `src/proxy.js` and how does the `next` redirect work?**
It's Next.js 16's middleware (renamed "proxy"). It checks that the Better Auth session cookie is present on protected paths; without it, it redirects to `/login?next=<path+query>`. After a successful login the page navigates to `next` if it is a safe internal path (starts with `/`, not `//`), otherwise `/dashboard`. It only reads the cookie (no database access) so it works in Vercel's serverless proxy handler; stale or forged cookies are rejected by the API (401) and the dashboard shell then redirects to `/login`. It's a UX convenience; Express still enforces auth on every API call.

**20. Why are some pages split into `page.js` (server) and `*Client.jsx`?**
With `cacheComponents: true`, Next 16 requires Client Components that read URL data (`useParams`, `useSearchParams`) to be inside `<Suspense>`. The Server Component `page.js` provides the Suspense boundary, a skeleton fallback and static `metadata`; the Client Component holds the hooks, fetching and interactivity.

**21. What is `cacheComponents` and what problems did it cause?**
Next 16's model where pages are prerendered into a static shell and runtime data streams in. It flagged `new Date()` during prerender in the footer (fixed by removing the dynamic year) and `useParams()` outside Suspense (fixed with the Suspense-wrapper pattern). It also lets us mix static shells with client-rendered dynamic parts.

**22. How does dark mode work without a flash of the wrong theme?**
A small inline script in `layout.js` runs before first paint, reads `localStorage.theme` (falling back to system preference) and adds/removes the `dark` class on `<html>`. CSS variables in `globals.css` respond to `.dark`, so colors are correct from the first frame. `ThemeProvider` keeps React state in sync for the toggle.

**23. How does the admin role/block management work safely?**
Role changes validate the new role against an allow-list, forbid changing your own role, and refuse to demote the last admin (counting admins first). Blocking forbids blocking yourself, sets `status: "blocked"`, deletes the target's sessions, and notifies them. Every request thereafter fails in `verifyToken` with 403. Promoting to doctor creates a draft doctor profile; demoting hides (suspends) the profile rather than deleting historical data.

**24. What indexes exist and why?**
`user.email` unique; `doctors.userId` unique; `doctors.verificationStatus`/`specialization` for discovery; `appointments` partial unique slot index plus `{ patientId, createdAt }`, `{ doctorUserId, createdAt }` for listings; `payments.sessionId` unique sparse for webhook/verify lookups; `reviews.appointmentId` unique (one review per appointment) and `doctorId`; `notifications { userId, createdAt }`. They make common lookups fast and encode important invariants.

**25. Why did you seed users through Better Auth instead of inserting them into MongoDB?**
Passwords must be hashed exactly as Better Auth expects. Signing up through the real endpoint guarantees demo accounts can log in with the password `MediBook@123`; then we update roles/profiles directly. Also, the seed has to send an `Origin` header so Better Auth's trusted-origin check accepts it.

**26. What were the hardest bugs and what did you learn?**
- ObjectId vs string mismatches (JWT `sub`, admin route params, seeded ids) → always convert input ids and compare with `sameId`.
- Route ordering: `/api/doctors/me` was shadowed by `/api/doctors/:id` → declare specific routes before parameterised ones.
- Stripe metadata must contain strings; newer Stripe API rejects `payment_method_types` on Checkout Sessions → read the exact Stripe error.
- Next 16 build only surfaced each prerender issue one at a time (footer date, then `useParams` pages) → fix, rebuild, repeat.
- Two stale dev servers on the same port served old code during testing → make sure only one process listens on the API port.

**27. How would you test this in a team setting?**
Unit tests for pure helpers (`isValidDateString`, `sameId`, fee calculation), integration tests with `supertest` + an in-memory/test MongoDB replica set for booking races, mocked Stripe client for payment logic (plus Stripe test clocks), and Playwright E2E for the book → pay → approve → review journey. In this project we used a comprehensive live API assertion script (93 checks) plus lint, production build and manual walkthroughs.

**28. How would you scale or improve it?**
Redis-backed rate limiting, refresh-token rotation, request-schema validation library (Zod/Joi), pagination cursors for huge collections, caching public doctor lists, real-time notifications via WebSockets, email/SMS reminders (queue + cron), doctor calendar sync, Stripe Customer Portal and saved cards, observability (structured logs, tracing), and automated CI (GitHub Actions running lint/build/tests).

---

## Part 6 — Requirements checklist

| Requirement | Where it is implemented |
| --- | --- |
| Three roles with their own dashboards | `src/app/dashboard/{patient,doctor,admin}` + `DashboardShell.jsx`; role-based API middleware in `index.js` |
| Dashboards show real MongoDB stats | `GET /api/stats/patient`, `/api/stats/doctor`, `/api/stats/admin` with aggregation pipelines |
| Admin views users, changes roles, blocks/unblocks | `/dashboard/admin/users`, `GET/PATCH /api/admin/users*` |
| Keep Better Auth (email/password + Google + JWT) | `src/lib/auth.js`, `src/lib/auth-client.js`, `src/app/api/auth/[...all]/route.js`, login/register pages, `GoogleButton.jsx` |
| Express independently verifies JWT with JWKS | `createRemoteJWKSet` + `jwtVerify` in `index.js` |
| Role middleware | `verifyRole`, `verifyAdmin`, `verifyDoctor`, `verifyPatient` |
| Secrets only in env | `.env` files git-ignored, `.env.example` templates, no hard-coded keys |
| Frontend route protection with redirect back | `src/proxy.js` + `?next=` handling in `/login` |
| Token storage explained | `get-token-client.js` comments, README, this guide §2.4/§B |
| CRUD on ≥ 2 collections with ownership checks | Doctors, appointments, reviews (plus admin users/payments/notifications); ownership checks with `sameId` throughout `index.js` |
| Server-side search/filter/sort/pagination | `GET /api/doctors`, `/api/appointments/my`, `/api/doctors/me/appointments`, `/api/reviews/my`, `/api/payments/my`, `/api/admin/*`; UI controls in each listing page |
| Validation on client and server | `src/lib/validation.js` + form checks; server helpers and per-route validation |
| Booking flow with no double booking | `POST /api/appointments` + partial unique index `unique_active_slot` |
| Status flows | Appointment `pending/approved/declined/completed/cancelled`; payment `pending/paid/failed/refunded` |
| Stripe Checkout with test key + server/webhook verification | `POST /api/payments/checkout`, `GET /api/payments/verify`, `POST /api/payments/webhook` (raw body + signature), success/cancel pages |
| Patient history | `/dashboard/patient/appointments` (upcoming/past tabs, all statuses), `/dashboard/patient/payments` |
| Admin sees all payments + refunds | `/dashboard/admin/payments`, `GET /api/admin/payments`, `POST /api/admin/payments/:id/refund` |
| Premium gold/ivory palette, gradients, dark/light | `globals.css` tokens with `#CC8C05 #ECA611 #FDCB23 #FFF36A #FFFEAF #FFFBD6`, `ThemeProvider`, `ThemeToggle`, inline no-flash script in `layout.js` |
| Responsive, loading/empty/error states | `Primitives.jsx`, `Widgets.jsx`, every page implements skeleton/empty/error |
| Real functional buttons, Lucide icons, charts | `lucide-react` throughout; `BarChart` / `DonutChart` in `Widgets.jsx` |
| JavaScript only, simple commented code | All `.js/.jsx`; numbered sections in `index.js` |
| Backend endpoints in root `index.js` | `MediBook-Server/index.js` |
| Native MongoDB driver, Express 5 | `mongodb` ^8, `express` ^5.3 in server `package.json` |
| Next.js 16 App Router, Tailwind v4, `cacheComponents: true` | `next` 16.5.3, `tailwindcss` 4.3.3 + `@tailwindcss/turbopack`, `next.config.mjs` |
| Documentation | Root/Server/Client `README.md`, this `LEARNING_GUIDE.md`, `.env.example` files |
| Meaningful git history | Separate commits per feature area in the client and server repositories |
| Demo data | `MediBook-Server/seed.js` → 8 doctors, 3 patients, 31 appointments, 27 payments, 24 reviews, notifications |

---

*Happy learning — and happy interviewing!*
