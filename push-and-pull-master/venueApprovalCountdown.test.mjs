import test from "node:test";
import assert from "node:assert/strict";
import { getVenueApprovalTimerMarkup } from "./venueApprovalCountdown.mjs";

test("renders a live venue countdown only for pending venue approvals", () => {
  const markup = getVenueApprovalTimerMarkup({
    approvalStage: "venue",
    approvalDeadline: Date.now() + 60_000,
    status: "pending",
  });
  assert.match(markup, /data-venue-approval-countdown=/);
  assert.match(markup, /Auto-approval in/);
  assert.equal(getVenueApprovalTimerMarkup({
    approvalStage: "venue",
    approvalDeadline: Date.now() + 60_000,
    status: "approved",
  }), "");
});

test("shows manual conflict review instead of a countdown for venue conflicts", () => {
  const markup = getVenueApprovalTimerMarkup({
    approvalStage: "venue",
    approvalDeadline: Date.now() - 60_000,
    status: "pending",
    venueConflictReview: true,
  });
  assert.match(markup, /Manual conflict review/);
  assert.doesNotMatch(markup, /data-venue-approval-countdown=/);
});
