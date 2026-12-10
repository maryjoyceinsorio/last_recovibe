(() => {
  const selector = 'a.logout, a.logout-link, a.admin-logout, #organizerLogout, #teacherLogout, #teacherCalendarLogout, #superAdminLogout, #logoutButton';
  let overlay = document.getElementById("confirmModalOverlay");
  if (!overlay) {
    const template = document.createElement("template");
    const usesAccountModal = Boolean(document.querySelector(".account-form-modal"));
    template.innerHTML = `<div id="rvLogoutConfirmOverlay" class="confirm-modal-overlay${usesAccountModal ? " account-form-modal" : ""}" role="dialog" aria-modal="true" aria-labelledby="rvLogoutConfirmTitle" hidden><div class="confirm-modal-backdrop"></div><div class="confirm-modal-dialog${usesAccountModal ? " modal-dialog" : ""}" tabindex="-1"><div class="confirm-modal-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="28" height="28"><path d="M12 9v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" stroke-linecap="round" stroke-linejoin="round"/></svg></div><h2 class="confirm-modal-title" id="rvLogoutConfirmTitle">Log out?</h2><p class="confirm-modal-message" id="rvLogoutConfirmMessage">Are you sure you want to log out of RecoVibe?</p><div class="confirm-modal-actions${usesAccountModal ? " modal-footer" : ""}"><button type="button" class="btn-secondary" data-rv-logout-cancel>Cancel</button><button type="button" class="btn-primary" data-rv-logout-confirm>Log out</button></div></div></div>`;
    overlay = template.content.firstElementChild;
    document.body.appendChild(overlay);
  }
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  const title = overlay.querySelector("#confirmModalTitle, #rvLogoutConfirmTitle");
  const message = overlay.querySelector("#confirmModalMessage, #rvLogoutConfirmMessage");
  const cancel = overlay.querySelector("#confirmModalCancelBtn, [data-rv-logout-cancel]");
  const confirm = overlay.querySelector("#confirmModalConfirmBtn, [data-rv-logout-confirm]");
  const backdrop = overlay.querySelector(".confirm-modal-backdrop");
  const panel = overlay.querySelector(".confirm-modal-dialog");
  panel.tabIndex = -1;
  title.textContent = "Log out?";
  message.textContent = "Are you sure you want to log out of RecoVibe?";
  cancel.textContent = "Cancel";
  confirm.textContent = "Log out";
  confirm.classList.remove("btn-danger");
  confirm.classList.add("btn-primary");
  let logoutControl = null;
  let loggingOut = false;
  let busySeen = false;
  let timeoutId = 0;
  let pollId = 0;
  let observer = null;
  const closeDialog = () => {
    if (loggingOut) return;
    overlay.hidden = true;
    logoutControl?.focus();
  };
  const finishFailedLogout = () => {
    if (!loggingOut) return;
    loggingOut = false;
    window.clearTimeout(timeoutId);
    window.clearInterval(pollId);
    observer?.disconnect();
    observer = null;
    overlay.removeAttribute("aria-busy");
    cancel.disabled = false;
    confirm.disabled = false;
    confirm.textContent = "Log out";
    cancel.focus();
  };
  window.addEventListener("superadmin-logout-reset", finishFailedLogout);
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("a, button") : null;
    if (!target) return;
    const label = (target.getAttribute("aria-label") || target.title || target.textContent).trim().toLowerCase();
    if (!target.matches(selector) && label !== "logout") return;
    if (target.dataset.rvLogoutProceed === "true") {
      delete target.dataset.rvLogoutProceed;
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!overlay.hidden) return;
    logoutControl = target;
    overlay.hidden = false;
    cancel.focus();
  }, true);
  cancel.addEventListener("click", closeDialog);
  backdrop.addEventListener("click", closeDialog);
  document.addEventListener("keydown", (event) => {
    if (overlay.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
      return;
    }
    if (event.key !== "Tab") return;
    if (loggingOut) {
      event.preventDefault();
      return;
    }
    if (event.shiftKey && document.activeElement === cancel) {
      event.preventDefault();
      confirm.focus();
    } else if (!event.shiftKey && document.activeElement === confirm) {
      event.preventDefault();
      cancel.focus();
    }
  }, true);
  confirm.addEventListener("click", () => {
    if (!logoutControl || loggingOut) return;
    loggingOut = true;
    busySeen = false;
    cancel.disabled = true;
    confirm.disabled = true;
    confirm.textContent = "Logging out...";
    overlay.setAttribute("aria-busy", "true");
    panel.focus();
    const checkLogoutState = () => {
      const busy = logoutControl.disabled || logoutControl.getAttribute("aria-busy") === "true";
      if (busy) busySeen = true;
      else if (busySeen) finishFailedLogout();
    };
    observer = new MutationObserver(checkLogoutState);
    observer.observe(logoutControl, { attributes: true, attributeFilter: ["disabled", "aria-busy"] });
    pollId = window.setInterval(checkLogoutState, 100);
    logoutControl.dataset.rvLogoutProceed = "true";
    logoutControl.dataset.rvLogoutConfirmed = "true";
    timeoutId = window.setTimeout(finishFailedLogout, 15000);
    logoutControl.click();
    delete logoutControl.dataset.rvLogoutConfirmed;
  });
  window.addEventListener("pagehide", () => {
    window.clearTimeout(timeoutId);
    window.clearInterval(pollId);
    observer?.disconnect();
  }, { once: true });
})();
