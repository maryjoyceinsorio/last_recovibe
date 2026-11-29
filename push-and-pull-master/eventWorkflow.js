export const EVENT_APPROVAL_STAGES = Object.freeze([
  Object.freeze({ key: "org_adv", label: "Organization Adviser" }),
  Object.freeze({
    key: "sir_abelida",
    label: "Laboratory Head, Property Custodian, Administrative Officer",
  }),
  Object.freeze({
    key: "hap",
    label: "Head of Academic Programs, QAC Coordinator (HAP)",
  }),
  Object.freeze({ key: "osas", label: "OSAS" }),
]);

const normalizeStageKey = (value) =>
  String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");

const normalizeDecision = (value) =>
  String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, " ");

const STAGE_KEY_ALIASES = new Map([
  ["adviser", "org_adv"],
  ["orgadviser", "org_adv"],
  ["organizationadviser", "org_adv"],
  ["organizationadvisor", "org_adv"],
  ["labhead", "sir_abelida"],
  ["laboratoryhead", "sir_abelida"],
  ["propertycustodian", "sir_abelida"],
  ["administrativeofficer", "sir_abelida"],
  ["qaccoordinator", "hap"],
  ["headofacademicprograms", "hap"],
]);

function canonicalStageKey(value) {
  const normalized = normalizeStageKey(value);
  const exactMatch = EVENT_APPROVAL_STAGES.find((stage) =>
    normalizeStageKey(stage.key) === normalized ||
    normalizeStageKey(stage.label) === normalized,
  );
  if (exactMatch) return exactMatch.key;
  const aliasMatch = STAGE_KEY_ALIASES.get(normalized);
  if (aliasMatch) return aliasMatch;
  if (
    normalized.includes("headofacademicprograms") ||
    normalized.includes("qaccoordinator")
  ) return "hap";
  if (
    normalized.includes("organizationadviser") ||
    normalized.includes("organizationadvisor") ||
    normalized.includes("orgadviser") ||
    normalized.includes("orgadvisor")
  ) return "org_adv";
  if (
    normalized.includes("laboratoryhead") ||
    normalized.includes("propertycustodian") ||
    normalized.includes("administrativeofficer")
  ) return "sir_abelida";
  return null;
}

function stageMatchesValue(stage, value) {
  const normalized = normalizeStageKey(value);
  if (!normalized) return false;
  const identifiers = [
    stage?.id,
    stage?.key,
    stage?.name,
    stage?.label,
    stage?.reviewerName,
    stage?.reviewer,
    ...(Array.isArray(stage?.aliases) ? stage.aliases : []),
  ];
  return identifiers.some((identifier) =>
    normalizeStageKey(identifier) === normalized,
  ) || Boolean(
    canonicalStageKey(value) &&
    identifiers.some((identifier) =>
      canonicalStageKey(identifier) === canonicalStageKey(value),
    ),
  );
}

function getSnapshotStageForValue(proposal, value) {
  if (!hasStageSnapshot(proposal)) return null;
  return proposal.approvalStages.find((stage) =>
    stage && typeof stage === "object" && stageMatchesValue(stage, value),
  ) || null;
}

function isCscOrganizationCode(value) {
  const normalized = normalizeStageKey(value);
  return normalized === "centralstudentcouncil" ||
    normalized === "csc" ||
    normalized.endsWith("csc");
}

function isCscProposal(proposal) {
  return [
    proposal?.organizationCode,
    proposal?.orgCode,
    proposal?.organizationId,
    proposal?.organization,
    proposal?.org,
  ].some(isCscOrganizationCode);
}

function hasOrganizationAdviserStage(stageKeys, proposal) {
  return stageKeys.some((stageKey) => {
    const stage = getSnapshotStageForValue(proposal, stageKey);
    return stageMatchesValue(stage || { id: stageKey }, "org_adv") ||
      canonicalStageKey(stageKey) === "org_adv";
  });
}

function normalizeConfiguredStages(stages) {
  return stages.map((stage, index) => ({
    ...stage,
    id: String(stage.id || stage.key || `stage-${index + 1}`),
    name: String(stage.name || stage.label || `Stage ${index + 1}`),
    required: stage.required !== false,
    reviewerName: String(stage.reviewerName || stage.reviewer || stage.label || stage.name || ""),
    reviewerEmail: String(stage.reviewerEmail || stage.email || "").trim().toLowerCase(),
    order: index,
  }));
}

function isOrganizationAdviserStage(stage) {
  const aliases = Array.isArray(stage.aliases) ? stage.aliases : [];
  return [stage.id, stage.key, stage.name, stage.label, ...aliases]
    .some((value) => canonicalStageKey(value) === "org_adv");
}

