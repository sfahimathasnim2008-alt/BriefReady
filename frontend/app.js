import { createResponseReview } from "./response-review.js";
import { createShareDialog } from "./share-dialog.js";
import { AuthError, StaleAuthRequestError, createAuthenticatedFetch, createAuthController, createLiveFirebaseAuthAdapter, createUnconfiguredAuthAdapter } from "./auth.js";

export const WEBLLM_CDN = "https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/+esm";
export const MODEL_ID = "Qwen2.5-3B-Instruct-q4f16_1-MLC";
export const SAFE_MODEL_INPUT_TOKENS = 4096;
export const MAX_OUTPUT_TOKENS = 1024;
const PROMPT_SAFETY_TOKENS = 512;
const DEFAULT_TIMEOUTS = {
  config: 20_000,
  model: 10 * 60_000,
  generation: 90_000,
  validation: 20_000,
  fallback: 20_000,
  briefCreate: 20_000,
  briefValidate: 20_000,
  engineWait: 2_000,
  cleanup: 250,
};

export function createApplicationAuthenticatedFetch(fetchImpl, authAdapter, getAuthController) {
  return createAuthenticatedFetch(
    fetchImpl,
    authAdapter,
    (failure, context) => getAuthController?.()?.expireSession(failure, context),
    () => getAuthController?.()?.showServiceError(),
    () => getAuthController?.()?.getSessionContext(),
    true,
  );
}

function cloneProjectValue(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function createInMemoryProjectsRepository() {
  const scopes = new Map();
  let activeSession = null;
  let nextProjectId = 0;
  const scopeKey = (session) => `${session.uid}:${session.sessionGeneration}`;
  const isActive = (session) => Boolean(activeSession
    && activeSession.user === session?.user
    && activeSession.uid === session?.uid
    && activeSession.sessionGeneration === session?.sessionGeneration
    && activeSession.isCurrent());
  const ensureActive = (session) => {
    if (!isActive(session)) throw new Error("This saved project action belongs to an inactive session.");
  };
  const getScope = (session) => {
    ensureActive(session);
    const key = scopeKey(session);
    if (!scopes.has(key)) scopes.set(key, []);
    return scopes.get(key);
  };
  return {
    activateSession(session, isCurrent = () => true) { activeSession = { ...session, isCurrent }; },
    clearSession(session) {
      if (!session?.uid || !Number.isInteger(session.sessionGeneration)) return;
      scopes.delete(scopeKey(session));
      if (isActive(session)) activeSession = null;
    },
    async list(session) {
      await Promise.resolve();
      return cloneProjectValue(getScope(session));
    },
    async get(session, id) {
      await Promise.resolve();
      return cloneProjectValue(getScope(session).find((project) => project.id === id) ?? null);
    },
    async save(session, input) {
      await Promise.resolve();
      const projects = getScope(session);
      const existingIndex = input.id ? projects.findIndex((project) => project.id === input.id) : -1;
      const existing = existingIndex >= 0 ? projects[existingIndex] : null;
      const previousUpdated = existing ? Date.parse(existing.updated_at) : 0;
      const now = new Date(Math.max(Date.now(), Number.isNaN(previousUpdated) ? 0 : previousUpdated + 1)).toISOString();
      const project = {
        id: existing?.id ?? `project-${Date.now()}-${++nextProjectId}`,
        title: String(input.title || "Untitled project"),
        created_at: existing?.created_at ?? now,
        updated_at: now,
        state: cloneProjectValue(input.state),
      };
      if (existingIndex >= 0) projects.splice(existingIndex, 1, project);
      else projects.unshift(project);
      return cloneProjectValue(project);
    },
    async delete(session, id) {
      await Promise.resolve();
      const projects = getScope(session);
      const index = projects.findIndex((project) => project.id === id);
      if (index < 0) return false;
      projects.splice(index, 1);
      return true;
    },
  };
}

function originalProjectBrief(analysis) {
  const requirements = [];
  for (const category of ["confirmed", "unclear", "missing"]) {
    for (const item of analysis[category]) {
      const id = `req-${requirements.length + 1}`;
      requirements.push({
        id, category, requirement: item.requirement, source: analysis.analysis_mode,
        original_requirement_id: id, evidence: item.evidence ?? null, reason: item.reason ?? null,
      });
    }
  }
  return { project_title: analysis.project_type, original_analysis: analysis, requirements };
}

function projectBody({ title, state }) {
  if (!state?.brief) throw new Error("Analyze the request before saving a project.");
  if (!title.trim() || [...title].length > 200) throw new Error("Enter a project title of up to 200 characters.");
  const { original_analysis: analysis, requirements } = state.brief;
  const { original_text, analysis_mode, project_type, confirmed, unclear, missing } = analysis;
  if (requirements.length > 200 || confirmed.length + unclear.length + missing.length > 200) {
    throw new Error("A project may contain at most 200 requirements.");
  }
  const brief = {
    project_title: title,
    original_analysis: {
      original_text, analysis_mode, project_type,
      confirmed: confirmed.map(({ requirement, evidence }) => ({ requirement, evidence })),
      unclear: unclear.map(({ requirement, evidence, reason }) => ({ requirement, evidence, reason })),
      missing: missing.map(({ requirement, reason }) => ({ requirement, reason })),
    },
    requirements: requirements.map(({ id, requirement, category, source, original_requirement_id, evidence, reason }) =>
      ({ id, requirement, category, source, original_requirement_id, evidence, reason })),
  };
  const questions = (state.clarification_questions ?? []).map(({ id, requirement_ids, question, source, selected }) =>
    ({ id, requirement_ids, question, source, selected }));
  const body = JSON.stringify({ brief, questions });
  const encoder = new TextEncoder();
  if (encoder.encode(body).length > 4 * 1024 * 1024) throw new Error("Project is too large to store.");

  // Match validate_brief's source/evidence normalization for the compact storage limit.
  const originals = new Map(originalProjectBrief(analysis).requirements.map(item => [item.id, item]));
  for (const item of brief.requirements) {
    const original = originals.get(item.original_requirement_id);
    const unchanged = original && ["requirement", "category", "reason"].every(key => item[key] === original[key]);
    item.source = unchanged ? original.source : "manual";
    item.evidence = unchanged ? original.evidence : null;
  }
  if (encoder.encode(JSON.stringify({ brief, questions })).length > 1_000_000) {
    throw new Error("Project is too large to store.");
  }
  return body;
}

function projectPath(id) {
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) throw new Error("Project not found.");
  return `/api/projects/${id}`;
}

export function createApiProjectsRepository({ authenticatedFetch, authAdapter, getAuthController }) {
  let activeSession = null;
  const isCurrent = (session) => {
    const context = getAuthController()?.getSessionContext?.();
    let firebaseUser = null;
    try { firebaseUser = authAdapter?.getCurrentUser?.() ?? null; } catch {}
    return Boolean(session && activeSession?.user === session.user && activeSession.uid === session.uid
      && activeSession.sessionGeneration === session.sessionGeneration && context?.verified && context.user === session.user
      && context.uid === session.uid && context.generation === session.sessionGeneration
      && firebaseUser === session.user && firebaseUser?.uid === session.uid);
  };
  const assertCurrent = (session) => {
    if (!isCurrent(session)) throw new StaleAuthRequestError();
  };
  const request = async (session, url, options = {}) => {
    assertCurrent(session);
    const response = await authenticatedFetch(url, { ...options, headers: { "Content-Type": "application/json", ...options.headers } });
    assertCurrent(session);
    const payload = await response.json();
    // Parsing JSON is asynchronous too; never let its result cross a session boundary.
    assertCurrent(session);
    if (response.status !== (options.method === "POST" ? 201 : 200)) {
      throw new ApiError(response.status, payload?.error || `Project request failed (${response.status}).`);
    }
    return payload;
  };
  async function shareRequest(session, id, method) {
    const value = await request(session, `${projectPath(id)}/share`, {
      method, signal: AbortSignal.timeout(20_000),
    });
    assertCurrent(session);
    if (!["inactive", "active", "expired", "revoked"].includes(value?.status)
      || (method === "POST" && (value.status !== "active" || typeof value.token !== "string"
        || !/^[A-Za-z0-9_-]{43}$/.test(value.token)))) {
      throw new Error("The server returned an invalid sharing status.");
    }
    return value;
  }
  const fromFull = (value) => {
    projectPath(value.id);
    const { requirements, original_analysis } = value.brief;
    const state = {
      request_text: original_analysis.original_text,
      analysis: original_analysis,
      brief: value.brief,
      original_brief: originalProjectBrief(original_analysis),
      saved_brief: value.brief,
      brief_validated: true,
      clarification_questions: value.questions.map((question) => ({
        ...question,
        requirement_labels: question.requirement_ids.map((id) => requirements.find((item) => item.id === id)?.requirement ?? id),
        original_question: question.question,
        original_source: question.source,
        edited: false,
        manual: question.source === "manual",
      })),
      clarification_generated: value.questions.length > 0,
      clarification_no_candidates: false,
      clarification_snapshot: null,
      clarification_question_counter: 0,
      manual_requirement_counter: 0,
    };
    return { id: value.id, title: value.brief?.project_title ?? "Untitled project", created_at: value.created_at, updated_at: value.updated_at, state };
  };
  return {
    activateSession(session) { activeSession = session; },
    clearSession(session) { if (activeSession?.user === session?.user && activeSession?.sessionGeneration === session?.sessionGeneration) activeSession = null; },
    async list(session) {
      assertCurrent(session);
      const payload = await request(session, "/api/projects", { method: "GET" });
      assertCurrent(session);
      return payload.projects.map(({ id, project_title, created_at, updated_at }) => {
        projectPath(id);
        return { id, title: project_title, created_at, updated_at };
      });
    },
    async get(session, id) {
      assertCurrent(session);
      const value = await request(session, projectPath(id), { method: "GET" });
      assertCurrent(session);
      if (value.id !== id) throw new Error("Project not found.");
      return fromFull(value);
    },
    async save(session, input) {
      assertCurrent(session);
      const updating = input.id != null;
      const value = await request(session, updating ? projectPath(input.id) : "/api/projects", {
        method: updating ? "PUT" : "POST",
        body: projectBody(input),
        headers: updating && input.updatedAt ? { "If-Match": `"${input.updatedAt}"` } : {},
      });
      assertCurrent(session);
      if (updating && value.id !== input.id) throw new Error("Project not found.");
      return fromFull(value);
    },
    getShareStatus: (session, id) => shareRequest(session, id, "GET"),
    generateShare: (session, id) => shareRequest(session, id, "POST"),
    revokeShare: (session, id) => shareRequest(session, id, "DELETE"),
    listClientResponses(session, id, after) {
      const suffix = after ? `?after=${encodeURIComponent(after)}` : "";
      return request(session, `${projectPath(id)}/responses${suffix}`, {
        method: "GET", signal: AbortSignal.timeout(20_000),
      });
    },
    decideClientAnswer(session, id, responseId, questionId, input) {
      if (![responseId, questionId].every(key => typeof key === "string" && /^[0-9a-f]{64}$/.test(key))) {
        throw new Error("Response not found.");
      }
      return request(session, `${projectPath(id)}/responses/${responseId}/answers/${questionId}`, {
        method: "PUT", body: JSON.stringify(input), signal: AbortSignal.timeout(20_000),
      });
    },
    async delete(session, id) {
      assertCurrent(session);
      const result = await request(session, projectPath(id), { method: "DELETE" });
      assertCurrent(session);
      if (result.message !== "Project deleted successfully.") throw new Error("Could not confirm deletion.");
      return true;
    },
  };
}

