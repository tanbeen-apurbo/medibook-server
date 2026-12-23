// ============================================================
// MediBook API — Express + MongoDB native driver + Better Auth JWT
// ------------------------------------------------------------
// Every API endpoint lives in this single file on purpose.
// Read it from top to bottom:
//   1. imports          2. environment       3. MongoDB
//   4. Express setup    5. middleware        6. helpers
//   7. auth/user APIs   8. doctor APIs       9. appointment APIs
//  10. payment APIs    11. review APIs      12. admin APIs
//  13. upload APIs     14. notifications    15. server start
// ============================================================

// ============================================================
// 1. IMPORT DEPENDENCIES
// ============================================================

import express from "express";
import "dotenv/config";
import cors from "cors";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { MongoClient, ObjectId } from "mongodb";
import Stripe from "stripe";

// ============================================================
// 2. LOAD ENVIRONMENT VARIABLES
// ------------------------------------------------------------
// Secrets are read from .env. They are NEVER sent to the browser.
// ============================================================

const PORT = Number(process.env.PORT) || 5000;
const CLIENT_URL = process.env.CLIENT_URL || "http://localhost:3000";
const MONGODB_URI = process.env.MONGODB_URI;
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "")
  .split(",")
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);

// Stripe is optional in development. If no key is configured, payment
// endpoints answer with a clear 503 instead of crashing the server.
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

const allowedOrigins = CLIENT_URL.split(",")
  .map((url) => url.trim().replace(/\/+$/, ""))
  .filter(Boolean);

// The public origin of the frontend app (first entry of CLIENT_URL).
// Used to build Stripe redirect URLs and to fetch Better Auth's JWKS.
const APP_URL = allowedOrigins[0] || "http://localhost:3000";

// ============================================================
// 3. INITIALIZE MONGODB CLIENT
// ============================================================

const client = new MongoClient(MONGODB_URI);

// `db` is filled in after the connection succeeds. Every route uses it.
let db;

// ============================================================
// 4. CONNECT TO MONGODB (server starts only after this succeeds)
// ============================================================

async function connectToMongoDB() {
  await client.connect();
  db = client.db("MediBook");
  console.log("✅ Connected to MongoDB database: MediBook");
  await createIndexes();
}

// Indexes make searches fast and protect important business rules.
// The most important one is the unique index on doctor + date + time.
async function createIndexes() {
  await db.collection("user").createIndex({ email: 1 }, { unique: true });
  await db.collection("user").createIndex({ role: 1 });

  await db.collection("doctors").createIndex({ userId: 1 }, { unique: true });
  await db.collection("doctors").createIndex({ specialization: 1 });
  await db.collection("doctors").createIndex({ verificationStatus: 1 });

  await db.collection("appointments").createIndex({
    patientId: 1,
    createdAt: -1,
  });
  await db.collection("appointments").createIndex({
    doctorUserId: 1,
    createdAt: -1,
  });

  // PARTIAL UNIQUE INDEX — this is our database-level double-booking guard.
  // Only documents with active:true are included, so a cancelled slot can be
  // booked again while two active bookings for the same slot are impossible.
  await db.collection("appointments").createIndex(
    { doctorId: 1, date: 1, time: 1 },
    {
      unique: true,
      partialFilterExpression: { active: true },
      name: "unique_active_slot",
    },
  );

  await db
    .collection("payments")
    .createIndex({ sessionId: 1 }, { unique: true, sparse: true });
  await db.collection("payments").createIndex({ patientId: 1 });
  await db.collection("payments").createIndex({ status: 1 });

  await db
    .collection("reviews")
    .createIndex({ appointmentId: 1 }, { unique: true });
  await db.collection("reviews").createIndex({ doctorId: 1 });

  await db.collection("notifications").createIndex({
    userId: 1,
    createdAt: -1,
  });

  console.log("✅ Database indexes are ready");
}

// ============================================================
// 5. INITIALIZE EXPRESS
// ============================================================

const app = express();

// Do not advertise the framework in response headers.
app.disable("x-powered-by");

// ============================================================
// 6. CORS + BODY PARSING
// ------------------------------------------------------------
// The Stripe webhook MUST be registered BEFORE express.json().
// Stripe signs the raw request body, so we keep it as a Buffer.
// ============================================================

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
  }),
);

// ============================================================
// STRIPE WEBHOOK (raw body, registered before JSON parser)
// ============================================================

app.post(
  "/api/payments/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
      console.warn(
        "⚠️ Stripe webhook received but Stripe is not fully configured.",
      );
      return res.status(503).json({ message: "Stripe is not configured." });
    }

    const signature = req.headers["stripe-signature"];

    let event;

    try {
      // This line proves the request really came from Stripe.
      event = stripe.webhooks.constructEvent(
        req.body,
        signature,
        process.env.STRIPE_WEBHOOK_SECRET,
      );
    } catch (error) {
      console.error("❌ Invalid Stripe webhook signature:", error.message);
      return res.status(400).json({ message: "Invalid webhook signature." });
    }

    try {
      if (
        event.type === "checkout.session.completed" ||
        event.type === "checkout.session.async_payment_succeeded"
      ) {
        const session = event.data.object;
        // Delayed payment methods can complete the session while still
        // unpaid. Only a session Stripe reports as paid may confirm an
        // appointment — otherwise we wait for async_payment_succeeded.
        if (session.payment_status === "paid") {
          await confirmPaymentFromStripeSession(session);
        }
      }

      if (event.type === "checkout.session.expired") {
        const session = event.data.object;
        await db
          .collection("payments")
          .updateOne(
            { sessionId: session.id, status: "pending" },
            { $set: { status: "failed", updatedAt: new Date() } },
          );
      }

      // Always answer 200 so Stripe does not retry an event we handled.
      return res.json({ received: true });
    } catch (error) {
      console.error("❌ Webhook handling error:", error);
      // 500 tells Stripe to retry later.
      return res.status(500).json({ message: "Webhook handling failed." });
    }
  },
);

app.use(express.json({ limit: "5mb" }));

// ============================================================
// 7. SMALL HELPER FUNCTIONS
// ------------------------------------------------------------
// These helpers keep the route handlers short and consistent.
// ============================================================

function sendError(res, status, message) {
  return res.status(status).json({ message });
}

function cleanText(value, maxLength = 2000) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

// Profile photos are public https links (for example the URL returned by
// ImgBB). Reject data:, javascript: and any non-https value.
function cleanImageUrl(value) {
  const url = cleanText(value, 500);
  return /^https:\/\/[^\s]+$/i.test(url) ? url : "";
}

// Public doctor listings/profiles never need the doctor's contact email or
// internal user id. Keeping them out of public responses avoids leaking them.
function publicDoctor(doctor) {
  if (!doctor) return doctor;
  const { email, userId, ...safe } = doctor;
  return safe;
}

// Public reviews never expose account ids of the patient or the doctor.
function publicReview(review) {
  if (!review) return review;
  const { patientId, patientEmail, doctorUserId, ...safe } = review;
  return safe;
}

// Shared list of valid clinic days for doctor profiles and availability.
const VALID_DAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toObjectId(value) {
  if (!value || !ObjectId.isValid(value)) return null;
  return new ObjectId(value);
}

// Two ObjectId objects are never `===` each other, even when they hold the
// same id (every database read creates a new object). Compare ids as strings.
function sameId(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return String(a) === String(b);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isValidDateString(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isValidTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function todayString() {
  return new Date().toISOString().slice(0, 10);
}

// "2026-05-14" -> "Thursday". We use UTC so the answer never changes
// because of the server's timezone.
function dayNameFromDate(dateString) {
  const days = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ];
  return days[new Date(`${dateString}T00:00:00Z`).getUTCDay()];
}

function parsePagination(query, defaultLimit = 9) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(
    50,
    Math.max(1, Number.parseInt(query.limit, 10) || defaultLimit),
  );
  return { page, limit, skip: (page - 1) * limit };
}

function paginationResult(items, total, page, limit) {
  return {
    items,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

// Returns the last 6 months as [{ key: "2026-05", label: "May" }]
function lastSixMonths() {
  const months = [];
  const now = new Date();
  for (let i = 5; i >= 0; i -= 1) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    const label = date.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    months.push({ key, label });
  }
  return months;
}

// ============================================================
// 8. AUTH MIDDLEWARE
// ------------------------------------------------------------
// verifyToken:
//   1. Reads the "Authorization: Bearer <jwt>" header.
//   2. Verifies the JWT using Better Auth's public JWKS endpoint.
//   3. Loads the user from MongoDB (so role changes and blocks apply
//      immediately — we never trust the role inside the token).
//   4. Stores the fresh user in req.user and calls next().
// ============================================================

const JWKS = createRemoteJWKSet(new URL(`${APP_URL}/api/auth/jwks`));

// Make sure the user document has the fields our app needs.
// Better Auth creates the document; Express adds role/status.
async function ensureUserRecord(payload) {
  const users = db.collection("user");
  const rawUserId = cleanText(payload.sub || payload.id || "", 100);

  if (!rawUserId) return null;

  // Better Auth stores `_id` as a MongoDB ObjectId, while the JWT carries
  // the same id as a plain string. Convert it back so the lookup matches.
  const userId = toObjectId(rawUserId) || rawUserId;

  const email = cleanText(payload.email, 200).toLowerCase();
  const isAdminEmail = ADMIN_EMAILS.includes(email);

  let user = await users.findOne({ _id: userId });

  if (!user) {
    // Fallback: Better Auth normally creates this document during sign-up.
    // Creating it here keeps the API usable if the document is missing.
    user = {
      _id: userId,
      name: cleanText(payload.name, 120) || "MediBook user",
      email,
      emailVerified: Boolean(payload.emailVerified),
      image: cleanImageUrl(payload.image) || null,
      role: isAdminEmail ? "admin" : null,
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await users.insertOne(user);
    return user;
  }

  const update = {};

  if (isAdminEmail && user.role !== "admin") update.role = "admin";
  if (!user.status) update.status = "active";
  if (!user.email && email) update.email = email;

  if (Object.keys(update).length > 0) {
    update.updatedAt = new Date();
    await users.updateOne({ _id: userId }, { $set: update });
    user = { ...user, ...update };
  }

  return user;
}

const verifyToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || "";

    if (!authHeader.startsWith("Bearer ")) {
      return sendError(res, 401, "Please sign in to continue.");
    }

    const token = authHeader.slice(7).trim();

    if (!token) {
      return sendError(res, 401, "Please sign in to continue.");
    }

    let payload;

    try {
      // Also require the issuer and audience that Better Auth signs into
      // its tokens, so a JWT minted for another origin is never accepted.
      const verified = await jwtVerify(token, JWKS, {
        issuer: allowedOrigins,
        audience: allowedOrigins,
      });
      payload = verified.payload;
    } catch {
      // Expired or invalid token. We do not expose the internal reason.
      return sendError(res, 401, "Your session has expired. Please sign in again.");
    }

    const user = await ensureUserRecord(payload);

    if (!user) {
      return sendError(res, 401, "User account not found.");
    }

    if (user.status === "blocked") {
      return sendError(
        res,
        403,
        "Your account has been blocked. Please contact support.",
      );
    }

    // This is the only user information the rest of the API trusts.
    req.user = {
      id: user._id,
      name: user.name,
      email: user.email,
      image: user.image || null,
      role: user.role || "patient",
      status: user.status || "active",
    };

    return next();
  } catch (error) {
    console.error("verifyToken error:", error);
    return sendError(res, 401, "Authentication failed. Please sign in again.");
  }
};

