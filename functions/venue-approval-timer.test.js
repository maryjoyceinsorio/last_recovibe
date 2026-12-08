"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getVenueApprovalDeadline,
  hasApprovedVenueConflict,
  isPendingVenueApproval,
  isVenueApprovalStage,
} = require("./venue-approval-timer");

test("recognizes the current venue approver stage aliases", () => {
  assert.equal(isVenueApprovalStage({ id: "sir_abelida" }), true);
  assert.equal(isVenueApprovalStage({ label: "Venue Approver" }), true);
  assert.equal(isVenueApprovalStage({ label: "Organization Adviser" }), false);
});

test("only expires a pending event while its current stage is the venue stage", () => {
  const event = {
    status: "pending",
    approvalStage: "venue",
    approvalCurrentStage: "sir_abelida",
    approvalCurrentStep: 2,
    approvalStages: [
      { id: "org_adv", step: 1, status: "approved" },
      { id: "sir_abelida", step: 2, status: "waiting" },
    ],
    approvalHistory: [{ stage: "org_adv", decision: "approved" }],
  };
  assert.equal(isPendingVenueApproval(event), true);
  assert.equal(isPendingVenueApproval({ ...event, status: "approved" }), false);
  assert.equal(isPendingVenueApproval({
    ...event,
    approvalCurrentStage: "org_adv",
    approvalCurrentStep: 1,
  }), false);
  assert.equal(isPendingVenueApproval({
    ...event,
    approvalHistory: [...event.approvalHistory, { stage: "sir_abelida", decision: "approved" }],
  }), false);
});

test("computes deadlines in minutes and validates short test durations", () => {
  assert.equal(getVenueApprovalDeadline(1000, 1), 61000);
  assert.throws(() => getVenueApprovalDeadline(1000, 0), RangeError);
});

test("detects only overlapping approved events at the same venue", () => {
  const event = {
    id: "new",
    venue: "AVR1 | PUP Biñan",
    date: "2026-12-10",
    timeStart: "10:00 AM",
    timeEnd: "11:00 AM",
  };
  const approved = {
    id: "old",
    status: "approved",
    venue: "avr1 | pup biñan",
    date: "2026-12-10",
    timeStart: "10:30 AM",
    timeEnd: "11:30 AM",
  };
  assert.equal(hasApprovedVenueConflict(event, [approved]), true);
  assert.equal(hasApprovedVenueConflict(event, [{
    ...approved,
    status: "pending",
    approvalStatus: "approved",
  }]), true);
  assert.equal(hasApprovedVenueConflict(event, [{ ...approved, status: "pending" }]), false);
  assert.equal(hasApprovedVenueConflict(event, [{ ...approved, timeStart: "11:00 AM", timeEnd: "12:00 PM" }]), false);
  assert.equal(hasApprovedVenueConflict({ ...event, timeStart: "", timeEnd: "" }, []), true);
});
