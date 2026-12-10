(() => {
  const approvalRoot = document.getElementById("approvalRoot");
  const approvalModule = document.getElementById("approvalModule");

  approvalModule?.addEventListener("error", () => {
    approvalRoot.innerHTML = `
      <div class="queue-empty-box" role="alert">
        <h3>Couldn't start the approval queue</h3>
        <p>The approval module failed to load. Check that AdminApproval.js and its Firebase imports are reachable, then retry.</p>
        <button type="button" class="btn-queue-review">Retry</button>
      </div>
    `;
    approvalRoot.querySelector("button")?.addEventListener("click", () => window.location.reload());
  });

  if (approvalRoot) {
    window.setTimeout(() => {
      if (!approvalRoot?.textContent?.includes("Loading approval items")) return;
      approvalRoot.innerHTML = `
        <div class="queue-empty-box" role="alert">
          <h3>Approval queue startup is delayed</h3>
          <p>The admin session or approver directory is taking longer than expected. Check the browser console for the specific startup error, then retry.</p>
          <button type="button" class="btn-queue-review">Retry</button>
        </div>
      `;
      approvalRoot.querySelector("button")?.addEventListener("click", () => window.location.reload());
    }, 5000);
  }

  document.getElementById("scanAttendanceModule")?.addEventListener("error", () => {
    console.error("[Scan Attendance] Page module failed to load; check its imports and network requests.");
    const eventSelect = document.getElementById("eventSelect");
    if (eventSelect) eventSelect.replaceChildren(new Option("Failed to load events", ""));
  });
})();
