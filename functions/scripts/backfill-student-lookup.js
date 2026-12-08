const admin = require("firebase-admin");

const PROJECT_ID = process.env.GCLOUD_PROJECT || "recovibe-v1";
const DRY_RUN = process.argv.includes("--dry-run");

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.applicationDefault(),
    projectId: PROJECT_ID,
  });
}

function normalizeStudentNumber(value) {
  return String(value || "").replace(/\s/g, "").toUpperCase();
}

function isStudentProfile(data, collectionName) {
  const role = String(data.role || data.userRole || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  return role === "student" || (collectionName === "students" && !role);
}

async function backfill() {
  const db = admin.firestore();
  const candidates = new Map();
  const ambiguousNumbers = new Set();
  const counts = {
    scanned: 0,
    eligible: 0,
    createdOrUpdated: 0,
    wouldCreateOrUpdate: 0,
    unchanged: 0,
    skipped: 0,
    conflicts: 0,
  };

  for (const collectionName of ["users", "students"]) {
    const profiles = await db.collection(collectionName).get();
    for (const snapshot of profiles.docs) {
      counts.scanned += 1;
      const data = snapshot.data() || {};
      if (!isStudentProfile(data, collectionName)) continue;

      const studentNumber = normalizeStudentNumber(
        data.studentNumber || data.student_number || data.studentNo || data.student_no || data.studentId,
      );
      const uid = String(data.uid || snapshot.id).trim();
      if (!/^\d{4}-\d{5}-BN-[01]$/.test(studentNumber) || !uid ||
        (data.uid && String(data.uid) !== uid)) {
        counts.skipped += 1;
        continue;
      }

      let authUser;
      try {
        authUser = await admin.auth().getUser(uid);
      } catch (error) {
        if (error.code === "auth/user-not-found") {
          counts.skipped += 1;
          continue;
        }
        throw error;
      }
      const email = String(authUser.email || "").trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        counts.skipped += 1;
        continue;
      }

      const candidate = { email, uid, studentNumber };
      const previous = candidates.get(studentNumber);
      if (previous && (previous.uid !== uid || previous.email !== email)) {
        candidates.delete(studentNumber);
        ambiguousNumbers.add(studentNumber);
        continue;
      }
      if (!ambiguousNumbers.has(studentNumber)) candidates.set(studentNumber, candidate);
    }
  }

  counts.conflicts = ambiguousNumbers.size;
  const batchSize = 200;
  let batch = db.batch();
  let candidatesInBatch = 0;
  for (const candidate of candidates.values()) {
    counts.eligible += 1;
    const lookupRef = db.collection("studentLookup").doc(candidate.studentNumber);
    const ownerRef = db.collection("studentLookupOwners").doc(candidate.studentNumber);
    const [existing, owner] = await Promise.all([lookupRef.get(), ownerRef.get()]);
    if (
      (owner.exists && owner.data().uid !== candidate.uid) ||
      (!owner.exists && existing.exists)
    ) {
      counts.conflicts += 1;
      continue;
    }
    if (
      existing.exists &&
      owner.exists &&
      owner.data().uid === candidate.uid &&
      String(existing.data().email || "").trim().toLowerCase() === candidate.email
    ) {
      counts.unchanged += 1;
      continue;
    }
    counts.wouldCreateOrUpdate += 1;
    if (DRY_RUN) continue;

    batch.set(lookupRef, { email: candidate.email });
    batch.set(ownerRef, { uid: candidate.uid });
    candidatesInBatch += 1;
    if (candidatesInBatch === batchSize) {
      await batch.commit();
      counts.createdOrUpdated += candidatesInBatch;
      batch = db.batch();
      candidatesInBatch = 0;
    }
  }
  if (!DRY_RUN && candidatesInBatch) {
    await batch.commit();
    counts.createdOrUpdated += candidatesInBatch;
  }

  console.log(JSON.stringify({ projectId: PROJECT_ID, dryRun: DRY_RUN, counts }, null, 2));
}

backfill()
  .catch((error) => {
    console.error("Student Number lookup backfill failed:", error);
    process.exitCode = 1;
  })
  .finally(() => admin.app().delete());