// ============================================================
// 9. ROLE MIDDLEWARE
// ------------------------------------------------------------
// verifyRole("admin") returns a middleware that only lets admins pass.
// A valid JWT is not enough — the role must match too.
// ============================================================

const verifyRole = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return sendError(res, 401, "Please sign in to continue.");
    }

    if (!allowedRoles.includes(req.user.role)) {
      return sendError(
        res,
        403,
        "You do not have permission to perform this action.",
      );
    }

    return next();
  };
};

const verifyAdmin = verifyRole("admin");
const verifyDoctor = verifyRole("doctor");
const verifyPatient = verifyRole("patient");

// ============================================================
// 10. NOTIFICATION HELPER
// ============================================================

async function createNotification(userId, title, message, link = null, type = "info") {
  if (!userId) return;
  try {
    await db.collection("notifications").insertOne({
      userId,
      title,
      message,
      link,
      type,
      read: false,
      createdAt: new Date(),
    });
  } catch (error) {
    // Notifications must never break the main action.
    console.error("Notification error:", error.message);
  }
}

// ============================================================
// 11. HEALTH CHECK
// ============================================================

app.get("/", (req, res) => {
  res.send("MediBook API is running.");
});

app.get("/api/health", async (req, res) => {
  try {
    await db.command({ ping: 1 });
    return res.json({
      status: "ok",
      database: "connected",
      stripe: stripe ? "configured" : "not configured",
      time: new Date().toISOString(),
    });
  } catch {
    return res.status(503).json({ status: "error", database: "disconnected" });
  }
});

// ============================================================
// 12. USER / AUTH SYNC APIs
// ============================================================

// Called right after login/registration by the frontend.
// It creates the app profile and applies the requested role once.
app.post("/api/users/sync", verifyToken, async (req, res) => {
  try {
    const users = db.collection("user");
    const user = await users.findOne({ _id: req.user.id });

    if (!user) return sendError(res, 404, "User not found.");

    const requestedRole = cleanText(req.body?.requestedRole, 20).toLowerCase();
    const update = { updatedAt: new Date() };

    // A role is chosen only once. After that, only an admin can change it.
    // Accounts without a role yet (for example Google sign-ups) default to
    // patient so the stored role always matches what the API reports.
    if (!user.role) {
      update.role = ["patient", "doctor"].includes(requestedRole)
        ? requestedRole
        : "patient";
    }

    if (!user.status) update.status = "active";

    // Optional profile photo uploaded to ImgBB during registration.
    const image = cleanImageUrl(req.body?.image);
    if (image) update.image = image;

    await users.updateOne({ _id: req.user.id }, { $set: update });

    const freshUser = await users.findOne({ _id: req.user.id });

    return res.json({
      user: {
        id: freshUser._id,
        name: freshUser.name,
        email: freshUser.email,
        image: freshUser.image || null,
        role: freshUser.role || "patient",
        status: freshUser.status || "active",
        phone: freshUser.phone || "",
        createdAt: freshUser.createdAt,
      },
    });
  } catch (error) {
    console.error("POST /api/users/sync error:", error);
    return sendError(res, 500, "Could not sync your account.");
  }
});

// GET /api/users/me — the frontend uses this to know the current role.
app.get("/api/users/me", verifyToken, async (req, res) => {
  try {
    const user = await db.collection("user").findOne({ _id: req.user.id });

    if (!user) return sendError(res, 404, "User not found.");

    let doctorProfile = null;

    if (user.role === "doctor") {
      doctorProfile = await db
        .collection("doctors")
        .findOne({ userId: req.user.id });
    }

    return res.json({
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        image: user.image || null,
        role: user.role || "patient",
        status: user.status || "active",
        phone: user.phone || "",
        createdAt: user.createdAt,
      },
      doctorProfile,
    });
  } catch (error) {
    console.error("GET /api/users/me error:", error);
    return sendError(res, 500, "Could not load your profile.");
  }
});

// PATCH /api/users/me — users may edit their own basic information.
// Role and status are deliberately NOT accepted here.
app.patch("/api/users/me", verifyToken, async (req, res) => {
  try {
    const name = cleanText(req.body?.name, 120);
    const phone = cleanText(req.body?.phone, 30);
    const image = cleanImageUrl(req.body?.image);

    if (!name) return sendError(res, 400, "Name is required.");

    const update = { name, phone, updatedAt: new Date() };
    if (image) update.image = image;

    await db.collection("user").updateOne({ _id: req.user.id }, { $set: update });

    return res.json({ message: "Profile updated successfully." });
  } catch (error) {
    console.error("PATCH /api/users/me error:", error);
    return sendError(res, 500, "Could not update your profile.");
  }
});

// ============================================================
// 13. PUBLIC STATISTICS (landing page)
// ============================================================

app.get("/api/stats/public", async (req, res) => {
  try {
    const [doctorCount, patientCount, appointmentCount, ratingResult] =
      await Promise.all([
        db.collection("doctors").countDocuments({ verificationStatus: "verified" }),
        db.collection("user").countDocuments({ role: "patient" }),
        db.collection("appointments").countDocuments(),
        db
          .collection("reviews")
          .aggregate([{ $group: { _id: null, avg: { $avg: "$rating" } } }])
          .toArray(),
      ]);

    return res.json({
      doctors: doctorCount,
      patients: patientCount,
      appointments: appointmentCount,
      averageRating: ratingResult[0]?.avg
        ? Math.round(ratingResult[0].avg * 10) / 10
        : 0,
    });
  } catch (error) {
    console.error("GET /api/stats/public error:", error);
    return sendError(res, 500, "Could not load platform statistics.");
  }
});

// ============================================================
// 14. DOCTOR APIs — PUBLIC DISCOVERY
// ============================================================

// GET /api/doctors
// Server-side search + filter + sort + pagination.
app.get("/api/doctors", async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, 9);
    const search = cleanText(req.query.search, 100);
    const specialization = cleanText(req.query.specialization, 100);
    const day = cleanText(req.query.day, 20);
    const minFee = Number(req.query.minFee) || 0;
    const maxFee = Number(req.query.maxFee) || 0;
    const minExperience = Number(req.query.minExperience) || 0;
    const sort = cleanText(req.query.sort, 30) || "rating";

    const filter = { verificationStatus: "verified" };

    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { name: pattern },
        { specialization: pattern },
        { hospital: pattern },
      ];
    }

    if (specialization) filter.specialization = specialization;
    if (day) filter.availableDays = day;
    if (minExperience > 0) filter.experienceYears = { $gte: minExperience };
    if (minFee > 0 || maxFee > 0) {
      filter.consultationFee = {};
      if (minFee > 0) filter.consultationFee.$gte = minFee;
      if (maxFee > 0) filter.consultationFee.$lte = maxFee;
    }

    const sortOptions = {
      rating: { rating: -1, reviewCount: -1 },
      fee_asc: { consultationFee: 1 },
      fee_desc: { consultationFee: -1 },
      experience: { experienceYears: -1 },
      newest: { createdAt: -1 },
    };

    const doctors = db.collection("doctors");
    const total = await doctors.countDocuments(filter);
    const items = await doctors
      .find(filter)
      .sort(sortOptions[sort] || sortOptions.rating)
      .skip(skip)
      .limit(limit)
      .toArray();

    return res.json(
      paginationResult(items.map(publicDoctor), total, page, limit),
    );
  } catch (error) {
    console.error("GET /api/doctors error:", error);
    return sendError(res, 500, "Could not load doctors.");
  }
});

// GET /api/doctors/specializations — used by the filter dropdown.
app.get("/api/doctors/specializations", async (req, res) => {
  try {
    const values = await db
      .collection("doctors")
      .distinct("specialization", { verificationStatus: "verified" });
    return res.json({ specializations: values.filter(Boolean).sort() });
  } catch (error) {
    console.error("GET specializations error:", error);
    return sendError(res, 500, "Could not load specializations.");
  }
});

// GET /api/doctors/featured — top-rated doctors for the landing page.
app.get("/api/doctors/featured", async (req, res) => {
  try {
    const items = await db
      .collection("doctors")
      .find({ verificationStatus: "verified" })
      .sort({ rating: -1, reviewCount: -1 })
      .limit(4)
      .toArray();
    return res.json({ items: items.map(publicDoctor) });
  } catch (error) {
    console.error("GET featured doctors error:", error);
    return sendError(res, 500, "Could not load featured doctors.");
  }
});