function isValidOrganizationStages(stages) {
  if (!Array.isArray(stages) || stages.length < 1 || stages.length > 8) return false;
  const ids = new Set();
  const names = new Set();
  let hasRequiredStage = false;
  return stages.every((stage, index) => {
    if (!stage || typeof stage !== "object" || Array.isArray(stage)) return false;
    const id = typeof stage.id === "string" ? stage.id.trim() : "";
    const name = typeof stage.name === "string" ? stage.name.trim() : "";
    const reviewerName = typeof stage.reviewerName === "string" ? stage.reviewerName : "";
    const reviewerEmail = typeof stage.reviewerEmail === "string" ? stage.reviewerEmail.trim() : "";
    const nameKey = name.toLocaleLowerCase();
    const validEmail = !reviewerEmail ||
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reviewerEmail);
    if (
      !id ||
      ids.has(id) ||
      name.length < 2 ||
      name.length > 60 ||
      names.has(nameKey) ||
      reviewerName.length > 80 ||
      typeof stage.required !== "boolean" ||
      stage.order !== index ||
      !validEmail
    ) return false;
    ids.add(id);
    names.add(nameKey);
    hasRequiredStage ||= stage.required;
    return true;
  }) && hasRequiredStage;
}

export function resolveApprovalStages(settings, organizationCode) {
  const rawCode = String(organizationCode || "").trim().toUpperCase();
  const isCsc = isCscOrganizationCode(rawCode);
  const code = isCsc ? "CSC" : rawCode;
  const fallbackStages = Array.isArray(settings?.approvalStages) && settings.approvalStages.length
    ? settings.approvalStages
    : EVENT_APPROVAL_STAGES.map((stage, index) => ({
        id: stage.key,
        name: stage.label,
        reviewerName: stage.label,
        required: true,
        order: index,
      }));
  const customEntry = code && ![".", "/", "[", "]", "*", "~"].some((character) => code.includes(character))
    ? settings?.approvalStagesByOrg?.[code]
    : null;
  const hasCustomStages = isValidOrganizationStages(customEntry?.stages);
  const sourceStages = hasCustomStages ? customEntry.stages : fallbackStages;
  return {
    source: hasCustomStages ? "organization" : "default",
    stages: normalizeConfiguredStages(sourceStages).map((stage) =>
      isCsc && isOrganizationAdviserStage(stage)
        ? { ...stage, required: false, notApplicable: true }
        : stage,
    ),
  };
}

function hasStageSnapshot(proposal) {
  return Boolean(
    proposal &&
    ["organization", "default"].includes(proposal.stagesSource) &&
    Array.isArray(proposal.approvalStages),
  );
}

function getSnapshotStages(proposal) {
  const stages = normalizeConfiguredStages(
    proposal.approvalStages.filter((stage) => stage && typeof stage === "object"),
  ).sort((left, right) => left.order - right.order);
  const selectedValues = Array.isArray(proposal.approvalSteps)
    ? proposal.approvalSteps.map(String)
    : null;
  return stages.filter((stage) =>
    !stage.notApplicable &&
    !(isCscProposal(proposal) && isOrganizationAdviserStage(stage)) &&
    (!selectedValues || selectedValues.some((value) => stageMatchesValue(stage, value))),
  );
}

export function getStages(proposal) {
  if (hasStageSnapshot(proposal)) {
    return getSnapshotStages(proposal).map((stage) => stage.id);
  }
  if (!proposal || !Object.prototype.hasOwnProperty.call(proposal, "approvalSteps")) {
    return EVENT_APPROVAL_STAGES
      .filter((stage) => !(isCscProposal(proposal) && stage.key === "org_adv"))
      .map((stage) => stage.key);
  }
  if (!Array.isArray(proposal.approvalSteps)) return [];

  const seen = new Set();
  return proposal.approvalSteps
    .map(canonicalStageKey)
    .filter((stageKey) => !(isCscProposal(proposal) && stageKey === "org_adv"))
    .filter((stageKey) => {
      if (!stageKey || seen.has(stageKey)) return false;
      seen.add(stageKey);
      return true;
    });
}

function resolveCurrentStageKey(proposal, stages) {
  const stageKeys = stages.map((stage) => stage.key);
  if (!stageKeys.length) return null;
  const rawCurrentStage = String(proposal?.approvalCurrentStage || "").trim();
  const explicitStage = stageKeys.includes(rawCurrentStage)
    ? rawCurrentStage
    : stages.find((stage) => stageMatchesValue(stage, rawCurrentStage))?.key ||
      stages.find((stage) => canonicalStageKey(rawCurrentStage) &&
        canonicalStageKey(stage.key) === canonicalStageKey(rawCurrentStage))?.key;
  const stageStates = stages.map((stage) => ({
    ...stage,
    approved: getStageHistoryEntries(proposal, stage).some(
      (entry) => normalizeDecision(entry.decision) === "approved",
    ),
  }));
  const unapprovedStages = stageStates.filter((stage) => !stage.approved);
  if (!unapprovedStages.length) return null;
  if (explicitStage && unapprovedStages.some((stage) => stage.key === explicitStage)) {
    return explicitStage;
  }

  const rawStep = proposal?.approvalCurrentStep ??
    proposal?.currentApprovalStep ??
    proposal?.currentStep ??
    proposal?.approval?.approvalCurrentStep ??
    proposal?.approval?.currentStep;
  const step = rawStep === "" || rawStep === null || rawStep === undefined
    ? NaN
    : Number(rawStep);
  if (Number.isInteger(step) && step >= 0) {
    const adviserExcluded = !hasOrganizationAdviserStage(stageKeys, proposal);
    const stepIndex = adviserExcluded ? step : step === 0 ? 0 : step - 1;
    const stepStage = stageStates[stepIndex];
    if (stepStage && !stepStage.approved) return stepStage.key;
  }
  return unapprovedStages[0].key;
}

