const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const unavailable = "Could not load the shared project. Please try again.";
const linkErrors = {
  SHARE_INVALID: "This sharing link is invalid.",
  SHARE_EXPIRED: "This sharing link has expired.",
  SHARE_REVOKED: "This sharing link has been revoked.",
};

export function setupClientTheme(documentRef, storage, prefersDark) {
  const toggle = documentRef.querySelector("#theme-toggle");
  let saved;
  try { saved = storage()?.getItem("briefready_theme"); } catch {}
  function setTheme(theme) {
    documentRef.documentElement.dataset.theme = theme;
    toggle.setAttribute("aria-pressed", String(theme === "dark"));
    toggle.textContent = theme === "dark" ? "Light mode" : "Dark mode";
  }
  setTheme(saved === "dark" || saved === "light" ? saved : prefersDark ? "dark" : "light");
  toggle.addEventListener("click", () => {
    const next = documentRef.documentElement.dataset.theme === "dark" ? "light" : "dark";
    setTheme(next);
    try { storage()?.setItem("briefready_theme", next); } catch {}
  });
}

export function createClientShare({ documentRef, fetchImpl, readFragment }) {
  const title = documentRef.querySelector("#client-title");
  const status = documentRef.querySelector("#client-status");
  const questions = documentRef.querySelector("#client-questions");
  const list = documentRef.querySelector("#client-question-list");
  const retry = documentRef.querySelector("#client-retry");
  let revision = 0;

  function clear() {
    revision += 1;
    title.textContent = "Shared project";
    status.hidden = false;
    status.textContent = "Loading shared project…";
    questions.hidden = true;
    list.replaceChildren();
    retry.hidden = true;
  }

  async function load() {
    clear();
    const id = revision;
    const token = readFragment().slice(1);
    if (!TOKEN.test(token)) {
      status.textContent = linkErrors.SHARE_INVALID;
      return;
    }

    try {
      const response = await fetchImpl("/api/shared-projects/resolve", {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(15_000),
      });
      const payload = await response.json();
      if (id !== revision) return;
      if (!response.ok) {
        if ((response.status === 404 && payload?.code === "SHARE_INVALID")
          || (response.status === 410 && ["SHARE_EXPIRED", "SHARE_REVOKED"].includes(payload?.code))) {
          status.textContent = linkErrors[payload.code];
          return;
        }
        throw new Error(unavailable);
      }
      if (typeof payload?.project_title !== "string" || !Array.isArray(payload.questions)
        || payload.questions.some(question => typeof question !== "string")) {
        throw new Error(unavailable);
      }
      title.textContent = payload.project_title;
      for (const question of payload.questions) {
        const item = documentRef.createElement("li");
        item.textContent = question;
        list.append(item);
      }
      questions.hidden = payload.questions.length === 0;
      status.hidden = !questions.hidden;
      status.textContent = questions.hidden ? "No clarification questions have been shared." : "";
    } catch {
      if (id !== revision) return;
      status.textContent = unavailable;
      retry.hidden = false;
    }
  }

  retry.addEventListener("click", () => { void load(); });
  return { load, clear };
}

if (typeof document !== "undefined") {
  setupClientTheme(document, () => globalThis.localStorage,
    globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches);
  const client = createClientShare({
    documentRef: document, fetchImpl: (...args) => fetch(...args), readFragment: () => location.hash,
  });
  addEventListener("hashchange", () => { void client.load(); });
  addEventListener("pagehide", client.clear);
  addEventListener("pageshow", event => { if (event.persisted) void client.load(); });
  void client.load();
}
