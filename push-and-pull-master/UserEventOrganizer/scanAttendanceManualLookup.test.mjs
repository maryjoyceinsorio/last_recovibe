import test from "node:test";
import assert from "node:assert/strict";
import {
  buildManualAttendeeIndex,
  mergeManualCourseSection,
  normalizeManualWalkInEntry,
  normalizeManualCourseSection,
  searchManualAttendees,
} from "./scanAttendanceManualLookup.js";

test("manual walk-in entry requires a name and safely allows blank optional fields", () => {
  assert.deepEqual(
    normalizeManualWalkInEntry({
      name: "  Alex Guest  ",
      studentNo: " ",
      organization: "",
    }),
    {
      name: "Alex Guest",
      studentNo: "",
      organization: "",
    },
  );
  assert.equal(normalizeManualWalkInEntry({ name: "  " }), null);
});

test("manual attendee index merges Firestore details with UID-only RTDB registrations", () => {
  const attendees = buildManualAttendeeIndex(
    [
      {
        id: "student-a",
        uid: "student-a",
        status: "registered",
        studentName: "Ada Lovelace",
        studentNumber: "2023-00123-BN-0",
      },
      {
        id: "student-b",
        uid: "student-b",
        status: "cancelled",
        studentName: "Grace Hopper",
      },
    ],
    {
      "student-a": true,
      "student-b": true,
      "student-c": true,
    },
  );

  assert.equal(attendees.length, 2);
  assert.deepEqual(
    searchManualAttendees(attendees, "2023-00123-BN-0").map((student) => student.uid),
    ["student-a"],
  );
  assert.equal(searchManualAttendees(attendees, "ada")[0].name, "Ada Lovelace");
  assert.equal(searchManualAttendees(attendees, "student-c")[0].uid, "student-c");
  assert.equal(searchManualAttendees(attendees, "Grace").length, 0);
});

test("manual attendee index reads student profile aliases and checked-in state", () => {
  const attendees = buildManualAttendeeIndex(
    [],
    {
      "student-a": {
        student: {
          firstName: "Ada",
          lastName: "Lovelace",
          studentId: "2023-00123-BN-0",
        },
        course: "Computer Studies",
      },
    },
  );

  assert.deepEqual(
    searchManualAttendees(attendees, "lovelace", new Set(["student-a"])).map((student) => ({
      uid: student.uid,
      studentNo: student.studentNo,
      checkedIn: student.checkedIn,
    })),
    [{
      uid: "student-a",
      studentNo: "2023-00123-BN-0",
      checkedIn: true,
    }],
  );
});

test("manual attendee index keeps course and section on participant rows", () => {
  const [attendee] = buildManualAttendeeIndex(
    [],
    {
      "student-a": {
        courseSection: "BSIT 1-1",
        registered: true,
      },
    },
  );
  assert.deepEqual(
    {
      course: attendee.course,
      section: attendee.section,
      courseSection: attendee.courseSection,
    },
    { course: "BSIT", section: "1-1", courseSection: "BSIT 1-1" },
  );
});

test("course and section normalize from separate fields or a combined value", () => {
  assert.deepEqual(
    normalizeManualCourseSection({ courseSection: "BSIT 1-1" }),
    { course: "BSIT", section: "1-1", courseSection: "BSIT 1-1" },
  );
  assert.deepEqual(
    normalizeManualCourseSection({ course: "IBITS 1-2" }),
    { course: "IBITS", section: "1-2", courseSection: "IBITS 1-2" },
  );
  assert.deepEqual(
    normalizeManualCourseSection({ course: "IBITS", section: "1 – 2" }),
    { course: "IBITS", section: "1-2", courseSection: "IBITS 1-2" },
  );
  assert.deepEqual(
    normalizeManualCourseSection({
      course: "IBITS",
      courseSection: "IBITS · Unspecified",
      department: "Bachelor of Science in Information Technology (BSIT)",
      year_section: "2-3",
    }),
    {
      course: "Bachelor of Science in Information Technology (BSIT)",
      section: "2-3",
      courseSection: "Bachelor of Science in Information Technology (BSIT) 2-3",
    },
  );
  assert.deepEqual(
    normalizeManualCourseSection({
      programSection: "Bachelor of Science in Information Technology (BSIT) 2-3",
    }),
    {
      course: "Bachelor of Science in Information Technology (BSIT)",
      section: "2-3",
      courseSection: "Bachelor of Science in Information Technology (BSIT) 2-3",
    },
  );
  assert.deepEqual(
    normalizeManualCourseSection({ yearLevel: "2nd Year", section: "3" }),
    { course: "Unspecified", section: "2-3", courseSection: "Unspecified 2-3" },
  );
  assert.deepEqual(
    normalizeManualCourseSection({}),
    { course: "Unspecified", section: "Unspecified", courseSection: "Unspecified" },
  );
});

test("course and section merging prefers detailed profile values over abbreviated attendance values", () => {
  assert.deepEqual(
    mergeManualCourseSection(
      { course: "IBITS", section: "Unspecified", courseSection: "IBITS · Unspecified" },
      {
        department: "Bachelor of Science in Information Technology (BSIT)",
        yearSection: "2-3",
      },
    ),
    {
      course: "Bachelor of Science in Information Technology (BSIT)",
      section: "2-3",
      courseSection: "Bachelor of Science in Information Technology (BSIT) 2-3",
    },
  );
});
