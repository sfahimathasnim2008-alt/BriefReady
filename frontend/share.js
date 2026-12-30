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

export function createClientShare({ documentRef, fetchImpl, readFragment, enableResponses = false }) {
  const title = documentRef.querySelector("#client-title");
  const status = documentRef.querySelector("#client-status");
  const questions = documentRef.querySelector("#client-questions");
  const list = documentRef.querySelector("#client-question-list");
  const retry = documentRef.querySelector("#client-retry");
  const form = enableResponses ? documentRef.querySelector("#client-response-form") : null;
  const submit = form && documentRef.querySelector("#client-submit");
  const feedback = form && documentRef.querySelector("#client-response-feedback");
  const fields = new Map();
  let revision = 0;
  let activeForm = null;
  let submitting = false;

  function clear() {
    revision += 1;
    title.textContent = "Shared project";
    status.hidden = false;
    status.textContent = "Loading shared project…";
    questions.hidden = true;
    list.replaceChildren();
    retry.hidden = true;
    fields.clear();
    activeForm = null;
    submitting = false;
    if (form) {
      submit.disabled = true;
      feedback.textContent = "";
    }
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
      const response = await fetchImpl(form ? "/api/shared-projects/response-form" : "/api/shared-projects/resolve", {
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
        || (form && !/^[0-9a-f]{64}$/.test(payload.revision ?? ""))) {
        throw new Error(unavailable);
      }
      title.textContent = payload.project_title;
      for (const [index, question] of payload.questions.entries()) {
        const item = documentRef.createElement("li");
        if (form) {
          if (typeof question?.question !== "string" || !/^[0-9a-f]{64}$/.test(question.id ?? "")
            || fields.has(question.id)) throw new Error(unavailable);
          const label = documentRef.createElement("label");
          const input = documentRef.createElement("textarea");
          input.id = `client-answer-${index}`;
          input.rows = 3;
          input.setAttribute("autocomplete", "off");
          label.htmlFor = input.id;
          label.textContent = question.question;
          fields.set(question.id, input);
          item.append(label, input);
        } else {
          if (typeof question !== "string") throw new Error(unavailable);
          item.textContent = question;
        }
        list.append(item);
      }
      if (form && fields.size) {
        activeForm = { token, revision: payload.revision };
        submit.disabled = false;
      }
      questions.hidden = payload.questions.length === 0;
      status.hidden = !questions.hidden;
      status.textContent = questions.hidden ? "No clarification questions have been shared." : "";
    } catch {
      if (id !== revision) return;
      title.textContent = "Shared project";
      list.replaceChildren();
      fields.clear();
      status.textContent = unavailable;
      retry.hidden = false;
    }
  }

  async function submitAnswers(event) {
    event.preventDefault();
    if (!activeForm || submitting) return;
    const id = revision;
    const answers = [...fields.entries()].filter(([, input]) => !input.disabled && input.value.trim())
      .map(([question_id, input]) => ({ question_id, answer: input.value }));
    if (!answers.length || answers.length > 50 || answers.some(item => [...item.answer].length > 2000)) {
      feedback.textContent = "Enter 1–50 answers, each at most 2,000 characters. Blank answers are optional.";
      return;
    }
    submitting = true;
    submit.disabled = true;
    const openFields = [...fields.values()].filter(input => !input.disabled);
    for (const input of openFields) input.readOnly = true;
    feedback.textContent = "Submitting answers…";
    try {
      const response = await fetchImpl("/api/shared-projects/responses", {
        method: "POST", credentials: "omit", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...activeForm, answers }), signal: AbortSignal.timeout(20_000),
      });
      const result = await response.json();
      if (id !== revision) return;
      if (!response.ok) {
        if (linkErrors[result?.code] || response.status === 409) {
          submit.disabled = true;
          activeForm = null;
        }
        feedback.textContent = linkErrors[result?.code]
          || result?.error || "Could not submit your answers. Try again.";
        return;
      }
      if (![200, 201].includes(response.status) || !/^[0-9a-f]{64}$/.test(result?.id ?? "")) {
        throw new Error("Unexpected response.");
      }
      for (const { question_id } of answers) fields.get(question_id).disabled = true;
      feedback.textContent = result.duplicate ? "These answers were already submitted." : "Answers submitted for review.";
    } catch {
      if (id === revision) feedback.textContent = "Could not confirm submission. Your answers are still here. Try again.";
    } finally {
      if (id === revision) {
        submitting = false;
        for (const input of openFields) input.readOnly = false;
        submit.disabled = !activeForm || [...fields.values()].every(input => input.disabled);
      }
    }
  }

  form?.addEventListener("submit", event => { void submitAnswers(event); });
  retry.addEventListener("click", () => { void load(); });
  return { load, clear };
}

if (typeof document !== "undefined") {
  setupClientTheme(document, () => globalThis.localStorage,
    globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches);
  const client = createClientShare({
    documentRef: document, fetchImpl: (...args) => fetch(...args), readFragment: () => location.hash,
    enableResponses: true,
  });
  addEventListener("hashchange", () => { void client.load(); });
  addEventListener("pagehide", client.clear);
  addEventListener("pageshow", event => { if (event.persisted) void client.load(); });
  void client.load();
}
