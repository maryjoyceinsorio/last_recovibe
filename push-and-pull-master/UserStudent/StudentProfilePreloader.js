
    (() => {
      const root = document.documentElement;
      const container = document.querySelector("[data-page-load-container]");
      const preloader = document.getElementById("pagePreloader");
      let completed = false;
      let timeoutId;
      const finish = (timedOut = false) => {
        if (completed) return;
        completed = true;
        clearTimeout(timeoutId);
        if (timedOut) {
          const sidebarName = document.querySelector(".user-name, #userName")?.textContent.trim();
          if (container && (!container.hidden || sidebarName)) {
            container.removeAttribute("hidden");
            root.removeAttribute("data-page-loading");
            root.removeAttribute("data-page-load-error");
            container.setAttribute("aria-busy", "false");
            const feedbackAlert = document.getElementById("profileFeedbackAlert");
            const feedbackText = document.getElementById("profileFeedbackText");
            const retryProfileButton = document.getElementById("btnRetryProfileFetch");
            if (sidebarName && feedbackAlert && feedbackText && feedbackAlert.hidden) {
              feedbackText.textContent = "Showing available profile information while the live profile loads.";
              feedbackAlert.classList.add("error");
              feedbackAlert.hidden = false;
            }
            if (sidebarName && retryProfileButton) retryProfileButton.hidden = false;
            preloader.hidden = true;
            return;
          }
          root.removeAttribute("data-page-loading");
          if (container) container.setAttribute("aria-busy", "false");
          root.setAttribute("data-page-load-error", "true");
          preloader.classList.add("page-preloader-error");
          preloader.innerHTML = "Could not load data. Please try again.<button class=\"btn-primary page-preloader-retry\" type=\"button\">Retry</button>";
          preloader.querySelector("button").addEventListener("click", () => {
            completed = false;
            root.removeAttribute("data-page-load-error");
            root.setAttribute("data-page-loading", "true");
            if (container) container.setAttribute("aria-busy", "true");
            preloader.classList.remove("page-preloader-error");
            preloader.hidden = false;
            preloader.innerHTML = '<span class="page-preloader-spinner" aria-hidden="true"></span><span>Loading...</span>';
            timeoutId = setTimeout(() => finish(true), 10000);
            window.dispatchEvent(new Event("page-data-retry"));
          });
          return;
        }
        root.removeAttribute("data-page-loading");
        root.removeAttribute("data-page-load-error");
        if (container) container.setAttribute("aria-busy", "false");
        preloader.hidden = true;
      };
      window.addEventListener("page-data-ready", () => finish(), { once: true });
      if (root.hasAttribute("data-page-waits-for-data")) {
        timeoutId = setTimeout(() => finish(true), 10000);
      } else {
        finish();
      }
    })();
  