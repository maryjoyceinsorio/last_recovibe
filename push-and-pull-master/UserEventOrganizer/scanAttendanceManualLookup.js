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
    const bestValue = (...values) => values
      .map(normalizeText)
      .filter((value) => value && value.toLowerCase() !== "unspecified")
      .sort((first, second) => second.length - first.length)[0] || "";
    const courseValues = [
      source.course,
      source.courseName,
      source.course_name,
      source.program,
      source.programName,
      source.program_name,
      source.courseOrganization,
      source.course_organization,
      source.courseOrg,
      source.course_org,
      source.department,
      source.departmentName,
      source.department_name,
      source.degreeProgram,
      source.degree,
      source.studentCourse,
      source.student_course,
    ].map(normalizeText).filter(Boolean);
    const courseNameValues = courseValues.map((value) => {
      const match = value.match(
        /^(.*?)\s*(?:[·,|]\s*|\s+)(?:section\s*)?(\d{1,2}\s*[-–]\s*\d{1,2})$/i,
      );
      return match ? normalizeText(match[1]) : value;
    });
    let course = bestValue(...courseNameValues);
    const yearLevel = firstValue(
      source.yearLevel,
      source.year_level,
      source.year,
      source.yearOfStudy,
      source.year_of_study,
    );
    const sectionValues = [
      source.section,
      source.sectionName,
      source.section_name,
      source.yearSection,
      source.year_section,
      source.yearAndSection,
      source.year_and_section,
      source.sectionCode,
      source.section_code,
      source.classSection,
      source.class_section,
      ...[
        source.yearLevel,
        source.year_level,
        source.year,
        source.yearOfStudy,
        source.year_of_study,
      ].map((value) => normalizeText(value).match(/(\d{1,2}\s*[-–]\s*\d{1,2})$/)?.[1] || ""),
    ].map((value) => {
      const text = normalizeText(value);
      const pair = text.match(/(\d{1,2}\s*[-–]\s*\d{1,2})$/);
      return pair ? pair[1] : text.replace(/^section\s*/i, "");
    });
    let section = bestValue(...sectionValues);
    const combinedValues = [
      source.courseSection,
      source.course_section,
      source.programSection,
      source.courseAndSection,
      source.program_section,
      source.course_and_section,
      source.programAndSection,
      source.program_and_section,
      ...courseValues,
    ].map(normalizeText).filter(Boolean);

    combinedValues.forEach((combined) => {
      const cleanedCombined = combined.replace(/\s*[·,|]\s*unspecified$/i, "").trim();
      const match = cleanedCombined.match(
        /^(.*?)\s*(?:[·,|]\s*|\s+)(?:section\s*)?(\d{1,2}\s*[-–]\s*\d{1,2})$/i,
      );
      if (match) {
        const combinedCourse = normalizeText(match[1]);
        if (combinedCourse && combinedCourse.toLowerCase() !== "unspecified") {
          course = bestValue(course, combinedCourse);
        }
        section = bestValue(section, match[2].replace(/[–\s]/g, ""));
      } else if (!course && !section && cleanedCombined.toLowerCase() !== "unspecified") {
        course = cleanedCombined;
      }
    });

    const year = yearLevel.match(/^\s*(\d{1,2})(?:st|nd|rd|th)?(?:\s*year)?\s*$/i)?.[1];
    const numericSection = section.match(/^\s*(\d{1,2})\s*$/)?.[1];
    if (year && numericSection) section = `${year}-${numericSection}`;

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

export function mergeManualCourseSection(...sources) {
  const records = sources.flatMap((source) => {
    if (!source || typeof source !== "object") return [];
    return [source, source.student, source.studentProfile, source.profile]
      .filter((record) => record && typeof record === "object");
  });
  const normalized = records.map((record) => normalizeManualCourseSection(record));
  const course = normalized
    .map((record) => record.course)
    .filter((value) => value && value !== "Unspecified")
    .sort((first, second) => second.length - first.length)[0] || "";
  const section = normalized
    .map((record) => record.section)
    .filter((value) => value && value !== "Unspecified")
    .sort((first, second) =>
      Number(/^\d{1,2}-\d{1,2}$/.test(second)) -
      Number(/^\d{1,2}-\d{1,2}$/.test(first)) ||
      second.length - first.length,
    )[0] || "";
  return normalizeManualCourseSection({ course, section });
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
    const courseSection = mergeManualCourseSection(next, previous);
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