// GET /api/doctors/me — the logged-in doctor's profile.
// IMPORTANT: this route must be declared BEFORE "/api/doctors/:id".
// Express matches routes top to bottom, so otherwise ":id" would capture
// the word "me" and return "Invalid doctor id".
app.get("/api/doctors/me", verifyToken, verifyDoctor, async (req, res) => {
  try {
    const doctor = await db
      .collection("doctors")
      .findOne({ userId: req.user.id });

    return res.json({ doctor });
  } catch (error) {
    console.error("GET /api/doctors/me error:", error);
    return sendError(res, 500, "Could not load your doctor profile.");
  }
});

// GET /api/doctors/:id — public doctor profile.
app.get("/api/doctors/:id", async (req, res) => {
  try {
    const doctorId = toObjectId(req.params.id);
    if (!doctorId) return sendError(res, 400, "Invalid doctor id.");

    const doctor = await db
      .collection("doctors")
      .findOne({ _id: doctorId, verificationStatus: "verified" });

    if (!doctor) return sendError(res, 404, "Doctor not found.");

    return res.json({ doctor: publicDoctor(doctor) });
  } catch (error) {
    console.error("GET /api/doctors/:id error:", error);
    return sendError(res, 500, "Could not load the doctor.");
  }
});

// GET /api/doctors/:id/availability?date=YYYY-MM-DD
// Returns the slots already taken so the booking form can disable them.
app.get("/api/doctors/:id/availability", async (req, res) => {
  try {
    const doctorId = toObjectId(req.params.id);
    const date = cleanText(req.query.date, 10);

    if (!doctorId) return sendError(res, 400, "Invalid doctor id.");
    if (!isValidDateString(date)) return sendError(res, 400, "Invalid date.");

    const doctor = await db
      .collection("doctors")
      .findOne({ _id: doctorId, verificationStatus: "verified" });

    if (!doctor) return sendError(res, 404, "Doctor not found.");

    const booked = await db
      .collection("appointments")
      .find({ doctorId, date, active: true })
      .project({ time: 1 })
      .toArray();

    return res.json({
      date,
      availableDay: doctor.availableDays.includes(dayNameFromDate(date)),
      allSlots: doctor.availableSlots,
      bookedSlots: booked.map((item) => item.time),
    });
  } catch (error) {
    console.error("GET availability error:", error);
    return sendError(res, 500, "Could not load availability.");
  }
});

// GET /api/doctors/:id/reviews — paginated public reviews.
app.get("/api/doctors/:id/reviews", async (req, res) => {
  try {
    const doctorId = toObjectId(req.params.id);
    if (!doctorId) return sendError(res, 400, "Invalid doctor id.");

    const { page, limit, skip } = parsePagination(req.query, 5);

    const reviews = db.collection("reviews");
    const total = await reviews.countDocuments({ doctorId });
    const items = await reviews
      .find({ doctorId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();

    return res.json(
      paginationResult(items.map(publicReview), total, page, limit),
    );
  } catch (error) {
    console.error("GET doctor reviews error:", error);
    return sendError(res, 500, "Could not load reviews.");
  }
});

// GET /api/reviews/featured — real reviews for the landing page.
app.get("/api/reviews/featured", async (req, res) => {
  try {
    const items = await db
      .collection("reviews")
      .find({ rating: { $gte: 4 } })
      .sort({ rating: -1, createdAt: -1 })
      .limit(6)
      .toArray();
    return res.json({ items: items.map(publicReview) });
  } catch (error) {
    console.error("GET featured reviews error:", error);
    return sendError(res, 500, "Could not load testimonials.");
  }
});

// ============================================================
// 15. DOCTOR APIs — OWN PROFILE
// ============================================================

// POST /api/doctors — create the logged-in doctor's profile.
app.post("/api/doctors", verifyToken, verifyDoctor, async (req, res) => {
  try {
    const doctors = db.collection("doctors");
    const existing = await doctors.findOne({ userId: req.user.id });

    if (existing) {
      return sendError(res, 409, "You already have a doctor profile.");
    }

    const specialization = cleanText(req.body?.specialization, 100);
    const qualifications = cleanText(req.body?.qualifications, 200);
    const hospital = cleanText(req.body?.hospital, 150);
    const bio = cleanText(req.body?.bio, 1500);
    const experienceYears = Number(req.body?.experienceYears);
    const consultationFee = Number(req.body?.consultationFee);
    const availableDays = Array.isArray(req.body?.availableDays)
      ? req.body.availableDays
          .map((day) => cleanText(day, 20))
          .filter((day) => VALID_DAYS.includes(day))
      : [];
    const availableSlots = Array.isArray(req.body?.availableSlots)
      ? req.body.availableSlots
          .map((slot) => cleanText(slot, 5))
          .filter((slot) => isValidTime(slot))
      : [];

    if (!specialization) return sendError(res, 400, "Specialization is required.");
    if (!hospital) return sendError(res, 400, "Hospital or clinic is required.");
    if (!Number.isFinite(experienceYears) || experienceYears < 0 || experienceYears > 60) {
      return sendError(res, 400, "Experience must be between 0 and 60 years.");
    }
    if (!Number.isFinite(consultationFee) || consultationFee < 1 || consultationFee > 10000) {
      return sendError(res, 400, "Consultation fee must be between 1 and 10000.");
    }
    if (availableDays.length === 0) {
      return sendError(res, 400, "Choose at least one available day.");
    }
    if (availableSlots.length === 0) {
      return sendError(res, 400, "Choose at least one available time slot.");
    }

    const doctor = {
      userId: req.user.id,
      name: req.user.name,
      email: req.user.email,
      image: cleanImageUrl(req.body?.image) || req.user.image || null,
      specialization,
      qualifications,
      experienceYears,
      consultationFee,
      hospital,
      bio,
      availableDays,
      availableSlots: [...new Set(availableSlots)].sort(),
      rating: 0,
      reviewCount: 0,
      verificationStatus: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await doctors.insertOne(doctor);

    await createNotification(
      req.user.id,
      "Profile created",
      "Your doctor profile is waiting for admin verification.",
      "/dashboard/doctor/profile",
      "info",
    );

    return res.status(201).json({
      message: "Doctor profile created. An admin will verify it shortly.",
      doctor: { ...doctor, _id: result.insertedId },
    });
  } catch (error) {
    console.error("POST /api/doctors error:", error);
    return sendError(res, 500, "Could not create your doctor profile.");
  }
});

// PATCH /api/doctors/me — update own profile.
// verificationStatus, rating and reviewCount can only be changed by the system.
app.patch("/api/doctors/me", verifyToken, verifyDoctor, async (req, res) => {
  try {
    const doctors = db.collection("doctors");
    const doctor = await doctors.findOne({ userId: req.user.id });

    if (!doctor) return sendError(res, 404, "Doctor profile not found.");

    const update = { updatedAt: new Date() };

    if (req.body?.specialization !== undefined) {
      const value = cleanText(req.body.specialization, 100);
      if (!value) return sendError(res, 400, "Specialization cannot be empty.");
      update.specialization = value;
    }

    if (req.body?.qualifications !== undefined) {
      update.qualifications = cleanText(req.body.qualifications, 200);
    }

    if (req.body?.hospital !== undefined) {
      const value = cleanText(req.body.hospital, 150);
      if (!value) return sendError(res, 400, "Hospital cannot be empty.");
      update.hospital = value;
    }

    if (req.body?.bio !== undefined) {
      update.bio = cleanText(req.body.bio, 1500);
    }

    if (req.body?.experienceYears !== undefined) {
      const value = Number(req.body.experienceYears);
      if (!Number.isFinite(value) || value < 0 || value > 60) {
        return sendError(res, 400, "Experience must be between 0 and 60 years.");
      }
      update.experienceYears = value;
    }

    if (req.body?.consultationFee !== undefined) {
      const value = Number(req.body.consultationFee);
      if (!Number.isFinite(value) || value < 1 || value > 10000) {
        return sendError(res, 400, "Consultation fee must be between 1 and 10000.");
      }
      update.consultationFee = value;
    }

    if (req.body?.image !== undefined) {
      update.image = cleanImageUrl(req.body.image) || null;
    }

    await doctors.updateOne({ _id: doctor._id }, { $set: update });

    return res.json({ message: "Doctor profile updated." });
  } catch (error) {
    console.error("PATCH /api/doctors/me error:", error);
    return sendError(res, 500, "Could not update your doctor profile.");
  }
});

// PATCH /api/doctors/me/availability — days + time slots.
app.patch(
  "/api/doctors/me/availability",
  verifyToken,
  verifyDoctor,
  async (req, res) => {
    try {
      const doctors = db.collection("doctors");
      const doctor = await doctors.findOne({ userId: req.user.id });

      if (!doctor) return sendError(res, 404, "Doctor profile not found.");

      const availableDays = Array.isArray(req.body?.availableDays)
        ? [...new Set(req.body.availableDays)]
            .map((day) => cleanText(day, 20))
            .filter((day) => VALID_DAYS.includes(day))
        : [];

      const availableSlots = Array.isArray(req.body?.availableSlots)
        ? [...new Set(req.body.availableSlots)]
            .map((slot) => cleanText(slot, 5))
            .filter((slot) => isValidTime(slot))
            .sort()
        : [];

      if (availableDays.length === 0) {
        return sendError(res, 400, "Choose at least one available day.");
      }
      if (availableSlots.length === 0) {
        return sendError(res, 400, "Choose at least one time slot.");
      }

      // Business rule: a day or time slot that still has an upcoming
      // (pending or approved) appointment cannot be removed, otherwise
      // that booking would point at a slot the doctor no longer offers.
      const upcoming = await db
        .collection("appointments")
        .find(
          {
            doctorUserId: req.user.id,
            active: true,
            status: { $in: ["pending", "approved"] },
            date: { $gte: todayString() },
          },
          { projection: { date: 1, time: 1 } },
        )
        .toArray();

      const blockedBooking = upcoming.find(
        (booking) =>
          !availableDays.includes(dayNameFromDate(booking.date)) ||
          !availableSlots.includes(booking.time),
      );

      if (blockedBooking) {
        return sendError(
          res,
          409,
          `You still have an upcoming appointment on ${blockedBooking.date} at ${blockedBooking.time}. Keep ${dayNameFromDate(blockedBooking.date)} and ${blockedBooking.time} available, or wait until that appointment is completed or cancelled.`,
        );
      }

      await doctors.updateOne(
        { _id: doctor._id },
        { $set: { availableDays, availableSlots, updatedAt: new Date() } },
      );

      return res.json({ message: "Availability updated.", availableDays, availableSlots });
    } catch (error) {
      console.error("PATCH availability error:", error);
      return sendError(res, 500, "Could not update availability.");
    }
  },
);

// DELETE /api/doctors/me — a doctor can remove their own profile.
// We block deletion while active appointments still exist.
app.delete("/api/doctors/me", verifyToken, verifyDoctor, async (req, res) => {
  try {
    const doctor = await db
      .collection("doctors")
      .findOne({ userId: req.user.id });

    if (!doctor) return sendError(res, 404, "Doctor profile not found.");

    const activeAppointments = await db.collection("appointments").countDocuments({
      doctorUserId: req.user.id,
      status: { $in: ["pending", "approved"] },
    });

    if (activeAppointments > 0) {
      return sendError(
        res,
        400,
        "You cannot delete your profile while you have active appointments.",
      );
    }

    await db.collection("doctors").deleteOne({ _id: doctor._id });

    return res.json({ message: "Doctor profile deleted." });
  } catch (error) {
    console.error("DELETE /api/doctors/me error:", error);
    return sendError(res, 500, "Could not delete your doctor profile.");
  }
});

// GET /api/doctors/me/appointments — only this doctor's appointments.
app.get(
  "/api/doctors/me/appointments",
  verifyToken,
  verifyDoctor,
  async (req, res) => {
    try {
      const { page, limit, skip } = parsePagination(req.query, 8);
      const status = cleanText(req.query.status, 20);
      const search = cleanText(req.query.search, 100);
      const sort = cleanText(req.query.sort, 20) || "newest";

      const filter = { doctorUserId: req.user.id };

      if (status && status !== "all") filter.status = status;

      if (search) {
        const pattern = new RegExp(escapeRegex(search), "i");
        filter.$or = [{ patientName: pattern }, { patientEmail: pattern }];
      }

      const sortOptions = {
        newest: { createdAt: -1 },
        oldest: { createdAt: 1 },
        date_asc: { date: 1, time: 1 },
        date_desc: { date: -1, time: -1 },
      };

      const appointments = db.collection("appointments");
      const total = await appointments.countDocuments(filter);
      const items = await appointments
        .find(filter)
        .sort(sortOptions[sort] || sortOptions.newest)
        .skip(skip)
        .limit(limit)
        .toArray();

      return res.json(paginationResult(items, total, page, limit));
    } catch (error) {
      console.error("GET doctor appointments error:", error);
      return sendError(res, 500, "Could not load appointments.");
    }
  },
);

// ============================================================
// 16. APPOINTMENT APIs
// ============================================================

// POST /api/appointments — a patient books a slot.
// The server re-checks EVERYTHING: doctor, day, time, past dates,
// existing bookings and the consultation fee.
app.post("/api/appointments", verifyToken, verifyPatient, async (req, res) => {
  try {
    const doctorId = toObjectId(req.body?.doctorId);
    const date = cleanText(req.body?.date, 10);
    const time = cleanText(req.body?.time, 5);
    const reason = cleanText(req.body?.reason, 500);

    if (!doctorId) return sendError(res, 400, "Invalid doctor id.");
    if (!isValidDateString(date)) return sendError(res, 400, "Please choose a valid date.");
    if (!isValidTime(time)) return sendError(res, 400, "Please choose a valid time.");
    if (reason.length < 5) {
      return sendError(res, 400, "Please describe the reason in at least 5 characters.");
    }
    if (date < todayString()) {
      return sendError(res, 400, "You cannot book a date in the past.");
    }

    const doctor = await db.collection("doctors").findOne({ _id: doctorId });

    if (!doctor || doctor.verificationStatus !== "verified") {
      return sendError(res, 404, "This doctor is not available for booking.");
    }

    if (sameId(doctor.userId, req.user.id)) {
      return sendError(res, 400, "You cannot book an appointment with yourself.");
    }

    if (!doctor.availableDays.includes(dayNameFromDate(date))) {
      return sendError(res, 400, "The doctor is not available on this day.");
    }

    if (!doctor.availableSlots.includes(time)) {
      return sendError(res, 400, "This time slot is not offered by the doctor.");
    }

    const existing = await db.collection("appointments").findOne({
      doctorId,
      date,
      time,
      active: true,
    });

    if (existing) {
      return sendError(res, 409, "This slot has already been booked.");
    }

    const appointment = {
      patientId: req.user.id,
      patientName: req.user.name,
      patientEmail: req.user.email,
      doctorId,
      doctorUserId: doctor.userId,
      doctorName: doctor.name,
      specialization: doctor.specialization,
      hospital: doctor.hospital,
      date,
      time,
      reason,
      fee: doctor.consultationFee,
      status: "pending",
      paymentStatus: "pending",
      active: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    let result;

    try {
      result = await db.collection("appointments").insertOne(appointment);
    } catch (error) {
      // MongoDB error 11000 = duplicate key. This happens when two patients
      // click "Book" at the same moment; the unique index protects us.
      if (error.code === 11000) {
        return sendError(res, 409, "This slot was just booked by someone else.");
      }
      throw error;
    }

    await createNotification(
      doctor.userId,
      "New appointment request",
      `${req.user.name} requested ${date} at ${time}.`,
      "/dashboard/doctor/appointments",
      "appointment",
    );

    return res.status(201).json({
      message: "Appointment booked. Waiting for the doctor to confirm.",
      appointment: { ...appointment, _id: result.insertedId },
    });
  } catch (error) {
    console.error("POST /api/appointments error:", error);
    return sendError(res, 500, "Could not book the appointment.");
  }
});

// GET /api/appointments/my — the patient's own appointment history.
app.get("/api/appointments/my", verifyToken, verifyPatient, async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, 8);
    const status = cleanText(req.query.status, 20);
    const search = cleanText(req.query.search, 100);
    const sort = cleanText(req.query.sort, 20) || "newest";

    const filter = { patientId: req.user.id };

    if (status && status !== "all") filter.status = status;

    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { doctorName: pattern },
        { specialization: pattern },
        { hospital: pattern },
      ];
    }

    const sortOptions = {
      newest: { createdAt: -1 },
      oldest: { createdAt: 1 },
      date_asc: { date: 1, time: 1 },
      date_desc: { date: -1, time: -1 },
    };

    const appointments = db.collection("appointments");
    const total = await appointments.countDocuments(filter);
    const items = await appointments
      .find(filter)
      .sort(sortOptions[sort] || sortOptions.newest)
      .skip(skip)
      .limit(limit)
      .toArray();

    return res.json(paginationResult(items, total, page, limit));
  } catch (error) {
    console.error("GET /api/appointments/my error:", error);
    return sendError(res, 500, "Could not load your appointments.");
  }
});

