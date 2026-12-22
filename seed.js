// ============================================================
// MediBook demo seed script
// ------------------------------------------------------------
// Run this ONCE after both servers are running:
//   1. medibook-client  -> npm run dev   (http://localhost:3000)
//   2. MediBook-Server  -> npm run dev   (http://localhost:5000)
//   3. MediBook-Server  -> npm run seed
//
// It creates real Better Auth accounts (so the demo logins work),
// then fills the app collections with realistic demo data.
// ============================================================

import "dotenv/config";
import { MongoClient } from "mongodb";

const CLIENT_URL = process.env.CLIENT_URL || "http://localhost:3000";
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "")
  .split(",")
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);

const client = new MongoClient(process.env.MONGODB_URI);

const DEMO_PASSWORD = "MediBook@123";

// ------------------------------------------------------------
// Demo accounts
// ------------------------------------------------------------

const adminAccount = {
  name: "MediBook Admin",
  email: "admin@medibook.com",
  role: "admin",
};

const patientAccounts = [
  { name: "Alex Morgan", email: "patient@medibook.com", phone: "+1 555 010 1001" },
  { name: "Nadia Islam", email: "nadia@medibook.com", phone: "+1 555 010 1002" },
  { name: "Chris Bennett", email: "chris@medibook.com", phone: "+1 555 010 1003" },
];

const doctorAccounts = [
  {
    name: "Sarah Mitchell",
    email: "sarah.mitchell@medibook.com",
    specialization: "Cardiologist",
    qualifications: "MBBS, MD (Cardiology), FACC",
    experienceYears: 12,
    consultationFee: 150,
    hospital: "St. Mary Medical Center",
    bio: "Dr. Sarah Mitchell is a board-certified cardiologist who focuses on preventive heart care, hypertension and women's cardiac health. She is known for explaining complex heart conditions in a calm, practical way.",
    availableDays: ["Monday", "Tuesday", "Thursday", "Friday"],
    availableSlots: ["09:00", "09:30", "10:00", "10:30", "11:00", "14:00", "14:30", "15:00"],
  },
  {
    name: "James Carter",
    email: "james.carter@medibook.com",
    specialization: "Dermatologist",
    qualifications: "MBBS, MD (Dermatology)",
    experienceYears: 9,
    consultationFee: 120,
    hospital: "Cedar Skin & Laser Clinic",
    bio: "Dr. James Carter treats acne, eczema, pigmentation and hair loss. He combines evidence-based dermatology with a gentle, realistic approach to skin care.",
    availableDays: ["Monday", "Wednesday", "Friday", "Saturday"],
    availableSlots: ["10:00", "10:30", "11:00", "11:30", "15:00", "15:30", "16:00"],
  },
  {
    name: "Ayesha Rahman",
    email: "ayesha.rahman@medibook.com",
    specialization: "Pediatrician",
    qualifications: "MBBS, FCPS (Pediatrics)",
    experienceYears: 7,
    consultationFee: 90,
    hospital: "Little Steps Children's Hospital",
    bio: "Dr. Ayesha Rahman cares for newborns, children and teenagers. Parents appreciate her patient explanations about growth, nutrition, vaccinations and common childhood illnesses.",
    availableDays: ["Tuesday", "Wednesday", "Thursday", "Saturday"],
    availableSlots: ["09:00", "09:30", "10:00", "10:30", "11:30", "12:00"],
  },
  {
    name: "Daniel Kim",
    email: "daniel.kim@medibook.com",
    specialization: "Orthopedic Surgeon",
    qualifications: "MBBS, MS (Orthopedics)",
    experienceYears: 15,
    consultationFee: 180,
    hospital: "Northside Orthopedic Institute",
    bio: "Dr. Daniel Kim specializes in sports injuries, joint replacement and minimally invasive knee surgery. He has treated professional athletes and weekend runners alike.",
    availableDays: ["Monday", "Tuesday", "Thursday"],
    availableSlots: ["08:30", "09:00", "09:30", "13:00", "13:30", "14:00"],
  },
  {
    name: "Emily Chen",
    email: "emily.chen@medibook.com",
    specialization: "Neurologist",
    qualifications: "MBBS, DM (Neurology)",
    experienceYears: 11,
    consultationFee: 160,
    hospital: "Riverbank Neuroscience Center",
    bio: "Dr. Emily Chen evaluates migraines, seizures, neuropathy and memory concerns. Her clinic is designed to make neurological assessments feel unhurried and clear.",
    availableDays: ["Tuesday", "Wednesday", "Friday"],
    availableSlots: ["10:00", "10:30", "11:00", "14:30", "15:00", "15:30"],
  },
  {
    name: "Michael Ross",
    email: "michael.ross@medibook.com",
    specialization: "General Physician",
    qualifications: "MBBS, MD (Internal Medicine)",
    experienceYears: 6,
    consultationFee: 70,
    hospital: "MediBook Family Clinic",
    bio: "Dr. Michael Ross is your first stop for everyday health concerns — fevers, infections, blood pressure checks, lifestyle advice and annual health reviews.",
    availableDays: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],
    availableSlots: ["09:00", "09:30", "10:00", "11:00", "11:30", "16:00", "16:30"],
  },
  {
    name: "Priya Nair",
    email: "priya.nair@medibook.com",
    specialization: "Gynecologist",
    qualifications: "MBBS, MS (Obstetrics & Gynecology)",
    experienceYears: 10,
    consultationFee: 130,
    hospital: "Bloom Women's Health",
    bio: "Dr. Priya Nair supports women through every stage of life, including pregnancy care, fertility questions, PCOS and menopause. Her consultations are private and judgement-free.",
    availableDays: ["Monday", "Wednesday", "Thursday", "Saturday"],
    availableSlots: ["09:30", "10:00", "10:30", "11:00", "13:30", "14:00"],
  },
  {
    name: "Omar Haddad",
    email: "omar.haddad@medibook.com",
    specialization: "Psychiatrist",
    qualifications: "MBBS, MRCPsych",
    experienceYears: 8,
    consultationFee: 110,
    hospital: "Quiet Mind Behavioral Health",
    bio: "Dr. Omar Haddad works with adults experiencing anxiety, depression, burnout and sleep problems. He offers a warm, structured approach that combines therapy and medication when needed.",
    availableDays: ["Tuesday", "Thursday", "Friday", "Saturday"],
    availableSlots: ["11:00", "11:30", "12:00", "15:00", "15:30", "16:00"],
  },
];

