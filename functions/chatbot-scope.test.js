const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isOpenAudience,
  organizationValues,
  validateChatbotScope,
} = require("./chatbot-scope");

test("collects organization identifiers and membership values", () => {
  assert.deepEqual(
    organizationValues(
      {
        organizationCode: " eng ",
        StudentOrgs: [{ orgId: "CSC", name: "Computer Society" }],
        memberships: { MATH: true },
      },
      ["organizationCode", "StudentOrgs", "memberships"],
    ),
    ["ENG", "CSC", "COMPUTER SOCIETY", "MATH"],
  );
});

test("allows public and mixed events regardless of organization affiliation", () => {
  for (const targetAudience of ["Open for All", "Public", "University-Wide", "Mixed", "Mixed Audience"]) {
    assert.equal(isOpenAudience({ targetAudience }), true);
    assert.equal(
      validateChatbotScope(
        "Tell me about Campus Expo",
        [{ name: "Campus Expo", targetAudience, organizationCode: "ENG" }],
        [],
      ).allowed,
      true,
    );
  }
});

test("allows an affiliated organization and blocks an unrelated one", () => {
  const event = { name: "Engineering Night", organizationCode: "ENG" };
  assert.equal(
    validateChatbotScope("Tell me about Engineering Night", [event], ["ENG"]).allowed,
    true,
  );
  const denied = validateChatbotScope(
    "Tell me about Engineering Night",
    [event],
    ["CSC"],
  );
  assert.equal(denied.allowed, false);
  assert.match(denied.message, /not related to your affiliated organization/);
});

test("blocks an out-of-scope organization referenced through event audience fields", () => {
  const result = validateChatbotScope(
    "What can I ask about Computer Society?",
    [{ name: "Spring Gathering", targetOrganizations: ["Computer Society"] }],
    ["Engineering Society"],
  );
  assert.equal(result.allowed, false);
});

test("does not restrict unrelated questions or events without organization scope", () => {
  assert.equal(validateChatbotScope("How do I register?", [], []).allowed, true);
  assert.equal(
    validateChatbotScope("Tell me about Campus Expo", [{ name: "Campus Expo" }], []).allowed,
    true,
  );
});