// GET /api/appointments/:id — owner patient, owning doctor, or admin only.
app.get("/api/appointments/:id", verifyToken, async (req, res) => {
  try {
    const appointmentId = toObjectId(req.params.id);
    if (!appointmentId) return sendError(res, 400, "Invalid appointment id.");

    const appointment = await db
      .collection("appointments")
      .findOne({ _id: appointmentId });

    if (!appointment) return sendError(res, 404, "Appointment not found.");

    const isOwner = sameId(appointment.patientId, req.user.id);
    const isDoctor = sameId(appointment.doctorUserId, req.user.id);
    const isAdmin = req.user.role === "admin";

    if (!isOwner && !isDoctor && !isAdmin) {
      return sendError(res, 403, "You cannot view this appointment.");
    }

    return res.json({ appointment });
  } catch (error) {
    console.error("GET /api/appointments/:id error:", error);
    return sendError(res, 500, "Could not load the appointment.");
  }
});

// PATCH /api/appointments/:id — patient edits the reason of a pending booking.
app.patch("/api/appointments/:id", verifyToken, verifyPatient, async (req, res) => {
  try {
    const appointmentId = toObjectId(req.params.id);
    if (!appointmentId) return sendError(res, 400, "Invalid appointment id.");

    const reason = cleanText(req.body?.reason, 500);
    if (reason.length < 5) {
      return sendError(res, 400, "Please describe the reason in at least 5 characters.");
    }

    const appointments = db.collection("appointments");
    const appointment = await appointments.findOne({ _id: appointmentId });

    if (!appointment) return sendError(res, 404, "Appointment not found.");
    if (!sameId(appointment.patientId, req.user.id)) {
      return sendError(res, 403, "You can only edit your own appointments.");
    }
    if (appointment.status !== "pending") {
      return sendError(res, 400, "Only pending appointments can be edited.");
    }

    await appointments.updateOne(
      { _id: appointmentId },
      { $set: { reason, updatedAt: new Date() } },
    );

    return res.json({ message: "Appointment updated." });
  } catch (error) {
    console.error("PATCH /api/appointments/:id error:", error);
    return sendError(res, 500, "Could not update the appointment.");
  }
});

