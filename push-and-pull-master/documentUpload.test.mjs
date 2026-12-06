import test from "node:test";
import assert from "node:assert/strict";
import { validateDocumentFile } from "./documentUpload.js";

test("accepts supported document formats under the size limit", () => {
  for (const [name, type] of [
    ["proposal.pdf", "application/pdf"],
    ["program.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["scan.png", "image/png"],
    ["photo.jpg", "image/jpeg"],
  ]) {
    assert.equal(validateDocumentFile({ name, type, size: 10 * 1024 * 1024 }), "");
  }
});

test("rejects unsupported extensions and mismatched MIME types", () => {
  assert.match(validateDocumentFile({ name: "script.exe", type: "", size: 100 }), /PDF, DOCX, PNG, or JPG/);
  assert.match(validateDocumentFile({ name: "proposal.pdf", type: "image/png", size: 100 }), /PDF, DOCX, PNG, or JPG/);
});

test("rejects files larger than 10 MB", () => {
  assert.match(validateDocumentFile({ name: "large.pdf", type: "application/pdf", size: 10 * 1024 * 1024 + 1 }), /10 MB or smaller/);
});
