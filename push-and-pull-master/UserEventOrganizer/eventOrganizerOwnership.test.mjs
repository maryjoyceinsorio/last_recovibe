import assert from "node:assert/strict";
import test from "node:test";
import { eventBelongsToCurrentAccount } from "./eventOrganizerOwnership.js";

test("matches the current EO UID and rejects another UID in the same organization", () => {
  const user = { uid: "current-eo", email: "current@example.com" };

  assert.equal(
    eventBelongsToCurrentAccount(
      { organizerUid: "current-eo", organizationCode: "CSC" },
      user,
    ),
    true,
  );
  assert.equal(
    eventBelongsToCurrentAccount(
      { organizerUid: "other-eo", organizationCode: "CSC" },
      user,
    ),
    false,
  );
});

test("uses email only when no owner UID is recorded", () => {
  const user = { uid: "current-eo", email: "current@example.com" };

  assert.equal(
    eventBelongsToCurrentAccount(
      { organizerEmail: "CURRENT@example.com" },
      user,
    ),
    true,
  );
  assert.equal(
    eventBelongsToCurrentAccount(
      {
        organizerUid: "other-eo",
        organizerEmail: "current@example.com",
      },
      user,
    ),
    false,
  );
});

test("does not treat organization-only events as account-owned", () => {
  assert.equal(
    eventBelongsToCurrentAccount(
      { organizationCode: "CSC", organization: "Campus Student Council" },
      { uid: "current-eo", email: "current@example.com" },
    ),
    false,
  );
});