// PATCH /api/appointments/:id/cancel — patient owner or admin.
app.patch("/api/appointments/:id/cancel", verifyToken, async (req, res) => {
  try {
    const appointmentId = toObjectId(req.params.id);
    if (!appointmentId) return sendError(res, 400, "Invalid appointment id.");

    const appointments = db.collection("appointments");
    const appointment = await appointments.findOne({ _id: appointmentId });

    if (!appointment) return sendError(res, 404, "Appointment not found.");

    const isOwner = sameId(appointment.patientId, req.user.id);
    const isAdmin = req.user.role === "admin";

    if (!isOwner && !isAdmin) {
      return sendError(res, 403, "You cannot cancel this appointment.");
    }

    if (!["pending", "approved"].includes(appointment.status)) {
      return sendError(res, 400, "This appointment can no longer be cancelled.");
    }

    // active:false frees the slot for other patients.
    await appointments.updateOne(
      { _id: appointmentId },
      {
        $set: {
          status: "cancelled",
          active: false,
          cancelledBy: req.user.role,
          updatedAt: new Date(),
        },
      },
    );

    await createNotification(
      appointment.doctorUserId,
      "Appointment cancelled",
      `${appointment.patientName} cancelled the appointment on ${appointment.date} at ${appointment.time}.`,
      "/dashboard/doctor/appointments",
      "appointment",
    );

    return res.json({ message: "Appointment cancelled." });
  } catch (error) {
    console.error("PATCH cancel error:", error);
    return sendError(res, 500, "Could not cancel the appointment.");
  }
});

// PATCH /api/appointments/:id/status — doctor owner or admin.
// Allowed business transitions are checked explicitly.
app.patch("/api/appointments/:id/status", verifyToken, async (req, res) => {
  try {
    const appointmentId = toObjectId(req.params.id);
    const newStatus = cleanText(req.body?.status, 20);

    if (!appointmentId) return sendError(res, 400, "Invalid appointment id.");
    if (!["approved", "declined", "completed"].includes(newStatus)) {
      return sendError(res, 400, "Invalid status.");
    }

    const appointments = db.collection("appointments");
    const appointment = await appointments.findOne({ _id: appointmentId });

    if (!appointment) return sendError(res, 404, "Appointment not found.");

    const isDoctor = sameId(appointment.doctorUserId, req.user.id);
    const isAdmin = req.user.role === "admin";

    if (!isDoctor && !isAdmin) {
      return sendError(res, 403, "Only the doctor or an admin can change this status.");
    }

    // Doctors must not confirm an unpaid appointment in this demo.
    // (The appointment still exists; the patient can pay later.)
    if (newStatus === "approved" && appointment.paymentStatus !== "paid") {
      return sendError(
        res,
        400,
        "The appointment must be paid before it can be approved.",
      );
    }

    if (newStatus === "approved" && appointment.status !== "pending") {
      return sendError(res, 400, "Only pending appointments can be approved.");
    }

    if (newStatus === "declined" && !["pending", "approved"].includes(appointment.status)) {
      return sendError(res, 400, "This appointment cannot be declined.");
    }

    if (newStatus === "completed") {
      if (appointment.status !== "approved") {
        return sendError(res, 400, "Only approved appointments can be completed.");
      }
      const appointmentDateTime = new Date(
        `${appointment.date}T${appointment.time}:00`,
      );
      if (appointmentDateTime > new Date()) {
        return sendError(res, 400, "You cannot complete a future appointment.");
      }
    }

    const update = { status: newStatus, updatedAt: new Date() };

    // Declining frees the slot. Completing keeps it occupied (it is in the past).
    if (newStatus === "declined") update.active = false;

    await appointments.updateOne({ _id: appointmentId }, { $set: update });

    await createNotification(
      appointment.patientId,
      `Appointment ${newStatus}`,
      `Your appointment with ${appointment.doctorName} on ${appointment.date} at ${appointment.time} was ${newStatus}.`,
      "/dashboard/patient/appointments",
      "appointment",
    );

    return res.json({ message: `Appointment ${newStatus}.` });
  } catch (error) {
    console.error("PATCH status error:", error);
    return sendError(res, 500, "Could not update the appointment status.");
  }
});

// DELETE /api/appointments/:id — patient can delete only a cancelled/declined record.
app.delete("/api/appointments/:id", verifyToken, verifyPatient, async (req, res) => {
  try {
    const appointmentId = toObjectId(req.params.id);
    if (!appointmentId) return sendError(res, 400, "Invalid appointment id.");

    const appointments = db.collection("appointments");
    const appointment = await appointments.findOne({ _id: appointmentId });

    if (!appointment) return sendError(res, 404, "Appointment not found.");
    if (!sameId(appointment.patientId, req.user.id)) {
      return sendError(res, 403, "You can only delete your own appointments.");
    }
    if (!["cancelled", "declined"].includes(appointment.status)) {
      return sendError(
        res,
        400,
        "Only cancelled or declined appointments can be deleted.",
      );
    }

    await appointments.deleteOne({ _id: appointmentId });

    return res.json({ message: "Appointment removed from your history." });
  } catch (error) {
    console.error("DELETE appointment error:", error);
    return sendError(res, 500, "Could not delete the appointment.");
  }
});

// ============================================================
// 17. STRIPE PAYMENT HELPERS
// ============================================================

// This function is used by BOTH the webhook and the success-page
// verification endpoint. It is idempotent: calling it twice is safe.
async function confirmPaymentFromStripeSession(session) {
  const sessionId = session.id;

  const payments = db.collection("payments");
  const payment = await payments.findOne({ sessionId });

  if (!payment) {
    console.warn(`No payment found for Stripe session ${sessionId}`);
    return null;
  }

  // Idempotency: Stripe may send the same event more than once.
  if (payment.status === "paid") {
    return payment;
  }

  // Defence in depth: never confirm a session that Stripe reports as unpaid
  // (for example a delayed payment method that completed without paying).
  if (session.payment_status && session.payment_status !== "paid") {
    return null;
  }

  // Security: verify amount and currency against the database.
  const expectedAmount = Math.round(payment.amount * 100);
  const receivedAmount = session.amount_total;

  if (receivedAmount !== expectedAmount || session.currency !== payment.currency) {
    await payments.updateOne(
      { _id: payment._id },
      { $set: { status: "failed", updatedAt: new Date() } },
    );
    console.error(
      `Payment amount mismatch for ${sessionId}: expected ${expectedAmount}, got ${receivedAmount}`,
    );
    return null;
  }

  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id || null;

  await payments.updateOne(
    { _id: payment._id, status: { $ne: "paid" } },
    {
      $set: {
        status: "paid",
        paymentIntentId,
        paidAt: new Date(),
        updatedAt: new Date(),
      },
    },
  );

  await db.collection("appointments").updateOne(
    { _id: payment.appointmentId },
    { $set: { paymentStatus: "paid", updatedAt: new Date() } },
  );

  await createNotification(
    payment.patientId,
    "Payment successful",
    `Your payment of $${payment.amount} for ${payment.doctorName} was received.`,
    "/dashboard/patient/payments",
    "payment",
  );

  await createNotification(
    payment.doctorUserId,
    "Appointment paid",
    `${payment.patientName} paid for the appointment on ${payment.appointmentDate} at ${payment.appointmentTime}.`,
    "/dashboard/doctor/appointments",
    "payment",
  );

  return payment;
}

// ============================================================
// 18. PAYMENT APIs
// ============================================================

// POST /api/payments/checkout — creates a Stripe Checkout Session.
app.post("/api/payments/checkout", verifyToken, verifyPatient, async (req, res) => {
  try {
    if (!stripe) {
      return sendError(
        res,
        503,
        "Online payment is not configured. Please contact the clinic.",
      );
    }

    const appointmentId = toObjectId(req.body?.appointmentId);
    if (!appointmentId) return sendError(res, 400, "Invalid appointment id.");

    const appointment = await db
      .collection("appointments")
      .findOne({ _id: appointmentId });

    if (!appointment) return sendError(res, 404, "Appointment not found.");
    if (!sameId(appointment.patientId, req.user.id)) {
      return sendError(res, 403, "You can only pay for your own appointment.");
    }
    if (["cancelled", "declined"].includes(appointment.status)) {
      return sendError(res, 400, "This appointment is not payable.");
    }
    if (appointment.paymentStatus === "paid") {
      return sendError(res, 400, "This appointment is already paid.");
    }

    const amount = Number(appointment.fee);
    if (!Number.isFinite(amount) || amount <= 0) {
      return sendError(res, 400, "The consultation fee is invalid.");
    }

    const payments = db.collection("payments");

    // Reuse an existing pending payment for the same appointment.
    let payment = await payments.findOne({
      appointmentId,
      status: "pending",
    });

    if (!payment) {
      const newPayment = {
        patientId: req.user.id,
        patientName: req.user.name,
        patientEmail: req.user.email,
        doctorUserId: appointment.doctorUserId,
        doctorName: appointment.doctorName,
        appointmentId,
        appointmentDate: appointment.date,
        appointmentTime: appointment.time,
        amount,
        currency: "usd",
        provider: "stripe",
        sessionId: null,
        paymentIntentId: null,
        status: "pending",
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const result = await payments.insertOne(newPayment);
      payment = { ...newPayment, _id: result.insertedId };
    }

    // We do not send `payment_method_types` here: current Stripe API versions
    // reject it for Checkout Sessions, and the Dashboard's default payment
    // methods (card in test mode) already work for us.
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: req.user.email,
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: {
              name: `Consultation with Dr. ${appointment.doctorName}`,
              description: `${appointment.specialization} · ${appointment.date} at ${appointment.time}`,
            },
            unit_amount: Math.round(amount * 100),
          },
          quantity: 1,
        },
      ],
      metadata: {
        appointmentId: appointmentId.toString(),
        paymentId: payment._id.toString(),
        patientId: String(req.user.id),
      },
      success_url: `${APP_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP_URL}/payment/cancel?appointment_id=${appointmentId.toString()}`,
    });

    await payments.updateOne(
      { _id: payment._id },
      { $set: { sessionId: session.id, updatedAt: new Date() } },
    );

    return res.json({
      message: "Checkout session created.",
      checkoutUrl: session.url,
      paymentId: payment._id.toString(),
    });
  } catch (error) {
    console.error("POST /api/payments/checkout error:", error);
    return sendError(res, 500, "Could not start the payment.");
  }
});

