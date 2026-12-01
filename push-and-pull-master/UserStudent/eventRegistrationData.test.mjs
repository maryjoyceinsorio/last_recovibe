import test from "node:test";
import assert from "node:assert/strict";

import {
  isRegistrationCounted,
  isRegistrationActive,
  mergeRegistrationMapsByUid,
  mergeUserRegistrationMaps,
  registrationCountDelta,
} from "./eventRegistrationData.js";

test("registration sources merge by UID and retain the newest cancellation", () => {
  const merged = mergeRegistrationMapsByUid(
    { student1: { uid: "student1", status: "registered", at: 100 } },
    { student1: { uid: "student1", status: "cancelled", at: 200 } },
  );

  assert.equal(Object.keys(merged).length, 1);
  assert.equal(merged.student1.status, "cancelled");
  assert.equal(isRegistrationActive(merged.student1), false);
});

test("registration sources use ISO timestamps to retain the latest student action", () => {
  const merged = mergeRegistrationMapsByUid(
    {
      student1: {
        uid: "student1",
        status: "registered",
        at: "2026-12-01T10:00:00Z",
      },
    },
    {
      student1: {
        uid: "student1",
        status: "cancelled",
        at: "2026-12-01T11:00:00Z",
      },
    },
  );

  assert.equal(merged.student1.status, "cancelled");
  assert.equal(isRegistrationCounted(merged.student1), false);
});

test("user registration maps preserve distinct events for one UID", () => {
  const firestore = new Map([
    ["event1", { uid: "student1", status: "registered", at: 100 }],
    ["event2", { uid: "student1", status: "registered", at: 100 }],
  ]);
  const rtdb = new Map([
    ["event1", { uid: "student1", status: "cancelled", at: 200 }],
  ]);

  const merged = mergeUserRegistrationMaps(firestore, rtdb);

  assert.equal(merged.size, 2);
  assert.equal(merged.get("event1").status, "cancelled");
  assert.equal(merged.get("event2").status, "registered");
});

test("legacy true-valued registrations normalize to active UID records", () => {
  const merged = mergeRegistrationMapsByUid({ student1: true });

  assert.equal(merged.student1.uid, "student1");
  assert.equal(isRegistrationActive(merged.student1), true);
});

test("attendance sources retain the most recent check-in by UID", () => {
  const merged = mergeRegistrationMapsByUid(
    { student1: { uid: "student1", scannedAt: 100 } },
    { student1: { uid: "student1", scannedAt: 200 } },
  );

  assert.equal(merged.student1.scannedAt, 200);
});

test("registeredCount deltas follow Super Admin cancellation filtering", () => {
  assert.equal(isRegistrationCounted({ status: "registered" }), true);
  assert.equal(isRegistrationCounted({ status: "registered", cancelledAt: 123 }), false);
  assert.equal(isRegistrationCounted({ status: "declined" }), true);
  assert.equal(registrationCountDelta(null, { status: "registered" }), 1);
  assert.equal(
    registrationCountDelta({ status: "registered" }, { status: "cancelled" }),
    -1,
  );
  assert.equal(
    registrationCountDelta({ status: "registered" }, { status: "registered" }),
    0,
  );
});
