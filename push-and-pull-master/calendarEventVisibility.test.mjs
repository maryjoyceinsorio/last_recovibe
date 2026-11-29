import test from "node:test";
import assert from "node:assert/strict";
import {
  CALENDAR_EVENT_OVERRIDES_KEY,
  isCalendarEventActive,
  isInactiveCalendarEvent,
  recordCalendarEventOverride,
  readCalendarEventOverrides,
} from "./calendarEventVisibility.mjs";

function createStorage() {
  const values = new Map();
  return {
    getItem(key) {
      return values.get(key) || null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
  };
}

test("inactive statuses are checked across both status fields", () => {
  for (const status of ["cancelled", "CANCELED", "deleted", "rejected", "Disapproved", "draft"]) {
    assert.equal(isInactiveCalendarEvent({ status }), true, status);
  }
  assert.equal(isInactiveCalendarEvent({ status: "published", approvalStatus: " ReJeCtEd " }), true);
  assert.equal(isInactiveCalendarEvent({ status: "published", approvalStatus: "approved" }), false);
  assert.equal(isInactiveCalendarEvent({ isDeleted: true }), true);
});

test("holiday entries remain visible", () => {
  assert.equal(isCalendarEventActive({ id: "holiday:2025-01-01", isHoliday: true, status: "Holiday" }, {}), true);
});

test("stored cancellation and deletion overrides hide stale event copies", () => {
  const storage = createStorage();
  recordCalendarEventOverride("cancelled-id", { status: "cancelled" }, storage);
  recordCalendarEventOverride("deleted-id", { status: "deleted", isDeleted: true }, storage);

  const overrides = readCalendarEventOverrides(storage);
  assert.equal(overrides["cancelled-id"].status, "cancelled");
  assert.equal(isCalendarEventActive({ id: "cancelled-id", status: "published" }, overrides), false);
  assert.equal(isCalendarEventActive({ id: "deleted-id", status: "published" }, overrides), false);
  assert.equal(isCalendarEventActive({ id: "active-id", status: "published" }, overrides), true);
  assert.ok(storage.getItem(CALENDAR_EVENT_OVERRIDES_KEY));
});