// GET /api/payments/verify?session_id=...
// The success page calls this. We ask Stripe directly, so simply opening
// the success URL is never enough to mark an appointment as paid.
app.get("/api/payments/verify", verifyToken, async (req, res) => {
  try {
    if (!stripe) return sendError(res, 503, "Stripe is not configured.");

    const sessionId = cleanText(req.query.session_id, 200);
    if (!sessionId) return sendError(res, 400, "Missing Stripe session id.");

    const payment = await db.collection("payments").findOne({ sessionId });

    if (!payment) return sendError(res, 404, "Payment not found.");
    if (!sameId(payment.patientId, req.user.id) && req.user.role !== "admin") {
      return sendError(res, 403, "You cannot view this payment.");
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (session.payment_status === "paid") {
      await confirmPaymentFromStripeSession(session);
    }

    const freshPayment = await db.collection("payments").findOne({ sessionId });
    const appointment = await db
      .collection("appointments")
      .findOne({ _id: payment.appointmentId });

    return res.json({ payment: freshPayment, appointment });
  } catch (error) {
    console.error("GET /api/payments/verify error:", error);
    return sendError(res, 500, "Could not verify the payment.");
  }
});

// GET /api/payments/my — the patient's payment history.
app.get("/api/payments/my", verifyToken, verifyPatient, async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, 8);
    const status = cleanText(req.query.status, 20);
    const search = cleanText(req.query.search, 100);

    const filter = { patientId: req.user.id };
    if (status && status !== "all") filter.status = status;
    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ doctorName: pattern }, { sessionId: pattern }];
    }

    const payments = db.collection("payments");
    const total = await payments.countDocuments(filter);
    const items = await payments
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();

    return res.json(paginationResult(items, total, page, limit));
  } catch (error) {
    console.error("GET /api/payments/my error:", error);
    return sendError(res, 500, "Could not load payments.");
  }
});

// GET /api/payments/:id/receipt — printable receipt data (owner or admin).
app.get("/api/payments/:id/receipt", verifyToken, async (req, res) => {
  try {
    const paymentId = toObjectId(req.params.id);
    if (!paymentId) return sendError(res, 400, "Invalid payment id.");

    const payment = await db.collection("payments").findOne({ _id: paymentId });

    if (!payment) return sendError(res, 404, "Payment not found.");

    const isOwner = sameId(payment.patientId, req.user.id);
    const isAdmin = req.user.role === "admin";

    if (!isOwner && !isAdmin) {
      return sendError(res, 403, "You cannot view this receipt.");
    }

    const appointment = await db
      .collection("appointments")
      .findOne({ _id: payment.appointmentId });

    return res.json({ payment, appointment });
  } catch (error) {
    console.error("GET receipt error:", error);
    return sendError(res, 500, "Could not load the receipt.");
  }
});

// ============================================================
// 19. REVIEW APIs
// ============================================================

// Recalculate a doctor's rating after a review is created/updated/deleted.
async function refreshDoctorRating(doctorId) {
  const result = await db
    .collection("reviews")
    .aggregate([
      { $match: { doctorId } },
      {
        $group: {
          _id: null,
          average: { $avg: "$rating" },
          count: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const average = result[0]?.average || 0;
  const count = result[0]?.count || 0;

  await db.collection("doctors").updateOne(
    { _id: doctorId },
    {
      $set: {
        rating: Math.round(average * 10) / 10,
        reviewCount: count,
        updatedAt: new Date(),
      },
    },
  );
}

// POST /api/reviews — only for the patient's own COMPLETED appointment.
app.post("/api/reviews", verifyToken, verifyPatient, async (req, res) => {
  try {
    const appointmentId = toObjectId(req.body?.appointmentId);
    const rating = Number(req.body?.rating);
    const comment = cleanText(req.body?.comment, 1000);

    if (!appointmentId) return sendError(res, 400, "Invalid appointment id.");
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return sendError(res, 400, "Rating must be a whole number from 1 to 5.");
    }
    if (comment.length < 3) {
      return sendError(res, 400, "Please write a short comment.");
    }

    const appointment = await db
      .collection("appointments")
      .findOne({ _id: appointmentId });

    if (!appointment) return sendError(res, 404, "Appointment not found.");
    if (!sameId(appointment.patientId, req.user.id)) {
      return sendError(res, 403, "You can only review your own appointment.");
    }
    if (appointment.status !== "completed") {
      return sendError(res, 400, "You can review only completed appointments.");
    }

    const existing = await db
      .collection("reviews")
      .findOne({ appointmentId });

    if (existing) {
      return sendError(res, 409, "You have already reviewed this appointment.");
    }

    const review = {
      patientId: req.user.id,
      patientName: req.user.name,
      patientImage: req.user.image || null,
      doctorId: appointment.doctorId,
      doctorUserId: appointment.doctorUserId,
      doctorName: appointment.doctorName,
      appointmentId,
      rating,
      comment,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("reviews").insertOne(review);
    await refreshDoctorRating(appointment.doctorId);

    await createNotification(
      appointment.doctorUserId,
      "New review",
      `${req.user.name} left a ${rating}-star review.`,
      "/dashboard/doctor",
      "review",
    );

    return res.status(201).json({
      message: "Thank you for your review.",
      review: { ...review, _id: result.insertedId },
    });
  } catch (error) {
    console.error("POST /api/reviews error:", error);
    return sendError(res, 500, "Could not save the review.");
  }
});

// GET /api/reviews/my — reviews written by the logged-in patient.
app.get("/api/reviews/my", verifyToken, verifyPatient, async (req, res) => {
  try {
    const items = await db
      .collection("reviews")
      .find({ patientId: req.user.id })
      .sort({ createdAt: -1 })
      .toArray();

    return res.json({ items });
  } catch (error) {
    console.error("GET my reviews error:", error);
    return sendError(res, 500, "Could not load your reviews.");
  }
});

// PATCH /api/reviews/:id — the author can edit their own review.
app.patch("/api/reviews/:id", verifyToken, verifyPatient, async (req, res) => {
  try {
    const reviewId = toObjectId(req.params.id);
    if (!reviewId) return sendError(res, 400, "Invalid review id.");

    const rating = Number(req.body?.rating);
    const comment = cleanText(req.body?.comment, 1000);

    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return sendError(res, 400, "Rating must be a whole number from 1 to 5.");
    }
    if (comment.length < 3) {
      return sendError(res, 400, "Please write a short comment.");
    }

    const reviews = db.collection("reviews");
    const review = await reviews.findOne({ _id: reviewId });

    if (!review) return sendError(res, 404, "Review not found.");
    if (!sameId(review.patientId, req.user.id)) {
      return sendError(res, 403, "You can only edit your own review.");
    }

    await reviews.updateOne(
      { _id: reviewId },
      { $set: { rating, comment, updatedAt: new Date() } },
    );

    await refreshDoctorRating(review.doctorId);

    return res.json({ message: "Review updated." });
  } catch (error) {
    console.error("PATCH review error:", error);
    return sendError(res, 500, "Could not update the review.");
  }
});

// DELETE /api/reviews/:id — author or admin.
app.delete("/api/reviews/:id", verifyToken, async (req, res) => {
  try {
    const reviewId = toObjectId(req.params.id);
    if (!reviewId) return sendError(res, 400, "Invalid review id.");

    const reviews = db.collection("reviews");
    const review = await reviews.findOne({ _id: reviewId });

    if (!review) return sendError(res, 404, "Review not found.");

    const isOwner = sameId(review.patientId, req.user.id);
    const isAdmin = req.user.role === "admin";

    if (!isOwner && !isAdmin) {
      return sendError(res, 403, "You cannot delete this review.");
    }

    await reviews.deleteOne({ _id: reviewId });
    await refreshDoctorRating(review.doctorId);

    return res.json({ message: "Review deleted." });
  } catch (error) {
    console.error("DELETE review error:", error);
    return sendError(res, 500, "Could not delete the review.");
  }
});

// ============================================================
// 20. DASHBOARD STATISTICS
// ============================================================

// GET /api/stats/patient
app.get("/api/stats/patient", verifyToken, verifyPatient, async (req, res) => {
  try {
    const appointments = db.collection("appointments");
    const payments = db.collection("payments");
    const today = todayString();

    const [total, pending, approved, completed, cancelled, upcoming, spentAgg, monthly] =
      await Promise.all([
        appointments.countDocuments({ patientId: req.user.id }),
        appointments.countDocuments({ patientId: req.user.id, status: "pending" }),
        appointments.countDocuments({ patientId: req.user.id, status: "approved" }),
        appointments.countDocuments({ patientId: req.user.id, status: "completed" }),
        appointments.countDocuments({ patientId: req.user.id, status: "cancelled" }),
        appointments.countDocuments({
          patientId: req.user.id,
          status: "approved",
          date: { $gte: today },
        }),
        payments
          .aggregate([
            { $match: { patientId: req.user.id, status: "paid" } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
          ])
          .toArray(),
        payments
          .aggregate([
            { $match: { patientId: req.user.id, status: "paid" } },
            {
              $group: {
                _id: { $dateToString: { format: "%Y-%m", date: "$paidAt" } },
                total: { $sum: "$amount" },
              },
            },
          ])
          .toArray(),
      ]);

    const months = lastSixMonths().map((month) => ({
      ...month,
      value: monthly.find((item) => item._id === month.key)?.total || 0,
    }));

    return res.json({
      total,
      pending,
      approved,
      completed,
      cancelled,
      upcoming,
      totalSpent: spentAgg[0]?.total || 0,
      monthly,
      months,
    });
  } catch (error) {
    console.error("GET patient stats error:", error);
    return sendError(res, 500, "Could not load your statistics.");
  }
});

// GET /api/stats/doctor
app.get("/api/stats/doctor", verifyToken, verifyDoctor, async (req, res) => {
  try {
    const appointments = db.collection("appointments");
    const filter = { doctorUserId: req.user.id };

    const [total, pending, approved, completed, cancelled, earningsAgg, monthly] =
      await Promise.all([
        appointments.countDocuments(filter),
        appointments.countDocuments({ ...filter, status: "pending" }),
        appointments.countDocuments({ ...filter, status: "approved" }),
        appointments.countDocuments({ ...filter, status: "completed" }),
        appointments.countDocuments({ ...filter, status: "cancelled" }),
        db
          .collection("payments")
          .aggregate([
            { $match: { doctorUserId: req.user.id, status: "paid" } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
          ])
          .toArray(),
        appointments
          .aggregate([
            { $match: filter },
            {
              $group: {
                _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
                total: { $sum: 1 },
              },
            },
          ])
          .toArray(),
      ]);

    const doctor = await db
      .collection("doctors")
      .findOne({ userId: req.user.id });

    const months = lastSixMonths().map((month) => ({
      ...month,
      value: monthly.find((item) => item._id === month.key)?.total || 0,
    }));

    return res.json({
      total,
      pending,
      approved,
      completed,
      cancelled,
      earnings: earningsAgg[0]?.total || 0,
      rating: doctor?.rating || 0,
      reviewCount: doctor?.reviewCount || 0,
      verificationStatus: doctor?.verificationStatus || "no-profile",
      months,
    });
  } catch (error) {
    console.error("GET doctor stats error:", error);
    return sendError(res, 500, "Could not load your statistics.");
  }
});

// GET /api/stats/admin
app.get("/api/stats/admin", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const users = db.collection("user");
    const appointments = db.collection("appointments");
    const payments = db.collection("payments");
    const doctors = db.collection("doctors");

    const [
      totalUsers,
      totalPatients,
      totalDoctors,
      totalAppointments,
      completedAppointments,
      pendingAppointments,
      revenueAgg,
      refundedAgg,
      statusCounts,
      monthly,
      recentPayments,
      pendingVerifications,
    ] = await Promise.all([
      users.countDocuments(),
      users.countDocuments({ role: "patient" }),
      doctors.countDocuments({ verificationStatus: "verified" }),
      appointments.countDocuments(),
      appointments.countDocuments({ status: "completed" }),
      appointments.countDocuments({ status: "pending" }),
      payments
        .aggregate([
          { $match: { status: "paid" } },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ])
        .toArray(),
      payments
        .aggregate([
          { $match: { status: "refunded" } },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ])
        .toArray(),
      appointments
        .aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }])
        .toArray(),
      payments
        .aggregate([
          { $match: { status: "paid" } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m", date: "$paidAt" } },
              total: { $sum: "$amount" },
            },
          },
        ])
        .toArray(),
      payments.find({ status: "paid" }).sort({ paidAt: -1 }).limit(6).toArray(),
      doctors.countDocuments({ verificationStatus: "pending" }),
    ]);

    const months = lastSixMonths().map((month) => ({
      ...month,
      value: monthly.find((item) => item._id === month.key)?.total || 0,
    }));

    const statuses = ["pending", "approved", "declined", "completed", "cancelled"];
    const appointmentStatuses = statuses.map((status) => ({
      status,
      count: statusCounts.find((item) => item._id === status)?.count || 0,
    }));

    return res.json({
      totalUsers,
      totalPatients,
      totalDoctors,
      totalAppointments,
      completedAppointments,
      pendingAppointments,
      revenue: revenueAgg[0]?.total || 0,
      refunded: refundedAgg[0]?.total || 0,
      months,
      appointmentStatuses,
      recentPayments,
      pendingVerifications,
    });
  } catch (error) {
    console.error("GET admin stats error:", error);
    return sendError(res, 500, "Could not load platform statistics.");
  }
});

