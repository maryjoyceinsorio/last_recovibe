const PROFILE_ORGANIZATION_FIELDS = [
  "organizationCode",
  "organizationId",
  "organization_id",
  "organizationIds",
  "orgCode",
  "org_code",
  "orgId",
  "org_id",
  "organization",
  "organizationName",
  "orgName",
  "organizations",
  "orgIds",
  "assignedOrgs",
  "adviserOf",
  "courseOrganizations",
  "courseOrganization",
  "organizationMemberships",
  "memberOrganizations",
  "memberOfOrganizations",
  "StudentOrgs",
  "studentOrgs",
  "memberOf",
  "memberships",
];

const EVENT_ORGANIZATION_FIELDS = [
  "organizationCode",
  "organizationId",
  "organization_id",
  "organizationIds",
  "orgCode",
  "org_code",
  "orgId",
  "org_id",
  "organizerOrganization",
  "organization",
  "organizationName",
  "orgName",
  "organizerOrg",
  "targetOrganizations",
  "targetOrganization",
  "targetOrganizationIds",
  "targetOrganizationCodes",
  "targetOrganizationNames",
  "targetOrg",
  "targetOrgCode",
  "targetOrgs",
  "target_organizations",
  "target_organization",
  "target_organization_ids",
  "target_organization_codes",
  "target_org",
  "target_org_code",
  "target_orgs",
  "TargetOrgs",
  "StudentOrgs",
  "studentOrgs",
  "student_orgs",
  "audienceOrganizations",
  "audience_organizations",
  "partnerOrganizations",
  "partnerOrganization",
  "coOrganizerOrganizations",
  "coOrganizerOrgIds",
  "coOrganizerOrganization",
  "collaboratorOrganizations",
  "collaboratorOrgIds",
  "collaboratorOrganization",
  "collaborationOrganizations",
  "collaborationOrgIds",
  "collaborationOrganization",
  "collaboratingOrganization",
  "collaboratingOrganizations",
];

const ORGANIZATION_VALUE_FIELDS = [
  "organizationCode",
  "organizationId",
  "organization_id",
  "orgCode",
  "org_code",
  "orgId",
  "org_id",
  "code",
  "id",
  "value",
  "name",
  "label",
  "organization",
  "organizationName",
  "orgName",
];

const EVENT_NAME_FIELDS = ["name", "eventName", "title", "eventTitle"];
const OPEN_AUDIENCES = new Set([
  "all",
  "opentoall",
  "openforall",
  "public",
  "universitywide",
  "mixed",
]);

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function normalizeOrganization(value) {
  return normalizeText(value).toUpperCase();
}

function organizationValues(record, fields) {
  const values = new Set();
  const add = (value) => {
    if (Array.isArray(value)) {
      value.forEach(add);
    } else if (value && typeof value === "object") {
      const hasOrganizationFields = ORGANIZATION_VALUE_FIELDS.some((field) =>
        Object.prototype.hasOwnProperty.call(value, field),
      );
      if (hasOrganizationFields) {
        ORGANIZATION_VALUE_FIELDS.forEach((field) => add(value[field]));
      } else {
        Object.entries(value).forEach(([key, entry]) => {
          if (entry === true || (entry && typeof entry === "object")) add(key);
          add(entry);
        });
      }
    } else if (typeof value === "string" || typeof value === "number") {
      const normalized = normalizeOrganization(value);
      if (normalized) values.add(normalized);
    }
  };
  fields.forEach((field) => add(record?.[field]));
  return [...values];
}

function eventOrganizationValues(event) {
  return organizationValues(event, EVENT_ORGANIZATION_FIELDS);
}

function isOpenAudience(event) {
  if (event?.openForAll === true || event?.open_for_all === true) return true;
  const audience = normalizeText(
    event?.targetAudience ||
      event?.target_audience ||
      event?.audienceType ||
      event?.audience_type ||
      event?.audienceScope ||
      event?.scope ||
      event?.visibility ||
      event?.audience,
  ).replace(/[^a-z0-9]/g, "");
  return OPEN_AUDIENCES.has(audience) ||
    audience.includes("public") ||
    audience.includes("mixed") ||
    audience.startsWith("opentoall") ||
    audience.startsWith("openforall") ||
    audience.startsWith("universitywide");
}

function referencesValue(question, value) {
  const normalizedQuestion = normalizeText(question);
  const normalizedValue = normalizeText(value);
  if (!normalizedValue) return false;
  if (normalizedValue.length >= 4) return normalizedQuestion.includes(normalizedValue);
  return normalizedQuestion.split(/[^a-z0-9]+/).includes(normalizedValue);
}

function eventMatchesQuestion(event, question) {
  const labels = [
    ...EVENT_NAME_FIELDS.map((field) => event?.[field]),
    event?.id,
    event?.eventId,
    ...eventOrganizationValues(event),
  ].filter(Boolean);
  return labels.some((label) => referencesValue(question, label));
}

function validateChatbotScope(question, events, organizations) {
  const affiliatedOrganizations = new Set(
    organizations.map(normalizeOrganization).filter(Boolean),
  );
  const referencedEvents = events.filter((event) => eventMatchesQuestion(event, question));
  const blockedEvent = referencedEvents.find((event) => {
    if (isOpenAudience(event)) return false;
    const eventOrganizations = eventOrganizationValues(event);
    return eventOrganizations.length > 0 &&
      !eventOrganizations.some((organization) => affiliatedOrganizations.has(organization));
  });

  return {
    allowed: !blockedEvent,
    message: blockedEvent
      ? "I’m sorry, but this event or its details are not related to your affiliated organization(s). I can help with events marked Open for All, Public, University-Wide, or Mixed, or events connected to your organization."
      : "",
  };
}

module.exports = {
  EVENT_ORGANIZATION_FIELDS,
  PROFILE_ORGANIZATION_FIELDS,
  eventMatchesQuestion,
  eventOrganizationValues,
  isOpenAudience,
  organizationValues,
  validateChatbotScope,
};