export function getCurrentStageKey(proposal) {
  return getEventStage(proposal).currentStageKey;
}

function getStageHistoryEntries(event, stage) {
  return (Array.isArray(event?.approvalHistory) ? event.approvalHistory : [])
    .filter((entry) => {
      if (!entry || typeof entry !== "object") return false;
      const entryStage = [entry.stage, entry.stageKey, entry.key, entry.stageId]
        .find((value) => String(value || "").trim());
      return stageMatchesValue(stage, entryStage);
    });
}

export function getEventStage(event) {
  const dynamicStages = hasStageSnapshot(event) ? getSnapshotStages(event) : null;
  const stages = getStages(event).map((stageKey, index) => {
    const stage = dynamicStages
      ? dynamicStages.find((candidate) => candidate.id === stageKey)
      : EVENT_APPROVAL_STAGES.find((candidate) => candidate.key === stageKey);
    if (!stage) return null;
    const approvedEntries = getStageHistoryEntries(event, stage)
      .filter((entry) => normalizeDecision(entry.decision) === "approved");
    const approvedEntry = approvedEntries[approvedEntries.length - 1] || null;
    return {
      ...stage,
      key: stageKey,
      label: stage.label || stage.name,
      index,
      step: index + 1,
      approved: Boolean(approvedEntry),
      approvedEntry,
    };
  }).filter(Boolean);
  const currentStageKey = resolveCurrentStageKey(event, stages);
  const currentStageIndex = currentStageKey
    ? stages.findIndex((stage) => stage.key === currentStageKey)
    : -1;
  const firstIncompleteIndex = currentStageIndex < 0
    ? stages.length - 1
    : currentStageIndex;

  return {
    stages: stages.map((stage) => ({
      ...stage,
      state: stage.approved
        ? "approved"
        : stage.index === currentStageIndex
          ? "current"
          : "pending",
    })),
    currentStageIndex: firstIncompleteIndex,
    currentStageKey,
    isFullyApproved: stages.length > 0 && !currentStageKey,
  };
}

export function isFullyApproved(event) {
  return getEventStage(event).isFullyApproved;
}

export function buildApprovalUpdate(event, {
  stageKey,
  decidedBy,
  decidedByName = "",
  now = Date.now(),
}) {
  const workflow = getEventStage(event);
  const activeStageKeys = getStages(event);
  const dynamicStage = hasStageSnapshot(event)
    ? workflow.stages.find((candidate) => candidate.key === stageKey)
    : null;
  const stage = dynamicStage || EVENT_APPROVAL_STAGES.find(
    (candidate) => normalizeStageKey(candidate.key) === normalizeStageKey(stageKey),
  );
  if (!stage) throw new Error(`Unknown approval stage: ${stageKey}`);
  if (!activeStageKeys.length || !activeStageKeys.includes(stage.key)) {
    throw new Error(`Approval stage is not active for this proposal: ${stage.key}.`);
  }
  if (workflow.isFullyApproved) throw new Error("This proposal is already fully approved.");
  const currentStageKey = getCurrentStageKey(event) || workflow.currentStageKey;
  if (workflow.currentStageKey !== stage.key || currentStageKey !== stage.key) {
    throw new Error(`Approval must be completed in order. Current stage: ${currentStageKey || workflow.currentStageKey}.`);
  }

  const currentIndex = activeStageKeys.indexOf(stage.key);
  const history = Array.isArray(event?.approvalHistory)
    ? event.approvalHistory
    : [];
  const nextHistory = [
    ...history,
    {
      stage: stage.key,
      stageLabel: stage.label || stage.name,
      decision: "approved",
      note: "",
      decidedBy,
      decidedByName,
      timestamp: now,
    },
  ];
  const nextWorkflow = getEventStage({ ...event, approvalHistory: nextHistory });
  const nextStage = nextWorkflow.currentStageKey;
  const nextIndex = nextStage ? activeStageKeys.indexOf(nextStage) : currentIndex;
  const complete = nextWorkflow.isFullyApproved;

  return {
    approvalHistory: nextHistory,
    approvalCurrentStage: nextStage,
    approvalCurrentStep: nextIndex,
    approvalStatus: complete ? "approved" : "pending",
    status: complete ? "approved" : "pending",
    updatedAt: now,
  };
}