export function createSavedProjectsController({ documentRef, repository, analysisController, authAdapter, getAuthController }) {
  const panel = documentRef.querySelector("#saved-projects");
  const list = documentRef.querySelector("#saved-project-list");
  const status = documentRef.querySelector("#saved-projects-status");
  const empty = documentRef.querySelector("#saved-projects-empty");
  const loadIndicator = documentRef.querySelector("#saved-projects-loading");
  const saveButton = documentRef.querySelector("#save-project-button");
  const newButton = documentRef.querySelector("#new-project-button");
  const dialog = documentRef.querySelector("#project-dialog");
  const dialogHeading = documentRef.querySelector("#project-dialog-heading");
  const dialogMessage = documentRef.querySelector("#project-dialog-message");
  const dialogInput = documentRef.querySelector("#project-dialog-title");
  const dialogInputLabel = documentRef.querySelector("#project-dialog-title-label");
  const dialogError = documentRef.querySelector("#project-dialog-error");
  const confirmButton = documentRef.querySelector("#project-dialog-confirm");
  const cancelButton = documentRef.querySelector("#project-dialog-cancel");
  let projects = [];
  let activeProjectId = null;
  let activeProjectTitle = "";
  let activeProjectUpdatedAt = null;
  let activeProjectBaseline = null;
  let reviewRefresh = 0;
  let activeSession = null;
  let modalState = null;
  let modalReturnFocus = null;
  let loadingToken = 0;
  let actionToken = 0;

  function sessionSnapshot() {
    const context = getAuthController()?.getSessionContext?.();
    let firebaseUser = null;
    try { firebaseUser = authAdapter?.getCurrentUser?.() ?? null; } catch {}
    if (!context?.verified || !context.uid || !context.user || context.user !== firebaseUser || context.user.uid !== context.uid) return null;
    return Object.freeze({ user: context.user, uid: context.uid, sessionGeneration: context.generation });
  }

  function snapshotIsCurrent(snapshot) {
    if (!snapshot) return false;
    const current = sessionSnapshot();
    return Boolean(current
      && current.user === snapshot.user
      && current.uid === snapshot.uid
      && current.sessionGeneration === snapshot.sessionGeneration);
  }

  const shareDialog = createShareDialog({ documentRef, repository, sessionIsCurrent: snapshotIsCurrent });

  const responseReview = createResponseReview({
    documentRef, repository, sessionIsCurrent: snapshotIsCurrent,
    onProjectChanged(id) {
      if (activeProjectId === id) void refreshReviewedProject(id);
      void loadProjects(activeSession, { announce: false });
    },
  });

  function showStatus(message, kind = "") {
    status.textContent = message;
    status.dataset.state = kind;
    status.hidden = !message;
  }

  async function refreshReviewedProject(id) {
    const snapshot = sessionSnapshot();
    const refresh = ++reviewRefresh;
    const action = actionToken;
    const warn = () => showStatus("The saved brief changed. Reopen this project before saving again.", "error");
    const stillCurrent = () => refresh === reviewRefresh && action === actionToken
      && activeProjectId === id && snapshotIsCurrent(snapshot);
    const draftMatches = () => JSON.stringify(analysisController.getProjectState()) === activeProjectBaseline;
    if (!stillCurrent()) return;
    if (!draftMatches()) { warn(); return; }
    try {
      const project = await repository.get(snapshot, id);
      if (!stillCurrent()) return;
      if (!project || !draftMatches()) { warn(); return; }
      analysisController.restoreProjectState(project.state);
      activeProjectUpdatedAt = project.updated_at;
      activeProjectTitle = project.title;
      activeProjectBaseline = JSON.stringify(analysisController.getProjectState());
      showStatus("The open brief includes the approved changes.", "success");
    } catch {
      if (stillCurrent()) warn();
    }
  }

  function closeDialog(restoreFocus = true) {
    if (dialog.open && typeof dialog.close === "function") dialog.close();
    dialog.open = false;
    dialog.hidden = true;
    dialogInput.value = "";
    dialogMessage.textContent = "";
    dialogHeading.textContent = "";
    confirmButton.disabled = false;
    cancelButton.disabled = false;
    modalState = null;
    if (dialogError) { dialogError.textContent = ""; dialogError.hidden = true; }
    if (restoreFocus && modalReturnFocus?.focus) modalReturnFocus.focus();
    modalReturnFocus = null;
  }

  function clearPrivateState(snapshot = activeSession) {
    loadingToken += 1;
    actionToken += 1;
    shareDialog?.reset();
    responseReview?.reset();
    if (snapshot) repository.clearSession(snapshot);
    projects = [];
    activeProjectId = null;
    activeProjectTitle = "";
    activeProjectUpdatedAt = null;
    activeProjectBaseline = null;
    activeSession = null;
    saveButton.disabled = false;
    confirmButton.disabled = false;
    list.replaceChildren();
    empty.hidden = false;
    if (loadIndicator) { loadIndicator.hidden = true; loadIndicator.textContent = ""; }
    showStatus("");
    closeDialog(false);
  }

  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Date unavailable" : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function renderProjects() {
    const owner = activeSession;
    list.replaceChildren();
    empty.hidden = projects.length > 0;
    for (const project of projects) {
      const item = documentRef.createElement("li");
      item.className = "saved-project-card";
      item.dataset.projectId = project.id;
      const details = documentRef.createElement("div");
      details.className = "saved-project-details";
      const title = documentRef.createElement("h3");
      title.textContent = project.title;
      const dates = documentRef.createElement("p");
      dates.className = "saved-project-dates";
      dates.textContent = `Created ${formatDate(project.created_at)} · Updated ${formatDate(project.updated_at)}`;
      details.append(title, dates);
      const actions = documentRef.createElement("div");
      actions.className = "saved-project-actions";
      const buttons = [["open", "Open"], ["edit", "Edit"], ["delete", "Delete"]];
      if (shareDialog && repository.getShareStatus) buttons.push(["share", "Share"]);
      if (responseReview) buttons.push(["responses", "View Client Responses"]);
      for (const [action, label] of buttons) {
        const button = documentRef.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.dataset.projectAction = action;
        button.dataset.projectId = project.id;
        button.addEventListener("click", () => {
          if (!snapshotIsCurrent(owner) || saveButton.disabled) return;
          if (action === "open") void openProject(project.id);
          else if (action === "edit") openEditDialog(project);
          else if (action === "delete") openDeleteDialog(project);
          else if (action === "share") shareDialog.open(project.id, owner, button);
          else responseReview.open(project.id, owner, button);
        });
        actions.append(button);
      }
      item.append(details, actions);
      list.append(item);
    }
  }

  async function loadProjects(snapshot = sessionSnapshot(), { announce = true } = {}) {
    if (!snapshot || !snapshotIsCurrent(snapshot)) return;
    const token = ++loadingToken;
    activeSession = snapshot;
    empty.hidden = true;
    const beforeLoad = new Map(projects.map(project => [project.id, project]));
    if (loadIndicator) { loadIndicator.textContent = "Loading saved projects…"; loadIndicator.hidden = false; }
    if (announce) showStatus("");
    try {
      const loaded = await repository.list(snapshot);
      if (token !== loadingToken || !snapshotIsCurrent(snapshot)) return;
      // Reconcile writes that completed while the list was in flight.
      const changed = projects.filter(project => beforeLoad.get(project.id) !== project);
      const currentIds = new Set(projects.map(project => project.id));
      const changedIds = new Set(changed.map(project => project.id));
      projects = [...changed, ...loaded.filter(({ id }) =>
        !changedIds.has(id) && (!beforeLoad.has(id) || currentIds.has(id)))];
      renderProjects();
      if (!announce || changed.length || saveButton.disabled) return;
      showStatus(projects.length ? `${projects.length} saved project${projects.length === 1 ? "" : "s"}.` : "No saved projects yet.", "success");
    } catch (failure) {
      if (token !== loadingToken || !snapshotIsCurrent(snapshot)) return;
      empty.hidden = true;
      if (announce) showStatus(`Could not load saved projects: ${failure?.message || "Please retry."}`, "error");
    } finally {
      if (token === loadingToken && snapshotIsCurrent(snapshot)) {
        if (loadIndicator) loadIndicator.hidden = true;
      }
    }
  }

  async function saveProject() {
    if (saveButton.disabled) return;
    const snapshot = sessionSnapshot();
    if (!snapshot) { showStatus("Verify your session before saving projects.", "error"); return; }
    const state = analysisController.getProjectState();
    if (!state.request_text.trim() && !state.analysis) { showStatus("Enter a client request before saving a project.", "error"); return; }
    if (!state.brief) {
      showStatus("Analyze the request to create a brief before saving.", "error");
      return;
    }
    if (!state.brief_validated || JSON.stringify(state.brief) !== JSON.stringify(state.saved_brief)) {
      showStatus("Use Save Changes to validate the current brief before saving the project.", "error");
      return;
    }
    if (state.clarification_questions.length && state.clarification_outdated) {
      showStatus("Clarification questions are outdated. Regenerate them or delete all questions before saving.", "error");
      return;
    }
    const token = ++actionToken;
    saveButton.disabled = true;
    showStatus("Saving project…");
    const title = state.brief?.project_title ?? "";
    try {
      const saved = await repository.save(snapshot, { id: activeProjectId, title, state, updatedAt: activeProjectUpdatedAt });
      if (token !== actionToken || !snapshotIsCurrent(snapshot)) return;
      activeProjectId = saved.id;
      activeProjectTitle = saved.title;
      activeProjectUpdatedAt = saved.updated_at;
      activeProjectBaseline = JSON.stringify(state);
      projects = [saved, ...projects.filter((project) => project.id !== saved.id)];
      renderProjects();
      showStatus(`Saved “${saved.title}”.`, "success");
    } catch (failure) {
      if (token === actionToken && snapshotIsCurrent(snapshot)) showStatus(`Could not save project: ${failure?.message || "Please retry."}`, "error");
    } finally {
      if (token === actionToken && snapshotIsCurrent(snapshot)) saveButton.disabled = false;
    }
  }

  async function openProject(id) {
    const snapshot = sessionSnapshot();
    if (!snapshot) { showStatus("Verify your session before opening projects.", "error"); return; }
    const token = ++actionToken;
    showStatus("Opening project…");
    try {
      const project = await repository.get(snapshot, id);
      if (token !== actionToken || !snapshotIsCurrent(snapshot)) return;
      if (!project) throw new Error("That saved project is no longer available.");
      analysisController.restoreProjectState(project.state);
      activeProjectId = project.id;
      activeProjectTitle = project.title;
      activeProjectUpdatedAt = project.updated_at;
      activeProjectBaseline = JSON.stringify(analysisController.getProjectState());
      showStatus(`Opened “${project.title}”.`, "success");
    } catch (failure) {
      if (token === actionToken && snapshotIsCurrent(snapshot)) showStatus(`Could not open project: ${failure?.message || "Please retry."}`, "error");
    }
  }

  function openDialog(state, title, message) {
    modalState = state;
    modalReturnFocus = documentRef.activeElement;
    dialogHeading.textContent = title;
    dialogMessage.textContent = message;
    const isDelete = state.mode === "delete";
    dialogInput.hidden = isDelete;
    dialogInputLabel.hidden = isDelete;
    dialogInput.value = isDelete ? "" : state.project.title;
    dialogInput.setAttribute("aria-label", "Project title");
    confirmButton.textContent = isDelete ? "Delete project" : "Save title";
    if (dialogError) { dialogError.textContent = ""; dialogError.hidden = true; }
    dialog.hidden = false;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.open = true;
    if (!isDelete) dialogInput.focus();
    else confirmButton.focus();
  }

  function openEditDialog(project) { openDialog({ mode: "edit", project }, "Rename saved project", "Choose a title for this project."); }
  function openDeleteDialog(project) { openDialog({ mode: "delete", project }, "Delete saved project?", `“${project.title}” will be permanently deleted from your account.`); }

  async function confirmDialog() {
    if (confirmButton.disabled) return;
    const state = modalState;
    const snapshot = sessionSnapshot();
    if (!state || !snapshot) { closeDialog(); return; }
    if (state.mode === "edit" && !dialogInput.value.trim()) {
      dialogError.textContent = "Enter a project title.";
      dialogError.hidden = false;
      dialogInput.focus();
      return;
    }
    const token = ++actionToken;
    confirmButton.disabled = true;
    dialogError.hidden = true;
    try {
      if (state.mode === "delete") {
        cancelButton.disabled = true;
        const deleted = await repository.delete(snapshot, state.project.id);
        if (token !== actionToken || modalState !== state || !snapshotIsCurrent(snapshot)) return;
        if (deleted === false) throw new Error("Project not found.");
        projects = projects.filter((project) => project.id !== state.project.id);
        if (activeProjectId === state.project.id) {
          activeProjectId = null;
          activeProjectTitle = "";
          activeProjectUpdatedAt = null;
          activeProjectBaseline = null;
        }
        renderProjects();
        closeDialog();
        showStatus("Project deleted.", "success");
      } else {
        const title = dialogInput.value.trim();
        const stored = await repository.get(snapshot, state.project.id);
        if (token !== actionToken || modalState !== state || !snapshotIsCurrent(snapshot)) return;
        if (!stored) throw new Error("Project not found.");
        const renamed = await repository.save(snapshot, { id: stored.id, state: stored.state, title, updatedAt: stored.updated_at });
        if (token !== actionToken || modalState !== state || !snapshotIsCurrent(snapshot)) return;
        projects = [renamed, ...projects.filter(project => project.id !== renamed.id)];
        if (activeProjectId === renamed.id) {
          activeProjectTitle = renamed.title;
          if (activeProjectUpdatedAt === stored.updated_at) {
            const clean = JSON.stringify(analysisController.getProjectState()) === activeProjectBaseline;
            activeProjectUpdatedAt = renamed.updated_at;
            analysisController.renameProject(renamed.title);
            if (clean) activeProjectBaseline = JSON.stringify(analysisController.getProjectState());
          }
        }
        renderProjects();
        closeDialog();
        showStatus(`Renamed to “${renamed.title}”.`, "success");
      }
    } catch (failure) {
      if (token === actionToken && modalState === state && snapshotIsCurrent(snapshot)) {
        dialogError.textContent = `Could not ${state.mode === "delete" ? "delete" : "update"} project: ${failure?.message || "Please retry."}`;
        dialogError.hidden = false;
      }
    } finally {
      if (token === actionToken && modalState === state && snapshotIsCurrent(snapshot)) {
        confirmButton.disabled = false;
        cancelButton.disabled = false;
      }
    }
  }

  newButton.addEventListener("click", () => {
    actionToken += 1;
    closeDialog(false);
    activeProjectId = null;
    activeProjectTitle = "";
    activeProjectUpdatedAt = null;
    activeProjectBaseline = null;
    analysisController.clear();
    saveButton.disabled = false;
    showStatus("Started a new project.", "success");
    documentRef.querySelector("#message")?.focus();
  });
  saveButton.addEventListener("click", () => { void saveProject(); });
  confirmButton.addEventListener("click", () => { void confirmDialog(); });
  function dismissDialog() {
    if (!cancelButton.disabled) closeDialog();
  }
  cancelButton.addEventListener("click", dismissDialog);
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); dismissDialog(); });
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dismissDialog(); });

  return {
    onSessionChange() { clearPrivateState(activeSession); },
    async onSessionVerified() {
      const snapshot = sessionSnapshot();
      if (!snapshot) return;
      repository.activateSession(snapshot, () => snapshotIsCurrent(snapshot));
      activeSession = snapshot;
      await loadProjects(snapshot);
    },
    clearPrivateState,
    reload: () => loadProjects(),
    getActiveProject: () => ({ id: activeProjectId, title: activeProjectTitle }),
  };
}

