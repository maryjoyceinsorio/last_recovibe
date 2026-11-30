const INACTIVE_REGISTRATION_STATUSES = new Set([
  "cancelled",
  "canceled",
  "declined",
  "inactive",
  "not registered",
  "unregistered",
  "withdrawn",
]);

function normalizeText(value) {
  return String(value || "").trim();
}

export function normalizeManualCourseSection(record = {}) {
  try {
    const source = record && typeof record === "object" ? record : {};
    const firstValue = (...values) => values
      .map(normalizeText)
      .find((value) => value && value.toLowerCase() !== "unspecified") || "";
    let course = firstValue(
      source.course,
      source.courseName,
      source.program,
      source.programName,
      source.courseOrganization,
      source.courseOrg,
      source.department,
      source.departmentName,
    );
    let section = firstValue(
      source.section,
      source.sectionName,
      source.yearSection,
      source.sectionCode,
      source.classSection,
    );
    const combined = firstValue(
      source.courseSection,
      source.programSection,
      source.courseAndSection,
      source.course_section,
    );
    if (combined) {
      const match = combined.match(
        /^(.*?)\s*(?:[·,|]\s*|\s+)(?:section\s*)?(\d{1,2}\s*[-–]\s*\d{1,2})$/i,
      );
      if (match) {
        course = course || normalizeText(match[1]);
        section = section || match[2].replace(/[–\s]/g, "");
      } else if (!course && !section) {
        course = combined;
      }
    }
    if (!section && course) {
      const courseMatch = course.match(/^(.*?)\s+(\d{1,2}\s*[-–]\s*\d{1,2})$/);
      if (courseMatch) {
        course = normalizeText(courseMatch[1]);
        section = courseMatch[2].replace(/[–\s]/g, "");
      }
    }

    course = course.replace(/\s+/g, " ");
    section = section.replace(/[–]/g, "-").replace(/\s*-\s*/g, "-");
    course = course || "Unspecified";
    section = section || "Unspecified";
    const courseSection = course === "Unspecified" && section === "Unspecified"
      ? "Unspecified"
      : course === "Unspecified"
        ? `Unspecified ${section}`
        : section === "Unspecified"
          ? `${course} · Unspecified`
          : `${course} ${section}`;
    return { course, section, courseSection };
  } catch (error) {
    console.warn("[Scan Attendance] Could not resolve course and section:", {
      code: error?.code || "unknown",
      message: error?.message || String(error),
    });
    return {
      course: "Unspecified",
      section: "Unspecified",
      courseSection: "Unspecified",
    };
  }
}

export function normalizeManualWalkInEntry({ name, studentNo, organization } = {}) {
  const cleanName = normalizeText(name).slice(0, 120);
  if (!cleanName) return null;
  return {
    name: cleanName,
    studentNo: normalizeText(studentNo).replace(/\s+/g, " ").toUpperCase().slice(0, 60),
    organization: normalizeText(organization).slice(0, 120),
  };
}

function isActiveRegistration(registration) {
  if (registration === true) return true;
  if (!registration || typeof registration !== "object") return false;
  const status = normalizeText(registration.status)
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  return registration.registered !== false &&
    registration.isRegistered !== false &&
    !INACTIVE_REGISTRATION_STATUSES.has(status);
}

function attendeeFromRegistration(uid, registration) {
  const record = registration && typeof registration === "object" ? registration : {};
  const student = record.student && typeof record.student === "object" ? record.student : {};
  const firstName = record.firstName || student.firstName || "";
  const lastName = record.lastName || student.lastName || "";
  const courseSection = normalizeManualCourseSection({
    ...student,
    ...record,
    courseOrganization: record.courseOrganization || student.courseOrganization,
    course: record.course || student.course,
    department: record.department || student.department,
    section: record.section || student.section,
    courseSection: record.courseSection || student.courseSection,
  });
  return {
    uid: String(uid),
    name: normalizeText(
      record.studentName ||
      record.fullName ||
      record.name ||
      record.displayName ||
      student.fullName ||
      student.name ||
      [firstName, record.middleName || student.middleName, lastName].filter(Boolean).join(" "),
    ),
    studentNo: normalizeText(
      record.studentNumber ||
      record.studentNo ||
      record.studentId ||
      record.idNumber ||
      student.studentNumber ||
      student.studentNo ||
      student.studentId ||
      "",
    ).toUpperCase(),
    organization: normalizeText(
      record.organization ||
      record.courseOrganization ||
      record.course ||
      record.department ||
      student.organization ||
      student.courseOrganization ||
      student.course ||
      student.department ||
      "",
    ),
    ...courseSection,
  };
}

export function buildManualAttendeeIndex(firestoreRegistrations = [], realtimeRegistrations = {}) {
  const attendees = new Map();
  const mergeRegistration = (uid, registration) => {
    const key = normalizeText(uid);
    if (!key || !isActiveRegistration(registration)) return;
    const previous = attendees.get(key) || {
      uid: key,
      name: "",
      studentNo: "",
      organization: "",
      course: "",
      section: "",
      courseSection: "",
    };
    const next = attendeeFromRegistration(key, registration);
    const course = next.course !== "Unspecified" ? next.course : previous.course;
    const section = next.section !== "Unspecified" ? next.section : previous.section;
    const courseSection = normalizeManualCourseSection({
      course,
      section,
      courseSection: next.courseSection !== "Unspecified"
        ? next.courseSection
        : previous.courseSection,
    });
    attendees.set(key, {
      uid: key,
      name: next.name || previous.name,
      studentNo: next.studentNo || previous.studentNo,
      organization: next.organization || previous.organization,
      ...courseSection,
    });
  };

  Object.entries(realtimeRegistrations || {}).forEach(([uid, registration]) => {
    mergeRegistration(uid, registration);
  });
  firestoreRegistrations.forEach((registration) => {
    if (!registration || typeof registration !== "object") return;
    const uid = normalizeText(
      registration.uid ||
      registration.userId ||
      registration.studentUid ||
      registration.id,
    );
    if (!uid) return;
    if (!isActiveRegistration(registration)) {
      attendees.delete(uid);
      return;
    }
    mergeRegistration(uid, registration);
  });

  return [...attendees.values()].sort((left, right) =>
    left.studentNo.localeCompare(right.studentNo) || left.name.localeCompare(right.name),
  );
}

export function searchManualAttendees(attendees, searchTerm, checkedInUids = new Set()) {
  const term = normalizeText(searchTerm);
  if (!term) return [];
  const normalizedTerm = term.toLocaleLowerCase();
  const normalizedStudentNo = term.toUpperCase();
  return attendees
    .filter((student) =>
      student.studentNo.includes(normalizedStudentNo) ||
      student.name.toLocaleLowerCase().includes(normalizedTerm) ||
      student.uid.toLocaleLowerCase().includes(normalizedTerm),
    )
    .map((student) => ({
      ...student,
      checkedIn: checkedInUids.has(String(student.uid)),
    }));
}
