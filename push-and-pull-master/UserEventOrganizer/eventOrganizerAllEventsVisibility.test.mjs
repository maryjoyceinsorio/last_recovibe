import assert from "node:assert/strict";
import test from "node:test";
import {
  getEventPhase,
  isExplicitlyCompletedEvent,
  shouldHideOtherOrganizationCancelledEvent,
} from "./eventOrganizerAllEventsVisibility.mjs";

const now = Date.parse("2026-11-26T07:00:00Z");
const eventBoundaryMillis = (event, isEnd = false) =>
  isEnd ? event.endMillis ?? null : event.startMillis ?? null;

test("classifies cancellation and completion from any loaded status field", () => {
  assert.equal(
    getEventPhase({ publicationStatus: "Canceled" }, now, eventBoundaryMillis),
    "cancelled",
  );
  assert.equal(
    getEventPhase({ eventStatus: "completed" }, now, eventBoundaryMillis),
    "completed",
  );
});

test("does not infer completion from an elapsed end time", () => {
  assert.equal(
    getEventPhase(
      { status: "active", endMillis: now - 1 },
      now,
      eventBoundaryMillis,
    ),
    "unknown",
  );
});

test("classifies only explicitly completed, non-blocked events as completed", () => {
  assert.equal(
    isExplicitlyCompletedEvent({ publicationStatus: "Completed" }),
    true,
  );
  assert.equal(
    isExplicitlyCompletedEvent({
      status: "Completed",
      publicationStatus: "Rescheduled",
    }),
    false,
  );
  assert.equal(
    isExplicitlyCompletedEvent({
      status: "Completed",
      approvalStatus: "Pending",
    }),
    false,
  );
  assert.equal(isExplicitlyCompletedEvent({ status: "Ended" }), false);
  assert.equal(
    getEventPhase(
      { status: "published", endMillis: now - 1 },
      now,
      eventBoundaryMillis,
    ),
    "unknown",
  );
});

test("classifies a live time window as ongoing rather than trusting stale status", () => {
  assert.equal(
    getEventPhase(
      { status: "active", startMillis: now + 1, endMillis: now + 1000 },
      now,
      eventBoundaryMillis,
    ),
    "upcoming",
  );
  assert.equal(
    getEventPhase(
      { status: "upcoming", startMillis: now - 1, endMillis: now + 1000 },
      now,
      eventBoundaryMillis,
    ),
    "ongoing",
  );
});

test("hides cancelled events from other organizations, including person-label sources", () => {
  const otherOrganizationEvent = {
    organizerId: "another-organizer",
    organizationCode: "OTHER",
    organizerName: "Event Organizer: Warren Ken Ducot Tuazon",
  };

  assert.equal(
    shouldHideOtherOrganizationCancelledEvent(
      otherOrganizationEvent,
      "cancelled",
      "current-user",
      "CURRENT",
    ),
    true,
  );
  assert.equal(
    shouldHideOtherOrganizationCancelledEvent(
      otherOrganizationEvent,
      "completed",
      "current-user",
      "CURRENT",
    ),
    false,
  );
});

test("keeps cancelled events owned by the current organizer or organization", () => {
  assert.equal(
    shouldHideOtherOrganizationCancelledEvent(
      { organizerUid: "current-user" },
      "cancelled",
      "current-user",
      "CURRENT",
    ),
    false,
  );
  assert.equal(
    shouldHideOtherOrganizationCancelledEvent(
      { organizationCode: "CURRENT" },
      "cancelled",
      "current-user",
      "CURRENT",
    ),
    false,
  );
});

test("uses an explicit organization code over a conflicting display label", () => {
  assert.equal(
    shouldHideOtherOrganizationCancelledEvent(
      {
        organizationCode: "OTHER",
        organizationName: "CURRENT",
      },
      "cancelled",
      "current-user",
      "CURRENT",
    ),
    true,
  );
});

test("does not hide active events from another organization", () => {
  assert.equal(
    shouldHideOtherOrganizationCancelledEvent(
      { organizationCode: "OTHER" },
      "upcoming",
      "current-user",
      "CURRENT",
    ),
    false,
  );
  assert.equal(
    shouldHideOtherOrganizationCancelledEvent(
      { organizationCode: "OTHER" },
      "ongoing",
      "current-user",
      "CURRENT",
    ),
    false,
  );
});

test("keeps completed events from other organizations visible", () => {
  assert.equal(
    shouldHideOtherOrganizationCancelledEvent(
      { organizationCode: "OTHER" },
      "completed",
      "current-user",
      "CURRENT",
    ),
    false,
  );
});