export function bootstrapApplication({ documentRef, fetchImpl, authAdapter }) {
  let analysisController = null;
  let authController = null;
  const authenticatedFetch = createApplicationAuthenticatedFetch(fetchImpl, authAdapter, () => authController);
  analysisController = createAnalysisController({
    documentRef,
    fetchImpl: authenticatedFetch,
    getSessionContext: () => authController?.getSessionContext(),
  });
  const savedProjectsController = createSavedProjectsController({
    documentRef,
    repository: globalThis.briefReadyProjectsRepository ?? createApiProjectsRepository({ authenticatedFetch, authAdapter, getAuthController: () => authController }),
    analysisController,
    authAdapter,
    getAuthController: () => authController,
  });
  authController = createAuthController({
    documentRef,
    authAdapter,
    authenticatedFetch,
    onSessionChange: (previous, next) => {
      if (previous?.uid && (previous.uid !== next?.uid || previous !== next)) analysisController?.clear();
      savedProjectsController.onSessionChange(previous, next);
    },
    onSessionCandidate: (user) => { analysisController?.discardRestartDraftUnlessUid(user?.uid ?? null); },
    onSessionVerified: async (user) => {
      analysisController?.restoreRestartDraft(user.uid);
      await savedProjectsController.onSessionVerified(user);
    },
  });
  return { authenticatedFetch, analysisController, authController, savedProjectsController };
}

class TimeoutError extends Error {}
class MalformedOutputError extends Error {}
class ValidationRejectionError extends Error {}
class OversizedPromptError extends Error {}
class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function estimateInputTokens(text) {
  // Two characters per token is intentionally conservative for mixed-language input.
  return Math.ceil(text.length / 2);
}

function isPlainAnalysisObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  const requiredKeys = ["confirmed", "missing", "project_type", "unclear"];
  const actualKeys = Object.keys(value).sort();
  return actualKeys.length === requiredKeys.length
    && requiredKeys.every((key, index) => actualKeys[index] === key)
    && typeof value.project_type === "string"
    && value.project_type.trim().length > 0
    && Array.isArray(value.confirmed)
    && Array.isArray(value.unclear)
    && Array.isArray(value.missing);
}