// ------------------------------------------------------------
// Small date helpers
// ------------------------------------------------------------

function dateOffset(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dayName(dateString) {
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

// Walk forward until we find a day the doctor actually works.
function availableDate(doctor, startOffset) {
  for (let i = startOffset; i < startOffset + 40; i += 1) {
    const date = dateOffset(i);
    if (doctor.availableDays.includes(dayName(date))) return date;
  }
  return dateOffset(startOffset);
}

function pastDateForDoctor(doctor, seed) {
  // Start 6 days ago and walk backwards to a working day.
  for (let i = 6 + seed; i < 6 + seed + 40; i += 1) {
    const date = dateOffset(-i);
    if (doctor.availableDays.includes(dayName(date))) return date;
  }
  return dateOffset(-7);
}

// ------------------------------------------------------------
// Create a Better Auth account through the real sign-up endpoint.
// This is why the demo passwords actually work.
// ------------------------------------------------------------

async function ensureAccount({ name, email }) {
  // Better Auth checks the Origin header on every state-changing request
  // (CSRF protection). A Node script has no browser origin, so we send the
  // same origin the frontend uses.
  const response = await fetch(`${CLIENT_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: CLIENT_URL },
    body: JSON.stringify({ name, email, password: DEMO_PASSWORD }),
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const message = JSON.stringify(body);

    // 422 / USER_ALREADY_EXISTS simply means the account exists already.
    if (
      response.status === 422 ||
      response.status === 400 ||
      message.includes("already exists")
    ) {
      console.log(`   ↺ account already exists: ${email}`);
    } else {
      throw new Error(`Could not create ${email}: ${response.status} ${message}`);
    }
  } else {
    console.log(`   ✓ created account: ${email}`);
  }
}

// ------------------------------------------------------------
// Main seed
// ------------------------------------------------------------

async function seed() {
  await client.connect();
  const db = client.db("MediBook");
  console.log("✅ Connected to MongoDB");

  // 1. Create the real login accounts -------------------------
  console.log("👤 Creating demo accounts...");
  await ensureAccount(adminAccount);
  for (const patient of patientAccounts) await ensureAccount(patient);
  for (const doctor of doctorAccounts) await ensureAccount(doctor);

  // 2. Read their MongoDB user documents ---------------------
  const users = db.collection("user");

  const adminUser = await users.findOne({ email: adminAccount.email });
  if (!adminUser) throw new Error("Admin account was not created.");

  await users.updateOne(
    { _id: adminUser._id },
    {
      $set: {
        role: "admin",
        status: "active",
        updatedAt: new Date(),
      },
    },
  );

  const patientDocs = [];

  for (const account of patientAccounts) {
    const user = await users.findOne({ email: account.email });
    if (!user) throw new Error(`Missing patient account: ${account.email}`);

    await users.updateOne(
      { _id: user._id },
      {
        $set: {
          role: "patient",
          status: "active",
          phone: account.phone,
          updatedAt: new Date(),
        },
      },
    );

    patientDocs.push(user);
  }

  // 3. Doctor profiles ---------------------------------------
  console.log("🩺 Seeding doctor profiles...");
  const doctorsCollection = db.collection("doctors");
  const doctors = [];

  for (const account of doctorAccounts) {
    const user = await users.findOne({ email: account.email });
    if (!user) throw new Error(`Missing doctor account: ${account.email}`);

    await users.updateOne(
      { _id: user._id },
      {
        $set: { role: "doctor", status: "active", updatedAt: new Date() },
      },
    );

    await doctorsCollection.updateOne(
      { userId: user._id },
      {
        $set: {
          userId: user._id,
          name: account.name,
          email: account.email,
          image: null,
          specialization: account.specialization,
          qualifications: account.qualifications,
          experienceYears: account.experienceYears,
          consultationFee: account.consultationFee,
          hospital: account.hospital,
          bio: account.bio,
          availableDays: account.availableDays,
          availableSlots: account.availableSlots,
          rating: 0,
          reviewCount: 0,
          verificationStatus: "verified",
          updatedAt: new Date(),
        },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true },
    );

    const doctorDoc = await doctorsCollection.findOne({ userId: user._id });
    doctors.push({ ...doctorDoc, account });
  }

  // 4. Remove only previously seeded demo activity -----------
  console.log("🧹 Clearing previous demo appointments/payments/reviews...");
  await db.collection("appointments").deleteMany({ seeded: true });
  await db.collection("payments").deleteMany({ seeded: true });
  await db.collection("reviews").deleteMany({ seeded: true });
  await db.collection("notifications").deleteMany({ seeded: true });

  const appointments = [];
  const payments = [];
  const reviews = [];

  const reviewComments = [
    "The appointment started on time and every question was answered patiently. I left with a clear plan.",
    "A very calm and thorough consultation. The follow-up notes were easy to understand.",
    "Dr. explained the diagnosis with real care and never made me feel rushed.",
    "Booking was simple and the clinic experience was excellent from start to finish.",
    "I appreciated the honest advice and the practical next steps. Highly recommended.",
  ];

  // 5. Completed appointments + reviews ----------------------
  console.log("📅 Seeding completed appointments and reviews...");

  doctors.forEach((doctor, doctorIndex) => {
    const reviewCount = 3;

    for (let i = 0; i < reviewCount; i += 1) {
      // Spread completed visits across the last ~6 months so the
      // revenue chart has something meaningful to show.
      const pastOffset = 12 + doctorIndex * 5 + i * 55;
      const date = pastDateForDoctor(doctor, pastOffset);
      const time = doctor.availableSlots[(doctorIndex + i) % doctor.availableSlots.length];
      const patient = patientDocs[(doctorIndex + i) % patientDocs.length];
      const rating = i === 2 ? 4 : 5;
      const paidAt = new Date(`${date}T12:00:00Z`);

      const appointmentId = {
        patientId: patient._id,
        patientName: patient.name,
        patientEmail: patient.email,
        doctorId: doctor._id,
        doctorUserId: doctor.userId,
        doctorName: doctor.name,
        specialization: doctor.specialization,
        hospital: doctor.hospital,
        date,
        time,
        reason: "Routine consultation and follow-up review.",
        fee: doctor.consultationFee,
        status: "completed",
        paymentStatus: "paid",
        active: true,
        seeded: true,
        createdAt: paidAt,
        updatedAt: paidAt,
      };

      appointments.push(appointmentId);

      payments.push({
        patientId: patient._id,
        patientName: patient.name,
        patientEmail: patient.email,
        doctorUserId: doctor.userId,
        doctorName: doctor.name,
        appointmentId: null, // filled after insert
        appointmentDate: date,
        appointmentTime: time,
        amount: doctor.consultationFee,
        currency: "usd",
        provider: "stripe",
        sessionId: `seed_cs_${doctorIndex}_${i}_${Date.now()}`,
        paymentIntentId: `seed_pi_${doctorIndex}_${i}`,
        status: "paid",
        paidAt,
        seeded: true,
        createdAt: paidAt,
        updatedAt: paidAt,
      });

      reviews.push({
        patientId: patient._id,
        patientName: patient.name,
        patientImage: null,
        doctorId: doctor._id,
        doctorUserId: doctor.userId,
        doctorName: doctor.name,
        appointmentId: null, // filled after insert
        rating,
        comment: reviewComments[(doctorIndex + i) % reviewComments.length],
        seeded: true,
        createdAt: new Date(`${date}T15:00:00Z`),
        updatedAt: new Date(`${date}T15:00:00Z`),
      });
    }
  });

  // 6. Upcoming appointments for the demo patient -------------
  console.log("🗓️ Seeding upcoming appointments...");

  const demoPatient = patientDocs[0];

  const upcomingPlan = [
    { doctor: doctors[0], offset: 2, status: "approved", paymentStatus: "paid" },
    { doctor: doctors[2], offset: 4, status: "approved", paymentStatus: "paid" },
    { doctor: doctors[5], offset: 6, status: "pending", paymentStatus: "pending" },
    { doctor: doctors[7], offset: 8, status: "pending", paymentStatus: "paid" },
    { doctor: doctors[3], offset: 10, status: "pending", paymentStatus: "pending" },
  ];

  upcomingPlan.forEach((plan, index) => {
    const date = availableDate(plan.doctor, plan.offset);
    const time = plan.doctor.availableSlots[index % plan.doctor.availableSlots.length];
    const createdAt = new Date();

    appointments.push({
      patientId: demoPatient._id,
      patientName: demoPatient.name,
      patientEmail: demoPatient.email,
      doctorId: plan.doctor._id,
      doctorUserId: plan.doctor.userId,
      doctorName: plan.doctor.name,
      specialization: plan.doctor.specialization,
      hospital: plan.doctor.hospital,
      date,
      time,
      reason:
        index % 2 === 0
          ? "Persistent symptoms over the last two weeks. Looking for a diagnosis and next steps."
          : "Follow-up consultation to review recent test results.",
      fee: plan.doctor.consultationFee,
      status: plan.status,
      paymentStatus: plan.paymentStatus,
      active: true,
      seeded: true,
      createdAt,
      updatedAt: createdAt,
    });

    if (plan.paymentStatus === "paid") {
      payments.push({
        patientId: demoPatient._id,
        patientName: demoPatient.name,
        patientEmail: demoPatient.email,
        doctorUserId: plan.doctor.userId,
        doctorName: plan.doctor.name,
        appointmentId: null,
        appointmentDate: date,
        appointmentTime: time,
        amount: plan.doctor.consultationFee,
        currency: "usd",
        provider: "stripe",
        sessionId: `seed_upcoming_${index}_${Date.now()}`,
        paymentIntentId: `seed_upcoming_pi_${index}`,
        status: "paid",
        paidAt: new Date(),
        seeded: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
  });

  // 7. A declined and a cancelled example ---------------------
  const declinedDate = availableDate(doctors[1], 5);
  appointments.push({
    patientId: patientDocs[1]._id,
    patientName: patientDocs[1].name,
    patientEmail: patientDocs[1].email,
    doctorId: doctors[1]._id,
    doctorUserId: doctors[1].userId,
    doctorName: doctors[1].name,
    specialization: doctors[1].specialization,
    hospital: doctors[1].hospital,
    date: declinedDate,
    time: doctors[1].availableSlots[0],
    reason: "Skin rash that has not improved with over-the-counter cream.",
    fee: doctors[1].consultationFee,
    status: "declined",
    paymentStatus: "pending",
    active: false,
    seeded: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const cancelledDate = availableDate(doctors[4], 7);
  appointments.push({
    patientId: patientDocs[2]._id,
    patientName: patientDocs[2].name,
    patientEmail: patientDocs[2].email,
    doctorId: doctors[4]._id,
    doctorUserId: doctors[4].userId,
    doctorName: doctors[4].name,
    specialization: doctors[4].specialization,
    hospital: doctors[4].hospital,
    date: cancelledDate,
    time: doctors[4].availableSlots[1],
    reason: "Recurring migraines, three episodes this month.",
    fee: doctors[4].consultationFee,
    status: "cancelled",
    paymentStatus: "pending",
    active: false,
    seeded: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  // 8. Insert everything and link the ids --------------------
  const insertedAppointments = await db
    .collection("appointments")
    .insertMany(appointments);

  // Map each seeded appointment by a simple signature so we can link payments/reviews.
  const allAppointments = await db
    .collection("appointments")
    .find({ seeded: true })
    .toArray();

  function findAppointment(patientId, doctorName, date, time) {
    return allAppointments.find(
      (item) =>
        // Compare ObjectIds as strings: two ObjectId objects are never ===.
        String(item.patientId) === String(patientId) &&
        item.doctorName === doctorName &&
        item.date === date &&
        item.time === time,
    );
  }

  const linkedPayments = [];

  for (const payment of payments) {
    const appointment = findAppointment(
      payment.patientId,
      payment.doctorName,
      payment.appointmentDate,
      payment.appointmentTime,
    );
    if (appointment) {
      linkedPayments.push({ ...payment, appointmentId: appointment._id });
    }
  }

  if (linkedPayments.length > 0) {
    await db.collection("payments").insertMany(linkedPayments);
  }

  const linkedReviews = [];

  for (const review of reviews) {
    // Reviews belong to the three completed appointments of that doctor.
    const doctorAppointments = allAppointments.filter(
      (item) =>
        item.doctorName === review.doctorName &&
        item.status === "completed" &&
        !linkedReviews.some(
          (existing) => existing.appointmentId?.toString() === item._id.toString(),
        ),
    );

    const appointment = doctorAppointments[0];
    if (appointment) {
      linkedReviews.push({ ...review, appointmentId: appointment._id });
    }
  }

  if (linkedReviews.length > 0) {
    await db.collection("reviews").insertMany(linkedReviews);
  }

  // 9. Recalculate doctor ratings ----------------------------
  for (const doctor of doctors) {
    const result = await db
      .collection("reviews")
      .aggregate([
        { $match: { doctorId: doctor._id } },
        {
          $group: {
            _id: null,
            average: { $avg: "$rating" },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray();

    await doctorsCollection.updateOne(
      { _id: doctor._id },
      {
        $set: {
          rating: result[0]?.average
            ? Math.round(result[0].average * 10) / 10
            : 0,
          reviewCount: result[0]?.count || 0,
        },
      },
    );
  }

  // 10. Welcome notifications --------------------------------
  await db.collection("notifications").insertMany([
    {
      userId: demoPatient._id,
      title: "Welcome to MediBook",
      message: "Your demo patient account is ready. Explore doctors and book your next visit.",
      link: "/doctors",
      type: "info",
      read: false,
      seeded: true,
      createdAt: new Date(),
    },
    {
      userId: doctors[0].userId,
      title: "New appointment request",
      message: "You have a new appointment waiting for confirmation.",
      link: "/dashboard/doctor/appointments",
      type: "appointment",
      read: false,
      seeded: true,
      createdAt: new Date(),
    },
  ]);

  console.log("");
  console.log("🎉 Seed complete!");
  console.log(`   Admin:   ${adminAccount.email} / ${DEMO_PASSWORD}`);
  console.log(`   Patient: ${patientAccounts[0].email} / ${DEMO_PASSWORD}`);
  console.log(`   Doctor:  ${doctorAccounts[0].email} / ${DEMO_PASSWORD}`);
  console.log(`   Doctors: ${doctors.length}`);
  console.log(`   Appointments: ${insertedAppointments.insertedCount}`);
  console.log(`   Payments: ${linkedPayments.length}`);
  console.log(`   Reviews: ${linkedReviews.length}`);
}

seed()
  .catch((error) => {
    console.error("❌ Seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await client.close();
  });
