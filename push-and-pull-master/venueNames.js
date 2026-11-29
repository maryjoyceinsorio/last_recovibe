export const VENUE_GROUPS = [
  {
    campus: "Zapote",
    venues: [
      { name: "Kiosk 1 | Zapote", maxCapacity: 30, type: "outdoor" },
      { name: "Kiosk 2 | Zapote", maxCapacity: 30, type: "outdoor" },
      { name: "Kiosk 3 | Zapote", maxCapacity: 30, type: "outdoor" },
      { name: "Kiosk 4 | Zapote", maxCapacity: 30, type: "outdoor" },
      { name: "Kiosk 5 | Zapote", maxCapacity: 30, type: "outdoor" },
      { name: "Kiosk 6 | Zapote", maxCapacity: 30, type: "outdoor" },
      { name: "Kiosk 7 | Zapote", maxCapacity: 30, type: "outdoor" },
      { name: "Whole Kiosk | Zapote", maxCapacity: 250, type: "outdoor" },
      { name: "Open Field | Zapote", maxCapacity: 1000, type: "outdoor" },
    ],
  },
  {
    campus: "Building A",
    venues: [
      { name: "AVR 1 - 5th Floor | Building A", maxCapacity: 100, type: "indoor" },
      { name: "AVR 2 - 1st Floor | Building A", maxCapacity: 60, type: "indoor" },
    ],
  },
  {
    campus: "Building B",
    venues: [
      { name: "Multi-Media Room 1 - 4th Floor | Building B", maxCapacity: 60, type: "indoor" },
      { name: "Multi-Media Room 2 - 4th Floor | Building B", maxCapacity: 60, type: "indoor" },
      { name: "Multi-Media Room 3 - 4th Floor | Building B", maxCapacity: 60, type: "indoor" },
      { name: "Multi-Media Whole Room - 4th Floor | Building B", maxCapacity: 200, type: "indoor" },
    ],
  },
  {
    campus: "Canlalay",
    venues: [
      { name: "Student Lounge / Event Center - 4th Floor | Canlalay", maxCapacity: 200, type: "indoor" },
      { name: "Open Field / Basketball Court | Canlalay", maxCapacity: 500, type: "outdoor" },
    ],
  },
  {
    campus: "Others / Outside PUP",
    venues: [{ name: "Others | Outside PUP", maxCapacity: null, type: "outdoor" }],
  },
  {
    campus: "Other",
    venues: [
      { name: "Others | Inside PUP", maxCapacity: null, type: "indoor" },
      { name: "Online / Virtual", maxCapacity: 1000, type: "online" },
    ],
  },
];

export const STANDARD_VENUES = VENUE_GROUPS
  .slice(0, 4)
  .flatMap(({ campus, venues }) => venues.map((venue) => ({
    room: venue.name.split("|")[0].trim(),
    campus,
    full: venue.name,
    maxCapacity: venue.maxCapacity,
    type: venue.type,
  })));

const LEGACY_VENUE_NAMES = new Map([
  ["avr1|pup biñan", "AVR 1 - 5th Floor | Building A"],
  ["avr 1|pup biñan", "AVR 1 - 5th Floor | Building A"],
  ["avr1|pup biñan - main campus", "AVR 1 - 5th Floor | Building A"],
  ["avr2|pup biñan", "AVR 2 - 1st Floor | Building A"],
  ["avr 2|pup biñan", "AVR 2 - 1st Floor | Building A"],
  ["avr2|pup biñan - main campus", "AVR 2 - 1st Floor | Building A"],
  ["avr2-1room|pup biñan", "Multi-Media Room 1 - 4th Floor | Building B"],
  ["avr2-1room|pup biñan - main campus", "Multi-Media Room 1 - 4th Floor | Building B"],
  ["avr2-2room|pup biñan", "Multi-Media Room 2 - 4th Floor | Building B"],
  ["avr2-2room|pup biñan - main campus", "Multi-Media Room 2 - 4th Floor | Building B"],
  ["avr2-3room|pup biñan", "Multi-Media Room 3 - 4th Floor | Building B"],
  ["avr2-3room|pup biñan - main campus", "Multi-Media Room 3 - 4th Floor | Building B"],
  ["kiosk|pup biñan", "Whole Kiosk | Zapote"],
  ["open field|pup biñan", "Open Field | Zapote"],
  ["open field|pup biñan - main campus", "Open Field | Zapote"],
  ["open field|pup cite", "Open Field / Basketball Court | Canlalay"],
  ["open field|pup biñan - cite", "Open Field / Basketball Court | Canlalay"],
  ["open field|pup canlalay", "Open Field / Basketball Court | Canlalay"],
  ["4th floor|pup cite", "Student Lounge / Event Center - 4th Floor | Canlalay"],
  ["4th floor|pup biñan - cite", "Student Lounge / Event Center - 4th Floor | Canlalay"],
  ["student lounge / event center - 4th floor|pup canlalay", "Student Lounge / Event Center - 4th Floor | Canlalay"],
  ["cite lab 1|pup cite", "Lab 1 | Canlalay"],
  ["cite lab 1|pup biñan", "Lab 1 | Canlalay"],
  ["cite lab 1|pup biñan - main campus", "Lab 1 | Canlalay"],
  ["cite lab 1", "Lab 1 | Canlalay"],
  ["cite|pup biñan", "Canlalay"],
  ["site|pup biñan", "Canlalay"],
  ["pup cite", "Canlalay"],
  ["pup biñan - cite", "Canlalay"],
  ["pup site", "Canlalay"],
  ["cite", "Canlalay"],
  ["site", "Canlalay"],
]);

function venueKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[–—]/g, "-")
    .replace(/\s*\|\s*/g, "|")
    .replace(/\s+/g, " ");
}

export function normalizeVenueName(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  const normalized = raw.replace(/\s+/g, " ");
  const compositeVenues = normalized.split(/\s+\+\s+/);
  if (compositeVenues.length > 1) {
    return [...new Set(compositeVenues.map(normalizeVenueName).filter(Boolean))].join(" + ");
  }
  const alias = LEGACY_VENUE_NAMES.get(venueKey(normalized));
  if (alias) return alias;

  const parts = normalized.split("|");
  if (parts.length > 1) {
    const name = parts.shift().trim();
    const location = parts.join("|").trim();
    const normalizedName = name
      .replace(/^CITE\s+Lab\b/i, "Lab")
      .replace(/\bCITE\b/gi, "Canlalay");
    const normalizedLocation = /^CITE\s+Lab\b/i.test(name) && /\bPUP\s+Biñan\b/i.test(location)
      ? "Canlalay"
      : location
        .replace(/\bPUP\s+Biñan\s*[—-]\s*(?:CITE|Site)\b/gi, "Canlalay")
        .replace(/\bPUP\s+(?:CITE|Canlalay|Site)\b/gi, "Canlalay")
        .replace(/\bCITE\b/gi, "Canlalay")
        .replace(/\bSite\b/gi, "Canlalay");
    return `${normalizedName} | ${normalizedLocation}`;
  }

  return normalized
    .replace(/\bPUP\s+Biñan\s*[—-]\s*(?:CITE|Site)\b/gi, "Canlalay")
    .replace(/\bPUP\s+(?:CITE|Canlalay|Site)\b/gi, "Canlalay")
    .replace(/^CITE\s+Lab\b/i, "Lab")
    .replace(/\bCITE\b/gi, "Canlalay")
    .replace(/\bSite\b/gi, "Canlalay");
}