export function createAnalysisController({
  documentRef,
  fetchImpl = (...args) => fetch(...args),
  getGpu = () => globalThis.navigator?.gpu,
  loadWebLLM = () => import(WEBLLM_CDN),
  timers = globalThis,
  timeoutOverrides = {},
  safeInputTokens = SAFE_MODEL_INPUT_TOKENS,
  windowRef = globalThis.window,
  sessionStorageRef = globalThis.sessionStorage,
  getSessionContext = null,
}) {
  const timeout = { ...DEFAULT_TIMEOUTS, ...timeoutOverrides };
  const get = (selector) => documentRef.querySelector(selector);
  const form = get("#request-form");
  const controls = get("#controls");
  const message = get("#message");
  const count = get("#count");
  const original = get("#original");
  const error = get("#error");
  const loading = get("#loading");
  const loadingProgress = get("#loading-progress");
  const analysis = get("#analysis");
  const briefSection = get("#editable-brief");
  const briefStatus = get("#brief-status");
  const briefTitleInput = get("#brief-title");
  const briefLoading = get("#brief-loading");
  const briefError = get("#brief-error");
  const briefSaveButton = get("#save-brief-button");
  const briefResetButton = get("#reset-brief-button");
  const briefOriginalAnalysis = get("#brief-original-analysis");
  const questionsGenerateButton = get("#generate-questions-button");
  const questionsAddButton = get("#add-question-button");
  const questionsList = get("#questions-list");
  const questionsTotal = get("#questions-total-count");
  const questionsSelected = get("#questions-selected-count");
  const questionsHint = get("#questions-hint");
  const questionsLoading = get("#questions-loading");
  const questionsError = get("#questions-error");
  const questionsEmpty = get("#questions-empty");
  const questionsOutdated = get("#questions-outdated");
  const clearButton = get("#clear-button");
  const unresponsiveNotice = get("#unresponsive-notice");
  const restartButton = get("#restart-ai-button");
  const hasSessionContextProvider = typeof getSessionContext === "function";
  const currentSessionContext = getSessionContext ?? (() => null);
  const pendingRequestKey = "briefready_pending_request";
  if (!hasSessionContextProvider && sessionStorageRef) {
    const legacyDraft = sessionStorageRef.getItem(pendingRequestKey);
    if (legacyDraft !== null) { message.value = legacyDraft; sessionStorageRef.removeItem(pendingRequestKey); }
  }

  let configPromise = null;
  let engineInitialization = null;
  let engine = null;
  let activeGenerationPromise = null;
  let requestToken = 0;
  let activeTask = null;
  let engineUnresponsive = false;
  let briefState = null;
  let originalBriefState = null;
  let savedBriefState = null;
  let originalAnalysisState = null;
  let briefValidated = false;
  let briefRequestToken = 0;
  let briefRequestController = null;
  let manualRequirementCounter = 0;
  let clarificationQuestions = [];
  let clarificationQuestionCounter = 0;
  let clarificationRequestToken = 0;
  let clarificationController = null;
  let clarificationGenerating = false;
  let clarificationGenerated = false;
  let clarificationNoCandidates = false;
  let clarificationSnapshot = null;
  let clarificationPendingFingerprint = null;
  let clarificationAreOutdated = false;

  function markEngineUnresponsive() {
    engineUnresponsive = true;
    if (unresponsiveNotice) unresponsiveNotice.hidden = false;
  }

  restartButton?.addEventListener("click", () => {
    const session = currentSessionContext();
    if (sessionStorageRef && hasSessionContextProvider && session?.verified && session.uid) {
      sessionStorageRef.setItem(pendingRequestKey, JSON.stringify({ uid: session.uid, request_text: message.value }));
    } else if (sessionStorageRef && !hasSessionContextProvider) sessionStorageRef.setItem(pendingRequestKey, message.value);
    windowRef?.location?.reload();
  });

  function restoreRestartDraft(uid) {
    if (!sessionStorageRef) return false;
    const saved = sessionStorageRef.getItem(pendingRequestKey);
    if (!saved) return false;
    sessionStorageRef.removeItem(pendingRequestKey);
    try {
      const draft = JSON.parse(saved);
      const session = currentSessionContext();
      if (draft?.uid !== uid || session?.uid !== uid || !session?.verified || typeof draft.request_text !== "string") return false;
      message.value = draft.request_text;
      updateCount();
      return true;
    } catch { return false; }
  }

  function discardRestartDraftUnlessUid(uid) {
    if (!sessionStorageRef) return false;
    const saved = sessionStorageRef.getItem(pendingRequestKey);
    if (!saved) return false;
    try {
      const draft = JSON.parse(saved);
      if (uid && draft?.uid === uid && typeof draft.request_text === "string") return true;
    } catch {}
    sessionStorageRef.removeItem(pendingRequestKey);
    return false;
  }

  function updateCount() {
    count.textContent = `${message.value.length.toLocaleString("en-US")} / 10,000`;
  }

  function clearResponse() {
    original.textContent = "";
    error.textContent = "";
    if (get("#project-type")) get("#project-type").textContent = "";
    if (get("#analysis-mode")) get("#analysis-mode").textContent = "";
    for (const category of ["confirmed", "unclear", "missing"]) {
      const list = get(`#${category}-list`);
      if (list) list.replaceChildren();
      const count = get(`#${category}-count`);
      if (count) count.textContent = "0";
      const label = get(`#${category}-label`);
      if (label) label.textContent = "items";
      const empty = get(`[data-empty="${category}"]`);
      if (empty) empty.hidden = false;
    }
    analysis.hidden = true;
    const note = get("#analysis-note");
    if (note) {
      note.textContent = "";
      note.hidden = true;
    }
    resetBriefState();
  }

  function cloneJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  function copyBriefState(state) { return state ? cloneJson(state) : null; }

  function briefFingerprint(state) {
    if (!state) return null;
    return JSON.stringify({
      project_title: state.project_title,
      requirements: state.requirements.map(({ id, requirement, category, reason }) => ({ id, requirement, category, reason })),
    });
  }

  function hasCurrentValidatedBrief() {
    return Boolean(briefValidated && briefState && savedBriefState
      && briefFingerprint(briefState) === briefFingerprint(savedBriefState));
  }

  function updateClarificationState() {
    const isReady = hasCurrentValidatedBrief();
    if (questionsGenerateButton) questionsGenerateButton.disabled = !isReady || clarificationGenerating;
    if (questionsAddButton) questionsAddButton.disabled = !isReady || clarificationGenerating;
    if (questionsHint) {
      questionsHint.textContent = clarificationGenerating
        ? "Question generation is in progress."
        : isReady
          ? "Questions use the latest validated brief."
          : "Save Changes to validate the current brief before generating questions.";
    }
    if (questionsTotal) questionsTotal.textContent = String(clarificationQuestions.length);
    if (questionsSelected) questionsSelected.textContent = String(clarificationQuestions.filter((item) => item.selected).length);
    if (questionsLoading) {
      questionsLoading.hidden = !clarificationGenerating;
      questionsLoading.textContent = clarificationGenerating ? "Generating clarification questions..." : "";
    }
    if (questionsError) questionsError.hidden = !questionsError.textContent;
    if (questionsOutdated) questionsOutdated.hidden = !clarificationAreOutdated;
    if (questionsEmpty) {
      questionsEmpty.hidden = clarificationQuestions.length > 0;
      if (!clarificationQuestions.length) {
        questionsEmpty.textContent = !isReady
          ? "Validate a brief to generate clarification questions."
          : clarificationGenerated && clarificationNoCandidates
            ? "There are no unclear or missing requirements to clarify."
            : clarificationGenerated
              ? "All questions were removed. Generate questions again or add a manual question."
              : "Generate questions from the unclear and missing requirements in the validated brief.";
      }
    }
  }

  function resetClarificationQuestions() {
    clarificationRequestToken += 1;
    clarificationGenerating = false;
    clarificationGenerated = false;
    clarificationNoCandidates = false;
    clarificationQuestions = [];
    clarificationSnapshot = null;
    clarificationPendingFingerprint = null;
    clarificationController?.abort();
    clarificationController = null;
    clarificationAreOutdated = false;
    if (questionsError) { questionsError.textContent = ""; questionsError.hidden = true; }
    if (questionsList) questionsList.replaceChildren();
    updateClarificationState();
  }

  function markClarificationQuestionsOutdatedIfNeeded() {
    if (clarificationSnapshot && briefFingerprint(briefState) !== clarificationSnapshot) {
      clarificationAreOutdated = true;
    }
    if (clarificationGenerating && clarificationPendingFingerprint !== briefFingerprint(briefState)) {
      clarificationRequestToken += 1;
      clarificationController?.abort();
      clarificationController = null;
      clarificationPendingFingerprint = null;
      clarificationGenerating = false;
    }
    updateClarificationState();
  }

  function renderClarificationQuestions() {
    if (!questionsList) return;
    questionsList.replaceChildren();
    for (const question of clarificationQuestions) {
      const card = documentRef.createElement("li");
      card.className = "question-card";
      const top = documentRef.createElement("div");
      top.className = "question-card-top";
      const selectLabel = documentRef.createElement("label");
      selectLabel.className = "question-select-label";
      const checkbox = documentRef.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = question.selected;
      checkbox.setAttribute("aria-label", "Select question for future sharing");
      checkbox.addEventListener("change", () => {
        question.selected = checkbox.checked;
        updateClarificationState();
      });
      const selectText = documentRef.createElement("span");
      selectText.textContent = "Select";
      selectLabel.append(checkbox, selectText);
      const source = documentRef.createElement("span");
      source.className = "brief-source question-source";
      source.textContent = ({ ai: "AI", fallback: "Fallback", manual: "Manual" })[question.source] ?? "Manual";
      top.append(selectLabel, source);
      card.append(top);

      const associated = documentRef.createElement("p");
      associated.className = "question-requirement";
      associated.textContent = question.requirement_labels?.length
        ? `Associated requirements: ${question.requirement_labels.join("; ")}`
        : "No associated requirement";
      card.append(associated);

      if (question.manual) {
        const requirementSelect = documentRef.createElement("select");
        requirementSelect.className = "question-requirement-select";
        requirementSelect.setAttribute("aria-label", "Associated unclear or missing requirement");
        const none = documentRef.createElement("option");
        none.value = "";
        none.textContent = "No associated requirement";
        requirementSelect.append(none);
        for (const item of briefState?.requirements ?? []) {
          if (!["unclear", "missing"].includes(item.category)) continue;
          const option = documentRef.createElement("option");
          option.value = item.id;
          option.textContent = `${item.category}: ${item.requirement}`;
          requirementSelect.append(option);
        }
        requirementSelect.value = question.requirement_ids?.[0] ?? "";
        requirementSelect.addEventListener("change", () => {
          const selected = briefState?.requirements.find((item) => item.id === requirementSelect.value);
          question.requirement_ids = selected ? [selected.id] : [];
          question.requirement_labels = selected ? [selected.requirement] : [];
          associated.textContent = question.requirement_labels.length
            ? `Associated requirements: ${question.requirement_labels.join("; ")}`
            : "No associated requirement";
        });
        card.append(requirementSelect);
      }

      const input = documentRef.createElement("textarea");
      input.className = "question-textarea";
      input.rows = 3;
      input.value = question.question;
      input.setAttribute("aria-label", "Clarification question");
      input.addEventListener("input", () => {
        question.question = input.value;
        question.edited = question.question !== question.original_question;
        question.source = question.edited ? "manual" : question.original_source;
        source.dataset.draft = String(question.edited && !question.manual);
        source.textContent = ({ ai: "AI", fallback: "Fallback", manual: "Manual" })[question.source] ?? "Manual";
      });
      card.append(input);

      const remove = documentRef.createElement("button");
      remove.className = "question-delete";
      remove.type = "button";
      remove.textContent = "Delete question";
      remove.addEventListener("click", () => {
        clarificationQuestions = clarificationQuestions.filter((item) => item.id !== question.id);
        if (!clarificationQuestions.length) {
          clarificationSnapshot = null;
          clarificationAreOutdated = false;
        }
        renderClarificationQuestions();
        updateClarificationState();
      });
      card.append(remove);
      questionsList.append(card);
    }
    updateClarificationState();
  }

  function isCurrentQuestionRequest(requestToken, fingerprint, task) {
    return requestToken === clarificationRequestToken
      && !task.controller.signal.aborted
      && fingerprint === briefFingerprint(briefState)
      && hasCurrentValidatedBrief();
  }

  function parseQuestionOutput(rawText, schema, unresolvedIds) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (failure) {
      throw new MalformedOutputError(`Invalid question JSON: ${failure.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, "questions")) {
      throw new MalformedOutputError("Expected exactly one questions array.");
    }
    validateSchemaValue(parsed, schema, "questions");
    if (!Array.isArray(parsed.questions)) throw new MalformedOutputError("questions must be an array.");
    for (const [index, item] of parsed.questions.entries()) {
      if (!item || typeof item !== "object" || Array.isArray(item)
        || Object.keys(item).sort().join(",") !== "question,requirement_ids") {
        throw new MalformedOutputError(`questions[${index}] must contain only requirement_ids and question.`);
      }
      if (!Array.isArray(item.requirement_ids) || item.requirement_ids.length === 0
        || item.requirement_ids.some((id) => typeof id !== "string" || !unresolvedIds.has(id))) {
        throw new MalformedOutputError(`questions[${index}].requirement_ids must reference current unclear or missing requirements.`);
      }
      if (new Set(item.requirement_ids).size !== item.requirement_ids.length) {
        throw new MalformedOutputError(`questions[${index}].requirement_ids contains duplicate IDs.`);
      }
      if (typeof item.question !== "string" || !item.question.trim() || item.question.length > 2_000) {
        throw new MalformedOutputError(`questions[${index}].question must be non-blank text of at most 2,000 characters.`);
      }
    }
    return parsed.questions;
  }

  function parseQuestionResponse(data, expectedMode, unresolvedIds) {
    if (!data || typeof data !== "object" || Array.isArray(data)
      || Object.keys(data).sort().join(",") !== "generation_mode,questions"
      || data.generation_mode !== expectedMode || !Array.isArray(data.questions)) {
      throw new MalformedOutputError("The server returned an invalid question response.");
    }
    const questions = data.questions.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)
        || Object.keys(item).sort().join(",") !== "id,question,requirement_ids,source"
        || typeof item.id !== "string"
        || typeof item.question !== "string" || !item.question.trim()
        || (expectedMode === "ai" && item.question.length > 2_000)
        || item.source !== expectedMode || !Array.isArray(item.requirement_ids)
        || !item.requirement_ids.length || item.requirement_ids.some((id) => !unresolvedIds.has(id))
        || new Set(item.requirement_ids).size !== item.requirement_ids.length) {
        throw new MalformedOutputError(`The server returned an invalid question at index ${index}.`);
      }
      return item;
    });
    const coveredIds = new Set(questions.flatMap((item) => item.requirement_ids));
    if (coveredIds.size !== unresolvedIds.size || [...unresolvedIds].some((id) => !coveredIds.has(id))) {
      throw new MalformedOutputError("The server response does not cover every unresolved requirement.");
    }
    return questions;
  }

  async function requestFallbackQuestions(brief, task, unresolvedIds) {
    const result = await fetchJson(
      "/api/questions/fallback",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(copyBriefState(brief)) },
      task,
      timeout.questionsFallback ?? timeout.fallback,
      "Fallback question generation timed out.",
    );
    return parseQuestionResponse(result, "fallback", unresolvedIds);
  }

  async function requestAiQuestions(brief, unresolved, config, task, requestToken, fingerprint) {
    if (config.model_id !== MODEL_ID) throw new Error("The configured question model does not match the loaded local model.");
    if (engineUnresponsive) throw new Error("The local AI engine is unresponsive.");
    const model = await getEngine(config.model_id, task);
    if (!isCurrentQuestionRequest(requestToken, fingerprint, task)) return null;
    if (!model) throw new Error("The local AI model is not available.");
    const unresolvedIds = new Set(unresolved.map((item) => item.id));
    const requirementsOnly = unresolved.map(({ id, category, requirement, reason }) => ({ id, category, requirement, reason }));
    const baseMessages = [
      { role: "system", content: config.system_prompt },
      { role: "user", content: JSON.stringify({ requirements: requirementsOnly }) },
    ];
    let correction = null;
    let previousRaw = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!isCurrentQuestionRequest(requestToken, fingerprint, task)) return null;
      const messages = correction ? [
        ...baseMessages,
        { role: "assistant", content: previousRaw },
        { role: "user", content: `Correct the question JSON. ${correction} Return only an object with exactly a questions array; each item contains only requirement_ids and question.` },
      ] : baseMessages;
      assertPromptBudget(messages);
      let completion;
      try {
        completion = await runSharedGeneration(
          model,
          messages,
          config.json_schema,
          () => isCurrentQuestionRequest(requestToken, fingerprint, task),
        );
      } catch (failure) {
        if (failure instanceof TimeoutError) markEngineUnresponsive();
        throw failure;
      }
      if (!isCurrentQuestionRequest(requestToken, fingerprint, task)) return null;
      previousRaw = completion?.choices?.[0]?.message?.content;
      try {
        if (completion?.choices?.[0]?.finish_reason === "length") {
          throw new MalformedOutputError("The model output was truncated at the output token limit.");
        }
        if (typeof previousRaw !== "string") throw new MalformedOutputError("The model returned no question JSON text.");
        const questions = parseQuestionOutput(previousRaw, config.json_schema, unresolvedIds);
        const result = await fetchJson(
          "/api/questions/validate",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ brief: copyBriefState(brief), questions }),
          },
          task,
          timeout.questionsValidate ?? timeout.validation,
          "Question validation timed out.",
        );
        return parseQuestionResponse(result, "ai", unresolvedIds);
      } catch (failure) {
        if (!isCurrentQuestionRequest(requestToken, fingerprint, task)) return null;
        const retryable = failure instanceof MalformedOutputError
          || (failure instanceof ApiError && [400, 422].includes(failure.status));
        if (attempt === 0 && retryable) {
          correction = failure.message;
          continue;
        }
        throw failure;
      }
    }
    throw new Error("Question generation failed validation.");
  }

  function commitGeneratedQuestions(results, brief, fingerprint) {
    const requirementById = new Map(brief.requirements.map((item) => [item.id, item]));
    const manualQuestions = clarificationQuestions.filter((item) => item.manual).map((item) => {
      const requirementIds = (item.requirement_ids ?? []).filter((id) => {
        const requirement = requirementById.get(id);
        return requirement && ["unclear", "missing"].includes(requirement.category);
      });
      return {
        ...item,
        requirement_ids: requirementIds,
        requirement_labels: requirementIds.map((id) => requirementById.get(id).requirement),
      };
    });
    clarificationQuestions = [
      ...results.map((item) => {
        const requirementIds = [...item.requirement_ids];
        return {
          id: item.id,
          requirement_ids: requirementIds,
          requirement_labels: requirementIds.map((id) => requirementById.get(id)?.requirement).filter(Boolean),
          question: item.question,
          original_question: item.question,
          original_source: item.source,
          source: item.source,
          selected: true,
          edited: false,
          manual: false,
        };
      }),
      ...manualQuestions,
    ];
    clarificationSnapshot = fingerprint;
    clarificationAreOutdated = false;
    clarificationGenerated = true;
    clarificationNoCandidates = !brief.requirements.some((item) => ["unclear", "missing"].includes(item.category));
    renderClarificationQuestions();
  }

  function refreshManualQuestionAssociations(brief) {
    const requirementById = new Map(brief.requirements.map((item) => [item.id, item]));
    clarificationQuestions = clarificationQuestions.map((item) => {
      if (!item.manual) return item;
      const requirementIds = (item.requirement_ids ?? []).filter((id) => {
        const requirement = requirementById.get(id);
        return requirement && ["unclear", "missing"].includes(requirement.category);
      });
      return {
        ...item,
        requirement_ids: requirementIds,
        requirement_labels: requirementIds.map((id) => requirementById.get(id).requirement),
      };
    });
  }

  async function generateClarificationQuestions() {
    if (!hasCurrentValidatedBrief() || clarificationGenerating) return;
    const requestToken = ++clarificationRequestToken;
    const fingerprint = briefFingerprint(briefState);
    const brief = copyBriefState(savedBriefState);
    const unresolved = brief.requirements.filter((item) => ["unclear", "missing"].includes(item.category));
    const task = { controller: new AbortController() };
    task.isCurrent = () => isCurrentQuestionRequest(requestToken, fingerprint, task);
    clarificationController = task.controller;
    clarificationPendingFingerprint = fingerprint;
    clarificationGenerating = true;
    if (questionsError) { questionsError.textContent = ""; questionsError.hidden = true; }
    updateClarificationState();
    try {
      if (!unresolved.length) {
        if (task.isCurrent()) commitGeneratedQuestions([], brief, fingerprint);
        return;
      }
      let results;
      try {
        const config = await fetchJson(
          "/api/questions/config",
          { method: "GET" },
          task,
          timeout.questionsConfig ?? timeout.config,
          "Loading question configuration timed out.",
        );
        if (!task.isCurrent()) return;
        results = await requestAiQuestions(brief, unresolved, config, task, requestToken, fingerprint);
      } catch (aiFailure) {
        if (!task.isCurrent()) return;
        if (aiFailure instanceof AuthError || aiFailure instanceof StaleAuthRequestError) throw aiFailure;
        results = await requestFallbackQuestions(brief, task, new Set(unresolved.map((item) => item.id)));
      }
      if (!task.isCurrent() || !results) return;
      commitGeneratedQuestions(results, brief, fingerprint);
    } catch (failure) {
      if (!task.isCurrent()) return;
      if (questionsError) {
        questionsError.textContent = `Could not generate questions: ${failure.message || "Please try again."}`;
        questionsError.hidden = false;
      }
    } finally {
      if (requestToken === clarificationRequestToken) {
        clarificationGenerating = false;
        clarificationPendingFingerprint = null;
        clarificationController = null;
        updateClarificationState();
      }
    }
  }

  function addManualQuestion() {
    if (!hasCurrentValidatedBrief() || clarificationGenerating) return;
    if (!clarificationQuestions.length) clarificationSnapshot = briefFingerprint(briefState);
    do { clarificationQuestionCounter += 1; }
    while (clarificationQuestions.some(item => item.id === `manual-question-${clarificationQuestionCounter}`));
    clarificationQuestions.push({
      id: `manual-question-${clarificationQuestionCounter}`,
      requirement_ids: [],
      requirement_labels: [],
      question: "",
      original_question: "",
      original_source: "manual",
      source: "manual",
      selected: true,
      edited: false,
      manual: true,
    });
    clarificationGenerated = true;
    clarificationNoCandidates = false;
    renderClarificationQuestions();
    questionsList?.lastElementChild?.querySelector("textarea")?.focus();
  }

  function briefPayload(state) {
    return {
      project_title: state.project_title,
      original_analysis: copyBriefState(state.original_analysis),
      requirements: state.requirements.map((item) => ({
        id: item.id,
        requirement: item.requirement,
        category: item.category,
        source: item.source,
        original_requirement_id: item.original_requirement_id,
        evidence: item.evidence,
        reason: item.reason,
      })),
    };
  }

  function briefHasValidShape(value) {
    return Boolean(value && typeof value === "object"
      && typeof value.project_title === "string"
      && value.original_analysis && typeof value.original_analysis === "object"
      && Array.isArray(value.requirements)
      && value.requirements.every((item) => item && typeof item.id === "string"
        && typeof item.requirement === "string"
        && ["confirmed", "unclear", "missing"].includes(item.category)
        && ["ai", "fallback", "manual"].includes(item.source)
        && (typeof item.original_requirement_id === "string" || item.original_requirement_id === null)
        && (typeof item.evidence === "string" || item.evidence === null)
        && (typeof item.reason === "string" || item.reason === null)));
  }

  function updateBriefStatus() {
    if (!briefState || !briefStatus) return;
    const edited = JSON.stringify(briefState) !== JSON.stringify(savedBriefState);
    briefStatus.textContent = edited ? "Unsaved Changes" : (briefValidated ? "Validated" : "Unsaved");
    briefStatus.dataset.edited = String(edited);
    markClarificationQuestionsOutdatedIfNeeded();
  }

  function originalRequirementFor(requirement) {
    return originalBriefState?.requirements.find((item) => item.id === requirement.id) ?? null;
  }

  function requirementMatchesOriginal(requirement, originalRequirement) {
    return Boolean(originalRequirement
      && requirement.requirement === originalRequirement.requirement
      && requirement.category === originalRequirement.category
      && (requirement.reason ?? null) === (originalRequirement.reason ?? null));
  }

  function syncRequirementProvenance(requirement) {
    const originalRequirement = originalRequirementFor(requirement);
    if (requirementMatchesOriginal(requirement, originalRequirement)) {
      requirement.source = originalRequirement.source;
      requirement.evidence = originalRequirement.evidence;
    } else {
      requirement.source = "manual";
      requirement.evidence = null;
    }
    return originalRequirement;
  }

  function updateRequirementProvenance(requirement, source, evidence) {
    const originalRequirement = syncRequirementProvenance(requirement);
    const changed = Boolean(originalRequirement && !requirementMatchesOriginal(requirement, originalRequirement));
    source.textContent = changed
      ? (originalRequirement.source === "manual" ? "Manual Draft" : "Edited Draft")
      : (originalRequirement ? ({ ai: "AI", fallback: "Fallback", manual: "Manual" })[originalRequirement.source] : "Manual");
    source.dataset.draft = String(changed);
    if (originalRequirement?.evidence) {
      evidence.textContent = `Original evidence: ${originalRequirement.evidence}`;
      evidence.hidden = false;
    } else {
      evidence.textContent = "";
      evidence.hidden = true;
    }
  }

  function updateBriefBusy(isBusy, text = "") {
    if (briefLoading) {
      briefLoading.textContent = text;
      briefLoading.hidden = !isBusy;
    }
    if (briefSaveButton) briefSaveButton.disabled = isBusy || !briefState;
    if (briefTitleInput) briefTitleInput.disabled = isBusy;
    if (briefResetButton) briefResetButton.disabled = isBusy || !originalBriefState;
    for (const kind of ["confirmed", "unclear", "missing"]) {
      const addButton = get(`#add-${kind}-item`);
      if (addButton) addButton.disabled = isBusy;
    }
    if (briefState) renderAllBriefItems();
  }

  function renderBriefItems(category) {
    const list = get(`#brief-${category}-list`);
    if (!list || !briefState) return;
    list.replaceChildren();
    briefState.requirements.forEach((requirement, index) => {
      if (requirement.category !== category) return;
      const row = documentRef.createElement("li");
      row.className = "brief-item-row";
      const input = documentRef.createElement("textarea");
      input.className = "brief-item-input";
      input.maxLength = 2_000;
      input.value = requirement.requirement;
      input.setAttribute("aria-label", `${category} requirement`);
      input.addEventListener("input", () => {
        briefState.requirements[index].requirement = input.value;
        updateRequirementProvenance(briefState.requirements[index], source, evidence);
        updateBriefStatus();
      });
      const meta = documentRef.createElement("div");
      meta.className = "brief-item-meta";
      const source = documentRef.createElement("span");
      source.className = "brief-source";
      meta.append(source);
      const remove = documentRef.createElement("button");
      remove.className = "brief-remove";
      remove.type = "button";
      remove.textContent = "Delete";
      remove.setAttribute("aria-label", `Delete ${category} requirement`);
      remove.disabled = Boolean(briefSaveButton?.disabled);
      remove.addEventListener("click", () => {
        briefState.requirements.splice(index, 1);
        renderAllBriefItems();
        updateBriefStatus();
      });
      meta.append(remove);
      row.append(input, meta);
      const reason = documentRef.createElement("textarea");
      reason.className = "brief-reason-input";
      reason.maxLength = 2_000;
      reason.value = requirement.reason ?? "";
      reason.placeholder = "Clarification reason (optional)";
      reason.setAttribute("aria-label", `${category} clarification reason`);
      reason.disabled = Boolean(briefSaveButton?.disabled);
      reason.addEventListener("input", () => {
        briefState.requirements[index].reason = reason.value || null;
        updateRequirementProvenance(briefState.requirements[index], source, evidence);
        updateBriefStatus();
      });
      row.append(reason);
      const evidence = documentRef.createElement("p");
      evidence.className = "brief-evidence";
      row.append(evidence);
      updateRequirementProvenance(requirement, source, evidence);
      const categorySelect = documentRef.createElement("select");
      categorySelect.className = "brief-category";
      categorySelect.setAttribute("aria-label", "Requirement category");
      for (const optionValue of ["confirmed", "unclear", "missing"]) {
        const option = documentRef.createElement("option");
        option.value = optionValue;
        option.textContent = optionValue;
        option.selected = optionValue === requirement.category;
        categorySelect.append(option);
      }
      categorySelect.value = requirement.category;
      categorySelect.disabled = Boolean(briefSaveButton?.disabled);
      categorySelect.addEventListener("change", () => {
        briefState.requirements[index].category = categorySelect.value;
        updateRequirementProvenance(briefState.requirements[index], source, evidence);
        renderAllBriefItems();
        updateBriefStatus();
      });
      row.append(categorySelect);
      input.disabled = Boolean(briefSaveButton?.disabled);
      list.append(row);
    });
  }

  function renderAllBriefItems() {
    for (const category of ["confirmed", "unclear", "missing"]) renderBriefItems(category);
  }

  function renderBrief() {
    if (!briefState || !briefSection) return;
    briefSection.hidden = false;
    if (briefTitleInput) briefTitleInput.value = briefState.project_title;
    if (briefOriginalAnalysis) briefOriginalAnalysis.textContent = JSON.stringify(originalAnalysisState, null, 2);
    renderAllBriefItems();
    updateBriefStatus();
    updateBriefBusy(false);
  }

  function unwrapBrief(responseData) {
    const candidate = responseData?.brief && typeof responseData.brief === "object" ? responseData.brief : responseData;
    if (!briefHasValidShape(candidate)) throw new Error("The server returned an invalid editable brief.");
    const brief = copyBriefState(candidate);
    brief.original_analysis = copyBriefState(originalAnalysisState);
    return brief;
  }

  async function populateBrief(data) {
    if (!briefSection) return;
    briefRequestController?.abort();
    const requestToken = ++briefRequestToken;
    const controller = new AbortController();
    briefRequestController = controller;
    const requestTask = { controller };
    originalAnalysisState = copyBriefState(data);
    briefSection.hidden = false;
    briefState = null;
    originalBriefState = null;
    savedBriefState = null;
    briefValidated = false;
    if (briefError) { briefError.textContent = ""; briefError.hidden = true; }
    if (briefStatus) briefStatus.textContent = "Loading";
    updateBriefBusy(true, "Creating editable brief...");
    try {
      const created = await fetchJson(
        "/api/brief/create",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) },
        requestTask,
        timeout.briefCreate ?? timeout.validation,
        "Creating the editable brief timed out.",
      );
      if (requestToken !== briefRequestToken) return;
      briefState = unwrapBrief(created);
      originalBriefState = copyBriefState(briefState);
      savedBriefState = copyBriefState(briefState);
      renderBrief();
    } catch (failure) {
      if (requestToken !== briefRequestToken) return;
      if (briefStatus) briefStatus.textContent = "Unavailable";
      if (briefError) {
        briefError.textContent = `Could not create editable brief: ${failure.message || "Please try again."}`;
        briefError.hidden = false;
      }
      updateBriefBusy(false);
    } finally {
      if (requestToken === briefRequestToken) briefRequestController = null;
    }
  }

  async function saveBrief() {
    if (!briefState || briefSaveButton?.disabled) return;
    briefRequestController?.abort();
    const requestToken = ++briefRequestToken;
    const controller = new AbortController();
    briefRequestController = controller;
    const requestTask = { controller };
    const submittedBrief = briefPayload(briefState);
    if (briefError) { briefError.textContent = ""; briefError.hidden = true; }
    updateBriefBusy(true, "Validating changes...");
    try {
      const validated = await fetchJson(
        "/api/brief/validate",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(submittedBrief) },
        requestTask,
        timeout.briefValidate ?? timeout.validation,
        "Validating the editable brief timed out.",
      );
      if (requestToken !== briefRequestToken) return;
      const normalized = unwrapBrief(validated);
      briefState = normalized;
      savedBriefState = copyBriefState(normalized);
      briefValidated = true;
      refreshManualQuestionAssociations(normalized);
      renderClarificationQuestions();
      renderBrief();
      if (briefError) briefError.hidden = true;
    } catch (failure) {
      if (requestToken !== briefRequestToken) return;
      if (briefError) {
        briefError.textContent = `Could not save changes: ${failure.message || "Please try again."}`;
        briefError.hidden = false;
      }
      updateBriefBusy(false);
      renderAllBriefItems();
      updateBriefStatus();
    } finally {
      if (requestToken === briefRequestToken) briefRequestController = null;
    }
  }

  function createManualRequirement(category) {
    const existingIds = new Set(briefState.requirements.map((item) => item.id));
    let id;
    do {
      manualRequirementCounter += 1;
      try {
        id = globalThis.crypto?.randomUUID?.();
      } catch {}
      if (!id) id = `manual-${Date.now()}-${manualRequirementCounter}-${Math.random().toString(36).slice(2, 8)}`;
    } while (existingIds.has(id));
    return {
      id,
      requirement: "",
      category,
      source: "manual",
      original_requirement_id: null,
      evidence: null,
      reason: null,
    };
  }

  function resetBriefState() {
    briefRequestToken += 1;
    briefRequestController?.abort();
    briefRequestController = null;
    briefState = null;
    originalBriefState = null;
    savedBriefState = null;
    originalAnalysisState = null;
    briefValidated = false;
    resetClarificationQuestions();
    if (briefSection) briefSection.hidden = true;
    if (briefTitleInput) briefTitleInput.value = "";
    if (briefOriginalAnalysis) briefOriginalAnalysis.textContent = "";
    if (briefError) { briefError.textContent = ""; briefError.hidden = true; }
    if (briefLoading) { briefLoading.textContent = ""; briefLoading.hidden = true; }
    for (const category of ["confirmed", "unclear", "missing"]) {
      const list = get(`#brief-${category}-list`);
      if (list) list.replaceChildren();
    }
    if (briefStatus) {
      briefStatus.textContent = "Unsaved";
      briefStatus.dataset.edited = "false";
    }
    updateBriefBusy(false);
  }

  function setLoading(text, progress = null) {
    loading.textContent = text;
    loadingProgress.hidden = progress === null;
    if (progress !== null) loadingProgress.value = Math.max(0, Math.min(100, progress));
  }

  function withTimeout(promise, milliseconds, messageText, onTimeout) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = timers.setTimeout(() => {
        reject(new TimeoutError(messageText));
        try { Promise.resolve(onTimeout?.()).catch(() => {}); } catch {}
      }, milliseconds);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => timers.clearTimeout(timer));
  }

  async function fetchJson(url, options, task, timeoutMs, timeoutMessage) {
    const controller = new AbortController();
    let timedOut = false;
    const abortForTask = () => controller.abort();
    task.controller.signal.addEventListener("abort", abortForTask, { once: true });
    const timer = timers.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetchImpl(url, { ...options, signal: controller.signal });
      let data;
      try {
        data = await response.json();
      } catch {
        throw new ApiError(response.status, "The server returned an invalid response.");
      }
      if (!response.ok) {
        if (response.status === 401 || ["UNAUTHORIZED", "TOKEN_EXPIRED", "AUTH_UNAVAILABLE"].includes(data?.code)) {
          throw new AuthError(response.status, data?.code, data?.error);
        }
        throw new ApiError(response.status, data?.error || `Request failed (${response.status}).`);
      }
      return data;
    } catch (failure) {
      if (task.controller.signal.aborted && !timedOut) throw failure;
      if (timedOut) throw new TimeoutError(timeoutMessage);
      throw failure;
    } finally {
      timers.clearTimeout(timer);
      task.controller.signal.removeEventListener("abort", abortForTask);
    }
  }

  async function getAnalysisConfig(task) {
    if (!configPromise) {
      const pending = fetchJson(
        "/api/analysis-config",
        { method: "GET" },
        task,
        timeout.config,
        "Loading the analysis configuration timed out.",
      );
      const wrapped = pending.catch((failure) => {
        if (configPromise === wrapped) configPromise = null;
        throw failure;
      });
      configPromise = wrapped;
    }
    return configPromise;
  }

  async function safelyInterrupt(targetEngine = engine) {
    if (typeof targetEngine?.interruptGenerate !== "function") return;
    let interruptWork;
    try { interruptWork = Promise.resolve(targetEngine.interruptGenerate()); } catch { return; }
    try {
      await withTimeout(interruptWork, timeout.cleanup, "Engine interruption timed out.");
    } catch {}
  }

  async function safelyUnload(targetEngine) {
    if (typeof targetEngine?.unload !== "function") return;
    let unloadWork;
    try { unloadWork = Promise.resolve(targetEngine.unload()); } catch { return; }
    try {
      await withTimeout(unloadWork, timeout.cleanup, "Engine unload timed out.");
    } catch {}
  }

  async function getEngine(modelId, task) {
    const taskIsCurrent = typeof task.isCurrent === "function" ? task.isCurrent : () => isCurrent(task);
    if (engine) return engine;
    while (engineInitialization) {
      const previous = engineInitialization;
      const outcome = await Promise.race([
        previous.done.then(() => "finished"),
        previous.timedOut,
      ]);
      if (!taskIsCurrent()) return null;
      if (outcome === "timed-out") {
        markEngineUnresponsive();
        throw new TimeoutError("The earlier local AI model initialization timed out.");
      }
      if (engine) return engine;
    }

    let resolveDone;
    let resolveTimedOut;
    const record = {
      owner: task,
      cancelled: false,
      done: new Promise((resolve) => { resolveDone = resolve; }),
      timedOut: new Promise((resolve) => { resolveTimedOut = () => resolve("timed-out"); }),
      signalTimeout: () => resolveTimedOut(),
    };
    engineInitialization = record;
    const initialization = Promise.resolve().then(async () => {
      const adapter = await getGpu()?.requestAdapter();
      if (record.cancelled) throw new Error("Model initialization was cancelled.");
      if (!adapter) throw new Error("WebGPU is unavailable in this browser or device.");
      const webllm = await loadWebLLM();
      if (record.cancelled) throw new Error("Model initialization was cancelled.");
      return webllm.CreateMLCEngine(modelId, {
        initProgressCallback: (progressInfo) => {
          if (engineInitialization !== record || record.cancelled || !taskIsCurrent()) return;
          const progress = Number.isFinite(progressInfo?.progress) ? progressInfo.progress * 100 : null;
          setLoading(progressInfo?.text || "Downloading and loading the local AI model...", progress);
        },
      });
    });
    record.promise = initialization.then(async (initializedEngine) => {
      if (engineInitialization !== record || record.cancelled) {
        await safelyUnload(initializedEngine);
        throw new Error("Model initialization was cancelled.");
      }
      engine = initializedEngine;
      return initializedEngine;
    }).finally(() => {
      if (engineInitialization === record) engineInitialization = null;
      resolveDone();
    });

    try {
      return await withTimeout(
        record.promise,
        timeout.model,
        "Loading the local AI model timed out.",
        () => { record.cancelled = true; record.signalTimeout(); },
      );
    } catch (failure) {
      record.cancelled = true;
      if (failure instanceof TimeoutError) markEngineUnresponsive();
      throw failure;
    }
  }

  function appendText(parent, tagName, className, text) {
    const element = documentRef.createElement(tagName);
    if (className) element.className = className;
    element.textContent = text ?? "";
    parent.append(element);
    return element;
  }

  function renderRequirements(kind, requirements) {
    const entries = Array.isArray(requirements) ? requirements : [];
    const list = get(`#${kind}-list`);
    const empty = get(`[data-empty="${kind}"]`);
    get(`#${kind}-count`).textContent = String(entries.length);
    get(`#${kind}-label`).textContent = entries.length === 1 ? "item" : "items";
    list.replaceChildren();
    empty.hidden = entries.length > 0;

    for (const item of entries) {
      const row = documentRef.createElement("li");
      row.className = "requirement-item";
      appendText(row, "p", "requirement-name", item?.requirement);
      if (item?.evidence) appendText(row, "p", "requirement-evidence", item.evidence);
      if (item?.reason) appendText(row, "p", "requirement-detail", item.reason);
      list.append(row);
    }
  }

  function renderAnalysis(data, note = "", createEditableBrief = true) {
    original.textContent = data?.original_text ?? "";
    const isFallback = data?.analysis_mode === "fallback";
    analysis.dataset.mode = isFallback ? "fallback" : "ai";
    get("#analysis-mode").textContent = isFallback ? "Rule-based fallback analysis" : "AI analysis";
    get("#project-type").textContent = data?.project_type ?? "Not specified";
    renderRequirements("confirmed", data?.confirmed);
    renderRequirements("unclear", data?.unclear);
    renderRequirements("missing", data?.missing);
    const noteElement = get("#analysis-note");
    if (noteElement) {
      noteElement.textContent = note;
      noteElement.hidden = !note;
    }
    analysis.hidden = false;
    if (createEditableBrief) void populateBrief(data);
  }

  function getProjectState() {
    return {
      request_text: message.value,
      analysis: copyBriefState(originalAnalysisState),
      brief: copyBriefState(briefState),
      original_brief: copyBriefState(originalBriefState),
      saved_brief: copyBriefState(savedBriefState),
      brief_validated: briefValidated,
      clarification_questions: copyBriefState(clarificationQuestions),
      clarification_generated: clarificationGenerated,
      clarification_no_candidates: clarificationNoCandidates,
      clarification_snapshot: clarificationSnapshot,
      clarification_outdated: clarificationAreOutdated,
      clarification_question_counter: clarificationQuestionCounter,
      manual_requirement_counter: manualRequirementCounter,
    };
  }

  function restoreProjectState(savedState) {
    if (!savedState || typeof savedState !== "object") return false;
    clear();
    message.value = typeof savedState.request_text === "string" ? savedState.request_text : "";
    updateCount();
    originalAnalysisState = copyBriefState(savedState.analysis);
    if (originalAnalysisState) renderAnalysis(originalAnalysisState, "", false);
    briefState = copyBriefState(savedState.brief);
    originalBriefState = copyBriefState(savedState.original_brief);
    savedBriefState = copyBriefState(savedState.saved_brief);
    briefValidated = Boolean(savedState.brief_validated && savedBriefState);
    if (briefState) {
      if (!savedBriefState) savedBriefState = copyBriefState(briefState);
      if (briefSection) briefSection.hidden = false;
      renderBrief();
    } else if (briefSection) {
      briefSection.hidden = true;
    }
    clarificationQuestions = Array.isArray(savedState.clarification_questions)
      ? copyBriefState(savedState.clarification_questions)
      : [];
    clarificationGenerated = Boolean(savedState.clarification_generated);
    clarificationNoCandidates = Boolean(savedState.clarification_no_candidates);
    clarificationSnapshot = savedState.clarification_snapshot ?? (clarificationGenerated ? briefFingerprint(briefState) : null);
    clarificationAreOutdated = Boolean(savedState.clarification_outdated ||
      (clarificationSnapshot && clarificationSnapshot !== briefFingerprint(briefState)));
    clarificationQuestionCounter = Number.isInteger(savedState.clarification_question_counter) ? savedState.clarification_question_counter : 0;
    manualRequirementCounter = Number.isInteger(savedState.manual_requirement_counter) ? savedState.manual_requirement_counter : 0;
    clarificationGenerating = false;
    clarificationPendingFingerprint = null;
    clarificationController = null;
    renderClarificationQuestions();
    return true;
  }

  function isCurrent(task) {
    return activeTask === task && task.id === requestToken;
  }

  function validateSchemaValue(value, schema, path = "analysis") {
    if (!schema || typeof schema !== "object") return;
    if (schema.type === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
        throw new MalformedOutputError(`${path} must be a plain object.`);
      }
      for (const key of schema.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) throw new MalformedOutputError(`${path}.${key} is required.`);
      }
      for (const [key, fieldValue] of Object.entries(value)) {
        const fieldSchema = schema.properties?.[key];
        if (!fieldSchema && schema.additionalProperties === false) {
          throw new MalformedOutputError(`${path}.${key} is not allowed.`);
        }
        if (fieldSchema) validateSchemaValue(fieldValue, fieldSchema, `${path}.${key}`);
      }
    } else if (schema.type === "array") {
      if (!Array.isArray(value)) throw new MalformedOutputError(`${path} must be an array.`);
      if (schema.items) value.forEach((item, index) => validateSchemaValue(item, schema.items, `${path}[${index}]`));
    } else if (schema.type === "string") {
      if (typeof value !== "string") throw new MalformedOutputError(`${path} must be a string.`);
      if (schema.minLength && value.length < schema.minLength) {
        throw new MalformedOutputError(`${path} must contain at least ${schema.minLength} character(s).`);
      }
    } else if (schema.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new MalformedOutputError(`${path} must be a finite number.`);
    } else if (schema.type === "integer" && !Number.isInteger(value)) {
      throw new MalformedOutputError(`${path} must be an integer.`);
    } else if (schema.type === "boolean" && typeof value !== "boolean") {
      throw new MalformedOutputError(`${path} must be a boolean.`);
    }
  }

  function validateRawAnalysis(rawText, jsonSchema) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (failure) {
      throw new MalformedOutputError(`Invalid JSON: ${failure.message}`);
    }
    if (!isPlainAnalysisObject(parsed)) {
      throw new MalformedOutputError("Expected a plain object with exactly project_type, confirmed, unclear, and missing; project_type must be non-empty and the other values must be arrays.");
    }
    validateSchemaValue(parsed, jsonSchema);
    return parsed;
  }

  async function validateGeneratedAnalysis(requestText, rawText, jsonSchema, task) {
    const parsed = validateRawAnalysis(rawText, jsonSchema);
    const foldAsciiCase = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());
    const foldedRequest = foldAsciiCase(requestText);
    for (const entry of [...parsed.confirmed, ...parsed.unclear]) {
      const { evidence } = entry;
      if (typeof evidence !== "string" || requestText.includes(evidence)) continue;
      // Recover a literal quote when the model added brackets or changed
      // only ASCII letter case. Leave other rewrites for strict validation.
      const quote = evidence.startsWith("[") && evidence.endsWith("]") ? evidence.slice(1, -1) : evidence;
      if (!quote.trim()) continue;
      if (requestText.includes(quote)) {
        entry.evidence = quote;
        continue;
      }
      const foldedQuote = foldAsciiCase(quote);
      const index = foldedRequest.indexOf(foldedQuote);
      if (index !== -1 && foldedRequest.indexOf(foldedQuote, index + 1) === -1) {
        entry.evidence = requestText.slice(index, index + quote.length);
      }
    }
    const exclusion = /^\s*(?:please\s+)?(?:(?:do not|don['’]t|never)\s+(?:add|include|use|enable|require|support)|exclude|omit|skip)\b/i;
    if (parsed.confirmed.some(({ requirement, evidence }) => exclusion.test(requirement) !== exclusion.test(evidence))) {
      throw new ValidationRejectionError("A confirmed item and its quoted evidence disagree about an explicit exclusion.");
    }
    const phrase = text => foldAsciiCase(text.trim().replace(/[.!?]+$/, ""));
    const copiedRequirementHasDifferentEvidence = ({ requirement, evidence }) => {
      if (typeof requirement !== "string" || typeof evidence !== "string" || !requestText.includes(evidence)) return false;
      const feature = phrase(requirement);
      const quote = phrase(evidence);
      if (feature.length < 8 || !feature.includes(" ") || !quote || feature.includes(quote) || quote.includes(feature)) return false;
      const offset = foldedRequest.indexOf(feature);
      return offset !== -1 && !/[a-z0-9_]/i.test(foldedRequest[offset - 1] ?? "")
        && !/[a-z0-9_]/i.test(foldedRequest[offset + feature.length] ?? "");
    };
    if (parsed.confirmed.some(copiedRequirementHasDifferentEvidence)) {
      throw new ValidationRejectionError("A confirmed phrase from the client request is paired with a different passage. Quote the same feature in both fields.");
    }
    if (parsed.missing.some(({ requirement }) => exclusion.test(requirement))) {
      throw new ValidationRejectionError("An explicit exclusion is not a missing feature to suggest.");
    }
    try {
      return await fetchJson(
        "/api/validate-analysis",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ request_text: requestText, analysis: parsed }),
        },
        task,
        timeout.validation,
        "Analysis validation timed out.",
      );
    } catch (failure) {
      if (failure instanceof ApiError && [400, 422].includes(failure.status)) {
        throw new ValidationRejectionError(`Validation rejected the analysis: ${failure.message}`);
      }
      throw failure;
    }
  }

  async function getFallbackAnalysis(requestText, task, note) {
    setLoading(note || "Using rule-based fallback analysis...");
    return fetchJson(
      "/api/fallback-analysis",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request_text: requestText }),
      },
      task,
      timeout.fallback,
      "The fallback analysis request timed out.",
    );
  }

  function assertPromptBudget(messages) {
    const promptTokens = messages.reduce((total, entry) => total + estimateInputTokens(entry.content || ""), 0);
    const totalTokens = promptTokens + PROMPT_SAFETY_TOKENS + MAX_OUTPUT_TOKENS;
    if (totalTokens > safeInputTokens) {
      throw new OversizedPromptError(`The local AI prompt needs about ${totalTokens} tokens including its output reserve; the safe budget is ${safeInputTokens}.`);
    }
  }

  async function waitForEngineIdle(isCurrentRequest = () => true) {
    while (activeGenerationPromise) {
      const previous = activeGenerationPromise;
      const outcome = await Promise.race([
        previous.done.then(() => "finished"),
        previous.timedOut,
      ]);
      if (!isCurrentRequest()) return false;
      if (outcome === "timed-out") {
        markEngineUnresponsive();
        throw new TimeoutError("The earlier local AI generation timed out.");
      }
    }
    return isCurrentRequest();
  }

  function startGeneration(model, messages, jsonSchema) {
    let resolveDone;
    let resolveTimedOut;
    const record = {
      done: new Promise((resolve) => { resolveDone = resolve; }),
      timedOut: new Promise((resolve) => { resolveTimedOut = () => resolve("timed-out"); }),
      signalTimeout: () => resolveTimedOut(),
    };
    const operation = Promise.resolve().then(() => model.chat.completions.create({
      messages,
      temperature: 0,
      max_tokens: MAX_OUTPUT_TOKENS,
      response_format: { type: "json_object", schema: JSON.stringify(jsonSchema) },
    }));
    record.operation = operation;
    activeGenerationPromise = record;
    const finish = () => {
      if (activeGenerationPromise === record) activeGenerationPromise = null;
      resolveDone();
    };
    operation.then(finish, finish);
    return { operation, record };
  }

  async function runSharedGeneration(model, messages, jsonSchema, isCurrentRequest) {
    while (await waitForEngineIdle(isCurrentRequest)) {
      if (!isCurrentRequest()) return null;
      if (activeGenerationPromise) continue;
      const generation = startGeneration(model, messages, jsonSchema);
      return withTimeout(
        generation.operation,
        timeout.generation,
        "Local AI generation timed out.",
        () => {
          generation.record.signalTimeout();
          return safelyInterrupt(engine);
        },
      );
    }
    return null;
  }

  async function generateAndValidate(requestText, config, model, task) {
    const baseMessages = [
      { role: "system", content: config.system_prompt },
      { role: "user", content: requestText },
    ];
    let correction = null;
    let previousRaw = "";
    let retryFromSource = false;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!isCurrent(task)) return null;
      let messages = baseMessages;
      if (correction) {
        const instruction = `Correct the JSON response. ${correction} Return only a valid JSON object with exactly project_type, confirmed, unclear, and missing.`;
        messages = retryFromSource
          ? [
            baseMessages[0],
            { role: "user", content: `${instruction} Start again from the original client request below. Use short verbatim evidence phrases, and cover each explicit feature separately.\n\n${requestText}` },
          ]
          : [...baseMessages, { role: "assistant", content: previousRaw }, { role: "user", content: instruction }];
      }

      assertPromptBudget(messages);
      let completion;
      try {
        setLoading(attempt === 0 ? "Analysing the request with local AI..." : "Correcting the AI response...");
        completion = await runSharedGeneration(model, messages, config.json_schema, () => isCurrent(task));
      } catch (failure) {
        if (failure instanceof TimeoutError) markEngineUnresponsive();
        throw failure;
      }
      if (!isCurrent(task)) return null;

      try {
        const choice = completion?.choices?.[0];
        previousRaw = choice?.message?.content;
        if (choice?.finish_reason === "length") {
          throw new MalformedOutputError("The model output was truncated at the output token limit.");
        }
        if (typeof previousRaw !== "string") throw new MalformedOutputError("The model returned no JSON text.");
        return await validateGeneratedAnalysis(requestText, previousRaw, config.json_schema, task);
      } catch (failure) {
        if (failure instanceof MalformedOutputError || failure instanceof ValidationRejectionError) {
          if (attempt === 0) {
            correction = failure.message;
            retryFromSource = failure instanceof ValidationRejectionError;
            continue;
          }
        }
        throw failure;
      }
    }
    throw new Error("The AI response could not be validated.");
  }

  async function runAnalysis(requestText, task) {
    let fallbackNote = engineUnresponsive
      ? "The AI engine became unresponsive. Rule-based fallback results are being used."
      : "Local AI analysis was unavailable; showing rule-based fallback results.";
    try {
      if (engineUnresponsive) throw new Error(fallbackNote);
      setLoading("Preparing local AI analysis...");
      const config = await getAnalysisConfig(task);
      if (!isCurrent(task)) return;
      if (config.model_id !== MODEL_ID) throw new Error("The configured local model is unavailable.");

      const initialMessages = [
        { role: "system", content: config.system_prompt },
        { role: "user", content: requestText },
      ];
      try {
        assertPromptBudget(initialMessages);
      } catch (failure) {
        if (!(failure instanceof OversizedPromptError)) throw failure;
        fallbackNote = "This request is too large for the safe local AI input budget, so rule-based fallback was used.";
        throw failure;
      }

      setLoading("Checking WebGPU and preparing the local model...");
      let model;
      try {
        model = await getEngine(config.model_id, task);
      } catch (failure) {
        fallbackNote = failure.message || fallbackNote;
        throw failure;
      }
      if (!isCurrent(task)) return;

      const validated = await generateAndValidate(requestText, config, model, task);
      if (!isCurrent(task)) return;
      if (validated) await renderAnalysis(validated);
    } catch (failure) {
      if (!isCurrent(task)) return;
      if (failure instanceof AuthError || failure instanceof StaleAuthRequestError) {
        if (failure instanceof AuthError) error.textContent = failure.message;
        return;
      }
      if (engineUnresponsive) fallbackNote = "The AI engine became unresponsive. Rule-based fallback results are being used.";
      else if (failure instanceof TimeoutError) fallbackNote = failure.message;
      else if (failure instanceof ValidationRejectionError || failure instanceof MalformedOutputError) fallbackNote = failure.message;
      else if (failure instanceof OversizedPromptError) fallbackNote = `This request is too large for the safe local AI input budget. ${failure.message} Rule-based fallback was used.`;
      else if (failure?.message && fallbackNote === "Local AI analysis was unavailable; showing rule-based fallback results.") {
        fallbackNote = `${failure.message} Rule-based fallback was used.`;
      }
      try {
        const fallback = await getFallbackAnalysis(requestText, task, fallbackNote);
        if (isCurrent(task)) await renderAnalysis(fallback, fallbackNote);
      } catch (fallbackFailure) {
        if (!isCurrent(task)) return;
        error.textContent = `Analysis failed: ${fallbackFailure.message || "Please try again."}`;
      }
    }
  }

  function clear() {
    requestToken += 1;
    const staleTask = activeTask;
    activeTask = null;
    staleTask?.controller.abort();
    void safelyInterrupt(engine);
    if (engineInitialization) engineInitialization.cancelled = true;
    configPromise = null;
    try {
      sessionStorageRef?.removeItem(pendingRequestKey);
    } catch {}
    message.value = "";
    updateCount();
    clearResponse();
    setLoading("");
    controls.disabled = false;
    clearButton.disabled = false;
    loadingProgress.hidden = true;
    message.focus();
  }

  async function submit(requestText = message.value) {
    if (activeTask) return;
    clearResponse();
    if (!requestText.trim()) {
      error.textContent = "Enter the client request before analysing it.";
      message.focus();
      return;
    }
    message.value = requestText;
    updateCount();
    const task = { id: ++requestToken, controller: new AbortController() };
    activeTask = task;
    controls.disabled = true;
    clearButton.disabled = false;
    setLoading("Preparing local AI analysis...");
    try {
      await runAnalysis(requestText, task);
    } finally {
      if (activeTask === task && isCurrent(task)) {
        activeTask = null;
        controls.disabled = false;
        setLoading("");
        if (documentRef.activeElement === documentRef.body) {
          (error.textContent ? message : form.querySelector('button[type="submit"]')).focus();
        }
      }
    }
  }

  message.addEventListener("input", updateCount);
  briefTitleInput?.addEventListener("input", () => {
    if (!briefState) return;
    briefState.project_title = briefTitleInput.value;
    updateBriefStatus();
  });
  for (const kind of ["confirmed", "unclear", "missing"]) {
    get(`#add-${kind}-item`)?.addEventListener("click", () => {
      if (!briefState) return;
      if (briefState.requirements.length >= 200) {
        if (briefError) {
          briefError.textContent = "A brief can contain at most 200 requirements.";
          briefError.hidden = false;
        }
        return;
      }
      briefState.requirements.push(createManualRequirement(kind));
      renderAllBriefItems();
      updateBriefStatus();
      const list = get(`#brief-${kind}-list`);
      const lastRow = list?.children?.[list.children.length - 1];
      lastRow?.querySelector("input")?.focus();
    });
  }
  briefSaveButton?.addEventListener("click", () => { void saveBrief(); });
  questionsGenerateButton?.addEventListener("click", () => { void generateClarificationQuestions(); });
  questionsAddButton?.addEventListener("click", addManualQuestion);
  briefResetButton?.addEventListener("click", () => {
    if (!originalBriefState) return;
    briefState = copyBriefState(originalBriefState);
    if (briefError) { briefError.textContent = ""; briefError.hidden = true; }
    renderBrief();
  });
  form.addEventListener("reset", (event) => {
    event.preventDefault();
    clear();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });
  updateClarificationState();
  updateCount();

  return {
    clear,
    submit,
    renderAnalysis,
    getProjectState,
    renameProject(title) {
      if (!briefState) return;
      briefState.project_title = title;
      if (savedBriefState) savedBriefState.project_title = title;
      if (briefTitleInput) briefTitleInput.value = title;
      if (clarificationSnapshot && !clarificationAreOutdated) clarificationSnapshot = briefFingerprint(savedBriefState);
      updateBriefStatus();
    },
    restoreProjectState,
    restoreRestartDraft,
    discardRestartDraftUnlessUid,
    getBriefState: () => copyBriefState(briefState),
    getClarificationQuestions: () => copyBriefState(clarificationQuestions),
    getEngineState: () => ({ engine, engineInitialization, activeGenerationPromise }),
  };
}

if (typeof document !== "undefined") {
  void (async () => {
    let authAdapter;
    try {
      authAdapter = globalThis.briefReadyAuthAdapter ?? await createLiveFirebaseAuthAdapter();
    } catch (failure) {
      authAdapter = createUnconfiguredAuthAdapter(failure?.message || "Firebase Auth could not load. Check the network and try again.");
    }
    bootstrapApplication({ documentRef: document, fetchImpl: (...args) => fetch(...args), authAdapter });
  })();
}