// ============================================================
// 21. ADMIN APIs — USER MANAGEMENT
// ============================================================

// GET /api/admin/users — search + role filter + status filter + pagination.
app.get("/api/admin/users", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const search = cleanText(req.query.search, 100);
    const role = cleanText(req.query.role, 20);
    const status = cleanText(req.query.status, 20);
    const sort = cleanText(req.query.sort, 20) || "newest";

    const filter = {};

    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ name: pattern }, { email: pattern }];
    }
    if (role && role !== "all") filter.role = role;
    if (status && status !== "all") filter.status = status;

    const sortOptions = {
      newest: { createdAt: -1 },
      oldest: { createdAt: 1 },
      name: { name: 1 },
    };

    const users = db.collection("user");
    const total = await users.countDocuments(filter);
    const items = await users
      .find(filter)
      .project({ _id: 1, name: 1, email: 1, image: 1, role: 1, status: 1, createdAt: 1 })
      .sort(sortOptions[sort] || sortOptions.newest)
      .skip(skip)
      .limit(limit)
      .toArray();

    return res.json(paginationResult(items, total, page, limit));
  } catch (error) {
    console.error("GET admin users error:", error);
    return sendError(res, 500, "Could not load users.");
  }
});

// PATCH /api/admin/users/:id/role — change a user's role.
app.patch("/api/admin/users/:id/role", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const targetId = toObjectId(req.params.id);
    const newRole = cleanText(req.body?.role, 20).toLowerCase();

    if (!targetId) return sendError(res, 400, "Invalid user id.");
    if (!["patient", "doctor", "admin"].includes(newRole)) {
      return sendError(res, 400, "Invalid role.");
    }

    if (sameId(targetId, req.user.id)) {
      return sendError(res, 400, "You cannot change your own role.");
    }

    const users = db.collection("user");
    const target = await users.findOne({ _id: targetId });

    if (!target) return sendError(res, 404, "User not found.");

    // Never allow the platform to lose its last admin.
    if (target.role === "admin" && newRole !== "admin") {
      const adminCount = await users.countDocuments({ role: "admin" });
      if (adminCount <= 1) {
        return sendError(res, 400, "You cannot demote the last admin.");
      }
    }

    await users.updateOne(
      { _id: targetId },
      { $set: { role: newRole, updatedAt: new Date() } },
    );

    // If the user becomes a doctor, create a draft profile so the doctor
    // dashboard has something to edit. It still needs admin verification.
    if (newRole === "doctor") {
      const existingProfile = await db
        .collection("doctors")
        .findOne({ userId: targetId });

      if (!existingProfile) {
        await db.collection("doctors").insertOne({
          userId: targetId,
          name: target.name,
          email: target.email,
          image: target.image || null,
          specialization: "",
          qualifications: "",
          experienceYears: 0,
          consultationFee: 50,
          hospital: "",
          bio: "",
          availableDays: [],
          availableSlots: [],
          rating: 0,
          reviewCount: 0,
          verificationStatus: "pending",
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
    }

    // If the user is no longer a doctor, hide the profile from the public.
    if (newRole !== "doctor") {
      await db
        .collection("doctors")
        .updateOne(
          { userId: targetId },
          { $set: { verificationStatus: "suspended", updatedAt: new Date() } },
        );
    }

    await createNotification(
      targetId,
      "Account role updated",
      `An administrator changed your role to ${newRole}.`,
      "/dashboard",
      "account",
    );

    return res.json({ message: `Role changed to ${newRole}.` });
  } catch (error) {
    console.error("PATCH user role error:", error);
    return sendError(res, 500, "Could not change the role.");
  }
});

// PATCH /api/admin/users/:id/status — block or unblock a user.
app.patch("/api/admin/users/:id/status", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const targetId = toObjectId(req.params.id);
    const status = cleanText(req.body?.status, 20).toLowerCase();

    if (!targetId) return sendError(res, 400, "Invalid user id.");
    if (!["active", "blocked"].includes(status)) {
      return sendError(res, 400, "Invalid status.");
    }

    if (sameId(targetId, req.user.id)) {
      return sendError(res, 400, "You cannot block your own account.");
    }

    const users = db.collection("user");
    const target = await users.findOne({ _id: targetId });

    if (!target) return sendError(res, 404, "User not found.");

    if (target.role === "admin" && status === "blocked") {
      const adminCount = await users.countDocuments({ role: "admin", status: { $ne: "blocked" } });
      if (adminCount <= 1) {
        return sendError(res, 400, "You cannot block the last active admin.");
      }
    }

    await users.updateOne(
      { _id: targetId },
      { $set: { status, updatedAt: new Date() } },
    );

    // Blocked users should lose their existing sessions immediately.
    if (status === "blocked") {
      await db.collection("session").deleteMany({ userId: targetId });
      await db
        .collection("doctors")
        .updateOne(
          { userId: targetId },
          { $set: { verificationStatus: "suspended", updatedAt: new Date() } },
        );
    }

    return res.json({ message: `User ${status === "blocked" ? "blocked" : "unblocked"}.` });
  } catch (error) {
    console.error("PATCH user status error:", error);
    return sendError(res, 500, "Could not update the user status.");
  }
});

// ============================================================
// 22. ADMIN APIs — DOCTOR MANAGEMENT
// ============================================================

// GET /api/admin/doctors
app.get("/api/admin/doctors", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const search = cleanText(req.query.search, 100);
    const status = cleanText(req.query.status, 20);
    const sort = cleanText(req.query.sort, 20) || "newest";

    const filter = {};

    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { name: pattern },
        { email: pattern },
        { specialization: pattern },
        { hospital: pattern },
      ];
    }
    if (status && status !== "all") filter.verificationStatus = status;

    const sortOptions = {
      newest: { createdAt: -1 },
      rating: { rating: -1 },
      fee_asc: { consultationFee: 1 },
      fee_desc: { consultationFee: -1 },
    };

    const doctors = db.collection("doctors");
    const total = await doctors.countDocuments(filter);
    const items = await doctors
      .find(filter)
      .sort(sortOptions[sort] || sortOptions.newest)
      .skip(skip)
      .limit(limit)
      .toArray();

    return res.json(paginationResult(items, total, page, limit));
  } catch (error) {
    console.error("GET admin doctors error:", error);
    return sendError(res, 500, "Could not load doctors.");
  }
});

// PATCH /api/admin/doctors/:id/verify
app.patch(
  "/api/admin/doctors/:id/verify",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    try {
      const doctorId = toObjectId(req.params.id);
      const status = cleanText(req.body?.verificationStatus, 20);

      if (!doctorId) return sendError(res, 400, "Invalid doctor id.");
      if (!["verified", "rejected", "pending"].includes(status)) {
        return sendError(res, 400, "Invalid verification status.");
      }

      const doctors = db.collection("doctors");
      const doctor = await doctors.findOne({ _id: doctorId });

      if (!doctor) return sendError(res, 404, "Doctor not found.");

      // A doctor cannot be verified before filling the important fields.
      if (status === "verified") {
        if (
          !doctor.specialization ||
          !doctor.hospital ||
          doctor.availableDays.length === 0 ||
          doctor.availableSlots.length === 0
        ) {
          return sendError(
            res,
            400,
            "The doctor must complete their profile and availability first.",
          );
        }
      }

      await doctors.updateOne(
        { _id: doctorId },
        { $set: { verificationStatus: status, updatedAt: new Date() } },
      );

      await createNotification(
        doctor.userId,
        "Verification update",
        `Your doctor profile is now ${status}.`,
        "/dashboard/doctor/profile",
        "account",
      );

      return res.json({ message: `Doctor ${status}.` });
    } catch (error) {
      console.error("PATCH doctor verify error:", error);
      return sendError(res, 500, "Could not update verification.");
    }
  },
);

// DELETE /api/admin/doctors/:id — admin removes a doctor profile.
app.delete("/api/admin/doctors/:id", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const doctorId = toObjectId(req.params.id);
    if (!doctorId) return sendError(res, 400, "Invalid doctor id.");

    const doctor = await db.collection("doctors").findOne({ _id: doctorId });
    if (!doctor) return sendError(res, 404, "Doctor not found.");

    const activeAppointments = await db.collection("appointments").countDocuments({
      doctorUserId: doctor.userId,
      status: { $in: ["pending", "approved"] },
    });

    if (activeAppointments > 0) {
      return sendError(
        res,
        400,
        "This doctor still has active appointments and cannot be removed.",
      );
    }

    await db.collection("doctors").deleteOne({ _id: doctorId });

    return res.json({ message: "Doctor profile removed." });
  } catch (error) {
    console.error("DELETE admin doctor error:", error);
    return sendError(res, 500, "Could not remove the doctor.");
  }
});

// ============================================================
// 23. ADMIN APIs — APPOINTMENT MANAGEMENT
// ============================================================

app.get("/api/admin/appointments", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const search = cleanText(req.query.search, 100);
    const status = cleanText(req.query.status, 20);
    const paymentStatus = cleanText(req.query.paymentStatus, 20);
    const sort = cleanText(req.query.sort, 20) || "newest";

    const filter = {};

    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { patientName: pattern },
        { patientEmail: pattern },
        { doctorName: pattern },
        { specialization: pattern },
      ];
    }
    if (status && status !== "all") filter.status = status;
    if (paymentStatus && paymentStatus !== "all") filter.paymentStatus = paymentStatus;

    const sortOptions = {
      newest: { createdAt: -1 },
      oldest: { createdAt: 1 },
      date_asc: { date: 1, time: 1 },
      date_desc: { date: -1, time: -1 },
    };

    const appointments = db.collection("appointments");
    const total = await appointments.countDocuments(filter);
    const items = await appointments
      .find(filter)
      .sort(sortOptions[sort] || sortOptions.newest)
      .skip(skip)
      .limit(limit)
      .toArray();

    return res.json(paginationResult(items, total, page, limit));
  } catch (error) {
    console.error("GET admin appointments error:", error);
    return sendError(res, 500, "Could not load appointments.");
  }
});

// ============================================================
// 24. ADMIN APIs — PAYMENT MANAGEMENT
// ============================================================

app.get("/api/admin/payments", verifyToken, verifyAdmin, async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const search = cleanText(req.query.search, 100);
    const status = cleanText(req.query.status, 20);
    const sort = cleanText(req.query.sort, 20) || "newest";

    const filter = {};

    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { patientName: pattern },
        { patientEmail: pattern },
        { doctorName: pattern },
        { sessionId: pattern },
      ];
    }
    if (status && status !== "all") filter.status = status;

    const sortOptions = {
      newest: { createdAt: -1 },
      amount_desc: { amount: -1 },
      amount_asc: { amount: 1 },
    };

    const payments = db.collection("payments");
    const total = await payments.countDocuments(filter);
    const items = await payments
      .find(filter)
      .sort(sortOptions[sort] || sortOptions.newest)
      .skip(skip)
      .limit(limit)
      .toArray();

    const totals = await payments
      .aggregate([{ $group: { _id: "$status", total: { $sum: "$amount" } } }])
      .toArray();

    return res.json({
      ...paginationResult(items, total, page, limit),
      totals: totals.map((item) => ({ status: item._id, total: item.total })),
    });
  } catch (error) {
    console.error("GET admin payments error:", error);
    return sendError(res, 500, "Could not load payments.");
  }
});

// POST /api/admin/payments/:id/refund — refund a paid Stripe payment.
app.post(
  "/api/admin/payments/:id/refund",
  verifyToken,
  verifyAdmin,
  async (req, res) => {
    try {
      const paymentId = toObjectId(req.params.id);
      if (!paymentId) return sendError(res, 400, "Invalid payment id.");

      const payments = db.collection("payments");
      const payment = await payments.findOne({ _id: paymentId });

      if (!payment) return sendError(res, 404, "Payment not found.");
      if (payment.status !== "paid") {
        return sendError(res, 400, "Only paid payments can be refunded.");
      }
      if (!payment.paymentIntentId) {
        return sendError(res, 400, "This payment has no Stripe payment intent.");
      }

      // Seeded demo payments were never charged on Stripe (they only have a
      // fake "seed_pi_..." id), so there is nothing for Stripe to refund.
      // We still mark them as refunded so the refund workflow can be tried
      // with the demo data. Real card payments are refunded through Stripe.
      const isDemoPayment =
        payment.seeded === true || String(payment.paymentIntentId).startsWith("seed_");

      if (!isDemoPayment) {
        if (!stripe) return sendError(res, 503, "Stripe is not configured.");
        await stripe.refunds.create({ payment_intent: payment.paymentIntentId });
      }

      await payments.updateOne(
        { _id: paymentId },
        { $set: { status: "refunded", refundedAt: new Date(), updatedAt: new Date() } },
      );

      await db
        .collection("appointments")
        .updateOne(
          { _id: payment.appointmentId },
          { $set: { paymentStatus: "refunded", updatedAt: new Date() } },
        );

      await createNotification(
        payment.patientId,
        "Payment refunded",
        `Your payment of $${payment.amount} was refunded.`,
        "/dashboard/patient/payments",
        "payment",
      );

      return res.json({ message: "Payment refunded." });
    } catch (error) {
      console.error("Refund error:", error);
      return sendError(res, 500, "Could not refund the payment.");
    }
  },
);

// ============================================================
// 25. IMAGE UPLOAD (ImgBB) — bonus feature
// ============================================================

app.post("/api/uploads/image", verifyToken, async (req, res) => {
  try {
    if (!process.env.IMGBB_API_KEY) {
      return sendError(res, 503, "Image upload is not configured.");
    }

    const image = req.body?.image;

    if (
      typeof image !== "string" ||
      !/^data:image\/(?:png|jpe?g|webp);base64,/i.test(image)
    ) {
      return sendError(res, 400, "Please send a PNG, JPG or WebP image.");
    }

    const base64 = image.slice(image.indexOf(",") + 1).replace(/\s+/g, "");

    if (
      !base64 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) ||
      base64.length > 3_000_000
    ) {
      return sendError(
        res,
        400,
        "That image is too large or invalid. Please use one under 2 MB.",
      );
    }

    const form = new FormData();
    form.append("image", base64);

    const response = await fetch(
      `https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`,
      { method: "POST", body: form },
    );

    const data = await response.json();

    if (!data.success) {
      console.error(
        "ImgBB upload rejected:",
        data?.error?.message || `HTTP ${response.status}`,
      );
      return sendError(
        res,
        502,
        "The image service rejected the upload. Please try a different image or try again later.",
      );
    }

    // Validate the returned URL too: only https links may be stored/served.
    const url = cleanImageUrl(data.data?.url);
    if (!url) return sendError(res, 502, "The image service returned an invalid URL.");

    return res.json({ url });
  } catch (error) {
    console.error("Image upload error:", error);
    return sendError(res, 500, "Could not upload the image.");
  }
});

// ============================================================
// 26. NOTIFICATIONS — bonus feature
// ============================================================

app.get("/api/notifications", verifyToken, async (req, res) => {
  try {
    const items = await db
      .collection("notifications")
      .find({ userId: req.user.id })
      .sort({ createdAt: -1 })
      .limit(10)
      .toArray();

    const unread = await db
      .collection("notifications")
      .countDocuments({ userId: req.user.id, read: false });

    return res.json({ items, unread });
  } catch (error) {
    console.error("GET notifications error:", error);
    return sendError(res, 500, "Could not load notifications.");
  }
});

app.patch("/api/notifications/read-all", verifyToken, async (req, res) => {
  try {
    await db
      .collection("notifications")
      .updateMany({ userId: req.user.id, read: false }, { $set: { read: true } });

    return res.json({ message: "Notifications marked as read." });
  } catch (error) {
    console.error("PATCH notifications error:", error);
    return sendError(res, 500, "Could not update notifications.");
  }
});

// ============================================================
// 27. 404 + GLOBAL ERROR HANDLER
// ============================================================

app.use((req, res) => {
  return res.status(404).json({ message: "API route not found." });
});

app.use((error, req, res, next) => {
  console.error("Unhandled error:", error);

  if (error.type === "entity.too.large") {
    return res.status(413).json({ message: "The request body is too large." });
  }

  return res.status(500).json({ message: "Something went wrong on the server." });
});

// ============================================================
// 28. START THE SERVER (only after MongoDB is connected)
// ============================================================

async function startServer() {
  try {
    await connectToMongoDB();

    app.listen(PORT, () => {
      console.log(`🚀 MediBook API listening on http://localhost:${PORT}`);
      console.log(`🌐 Allowed client origin: ${CLIENT_URL}`);
    });
  } catch (error) {
    console.error("❌ Failed to start the server.");
    console.error(error);
    process.exit(1);
  }
}

startServer();
