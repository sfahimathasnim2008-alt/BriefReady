import test from "node:test";
import assert from "node:assert/strict";
import { bootstrapApplication, createApiProjectsRepository, createInMemoryProjectsRepository } from "../frontend/app.js";

class Element {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.value = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.children = [];
  }
  addEventListener(type, callback) { this.listeners.set(type, callback); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  dispatch(type) {
    const event = { preventDefault() { this.defaultPrevented = true; }, target: this };
    this.listeners.get(type)?.(event);
    return event;
  }
  focus() { this.ownerDocument.activeElement = this; }
  querySelector(selector) {
    return this.children.find((child) => selector === "textarea" ? child.tagName === "TEXTAREA"
      : selector === "input" ? child.tagName === "INPUT"
        : selector === "select" ? child.tagName === "SELECT"
          : selector === 'button[type="submit"]' ? child.tagName === "BUTTON" && child.type === "submit"
            : selector === "button" ? child.tagName === "BUTTON" : false) ?? null;
  }
}

const selectors = [
  "#auth-gate", "#workspace", "#login-form", "#register-form", "#auth-banner", "#auth-heading", "#auth-retry-button", "#workspace-auth-notice", "#auth-user-email", "#logout-button", "#theme-toggle", "#login-email", "#login-password", "#register-email", "#register-password", "#register-confirm-password", "#login-error", "#register-error", "#login-submit", "#register-submit", "#show-login", "#show-register",
  "#saved-projects", "#saved-project-list", "#saved-projects-status", "#saved-projects-empty", "#saved-projects-loading", "#save-project-button", "#new-project-button", "#project-dialog", "#project-dialog-heading", "#project-dialog-message", "#project-dialog-title", "#project-dialog-title-label", "#project-dialog-error", "#project-dialog-confirm", "#project-dialog-cancel",
  "#request-form", "#controls", "#message", "#count", "#original", "#error", "#loading", "#loading-progress", "#analysis", "#clear-button", "#analysis-note", "#analysis-mode", "#unresponsive-notice", "#restart-ai-button", "#project-type",
  "#confirmed-list", '[data-empty="confirmed"]', "#confirmed-count", "#confirmed-label", "#unclear-list", '[data-empty="unclear"]', "#unclear-count", "#unclear-label", "#missing-list", '[data-empty="missing"]', "#missing-count", "#missing-label",
  "#editable-brief", "#brief-status", "#brief-title", "#brief-loading", "#brief-error", "#brief-original-analysis", "#brief-confirmed-list", "#brief-unclear-list", "#brief-missing-list", "#add-confirmed-item", "#add-unclear-item", "#add-missing-item", "#save-brief-button", "#reset-brief-button",
  "#questions-total-count", "#questions-selected-count", "#questions-hint", "#questions-loading", "#questions-error", "#questions-empty", "#questions-outdated", "#questions-list", "#generate-questions-button", "#add-question-button",
];

function createDocument() {
  const elements = new Map([...new Set(selectors)].map((selector) => [selector, new Element()]));
  const passwordToggles = ["login-password", "register-password", "register-confirm-password"].map((id) => {
    const button = new Element("button");
    button.dataset.passwordToggle = id;
    return button;
  });
  const documentRef = {
    body: new Element("body"),
    activeElement: null,
    documentElement: { dataset: {} },
    querySelector: (selector) => elements.get(selector) ?? null,
    querySelectorAll: () => passwordToggles,
    createElement: (tagName) => { const node = new Element(tagName); node.ownerDocument = documentRef; return node; },
  };
  documentRef.activeElement = documentRef.body;
  for (const element of elements.values()) element.ownerDocument = documentRef;
  elements.get("#request-form").querySelector = () => { const button = new Element("button"); button.type = "submit"; button.ownerDocument = documentRef; return button; };
  return { documentRef, elements };
}

function createAuthSession(uid = "user-a") {
  let currentUser = { uid, email: `${uid}@example.com` };
  let observer = null;
  const authAdapter = {
    register: async () => ({ user: currentUser }),
    login: async () => ({ user: currentUser }),
    logout: async (ownerUser) => {
      if (ownerUser !== currentUser) return;
      currentUser = null;
      observer?.(null);
    },
    waitForInitialAuthState: async () => currentUser,
    getCurrentUser: () => currentUser,
    onAuthStateChanged: (callback) => { observer = callback; return () => {}; },
    getIdToken: async (_forceRefresh, ownerUser) => `${ownerUser.uid}-token`,
  };
  return {
    authAdapter,
    getCurrentUser: () => currentUser,
    switchTo(nextUid) {
      currentUser = nextUid ? { uid: nextUid, email: `${nextUid}@example.com` } : null;
      observer?.(currentUser);
      return currentUser;
    },
    switchToDelayed(nextUid) {
      currentUser = nextUid ? { uid: nextUid, email: `${nextUid}@example.com` } : null;
      return currentUser;
    },
    deliverCurrentUser() { observer?.(currentUser); },
  };
}

function createRuntime({ repository = createInMemoryProjectsRepository(), session = createAuthSession(), fetchImpl = null } = {}) {
  const { documentRef, elements } = createDocument();
  const previousRepository = globalThis.briefReadyProjectsRepository;
  globalThis.briefReadyProjectsRepository = repository;
  const runtime = bootstrapApplication({
    documentRef,
    authAdapter: session.authAdapter,
    fetchImpl: fetchImpl ?? (async (url, options) => {
      if (url === "/api/auth/me") {
        const uid = options.headers.get("Authorization")?.replace("Bearer ", "").replace(/-token$/, "");
        return response(200, { uid, email: `${uid}@example.com` });
      }
      return response(200, {});
    }),
  });
  if (previousRepository === undefined) delete globalThis.briefReadyProjectsRepository;
  else globalThis.briefReadyProjectsRepository = previousRepository;
  return { ...runtime, elements, documentRef, session, repository };
}

function response(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

async function waitFor(predicate, message) {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail(message);
}

const analysis = {
  original_text: "Create a bakery site with online ordering.",
  analysis_mode: "fallback",
  project_type: "Bakery site",
  confirmed: [{ requirement: "Show product menu", evidence: "bakery site" }],
  unclear: [{ requirement: "Delivery area", evidence: "online ordering", reason: "The service area is not specified." }],
  missing: [{ requirement: "Launch date", reason: "No target date was stated." }],
};

function fullProjectState(requestText = analysis.original_text) {
  const originalBrief = {
    project_title: "Bakery site",
    original_analysis: analysis,
    requirements: [
      { id: "req-1", requirement: "Show product menu", category: "confirmed", source: "fallback", original_requirement_id: "req-1", evidence: "bakery site", reason: null },
      { id: "req-2", requirement: "Delivery area", category: "unclear", source: "fallback", original_requirement_id: "req-2", evidence: "online ordering", reason: "The service area is not specified." },
      { id: "req-3", requirement: "Launch date", category: "missing", source: "fallback", original_requirement_id: "req-3", evidence: null, reason: "No target date was stated." },
    ],
  };
  const editedBrief = structuredClone(originalBrief);
  editedBrief.project_title = "Northside Bakery Online";
  editedBrief.requirements[1].requirement = "Delivery area and fees";
  editedBrief.requirements[1].source = "manual";
  editedBrief.requirements[1].evidence = null;
  editedBrief.requirements[1].reason = "Confirm delivery neighborhoods and pricing.";
  return {
    request_text: requestText,
    analysis,
    brief: editedBrief,
    original_brief: originalBrief,
    saved_brief: editedBrief,
    brief_validated: true,
    clarification_questions: [{
      id: "manual-question-1",
      requirement_ids: ["req-2"],
      requirement_labels: ["Delivery area and fees"],
      question: "Which neighborhoods should delivery cover?",
      original_question: "Which neighborhoods should delivery cover?",
      original_source: "manual",
      source: "manual",
      selected: false,
      edited: false,
      manual: true,
    }],
    clarification_generated: true,
    clarification_no_candidates: false,
    clarification_snapshot: null,
    clarification_outdated: false,
    clarification_question_counter: 1,
    manual_requirement_counter: 0,
  };
}

function firstAction(runtime, action) {
  const project = runtime.elements.get("#saved-project-list").children[0];
  const buttons = project.children[1].children;
  return buttons.find((button) => button.dataset.projectAction === action);
}

test("Saved Projects shows loading, empty, populated, and repository error states", async () => {
  let finishList;
  const repository = createInMemoryProjectsRepository();
  const baseList = repository.list.bind(repository);
  let deferFirstList = true;
  repository.list = (snapshot) => {
    if (deferFirstList) {
      deferFirstList = false;
      return new Promise((resolve) => { finishList = () => resolve([]); });
    }
    return baseList(snapshot);
  };
  const runtime = createRuntime({ repository });
  await waitFor(() => typeof finishList === "function", "project loading should start");
  assert.equal(runtime.elements.get("#saved-projects-loading").hidden, false);
  finishList();
  await runtime.authController.ready;
  assert.equal(runtime.elements.get("#saved-projects-empty").hidden, false);
  assert.match(runtime.elements.get("#saved-projects-status").textContent, /No saved projects/);

  runtime.analysisController.restoreProjectState(fullProjectState());
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => runtime.elements.get("#saved-project-list").children.length === 1, "saved project should render");
  assert.equal(runtime.elements.get("#saved-projects-empty").hidden, true);
  assert.match(runtime.elements.get("#saved-projects-status").textContent, /Saved/);

  const errorRepository = {
    activateSession() {},
    clearSession() {},
    list: async () => { throw new Error("mock repository offline"); },
    get: async () => null,
    save: async () => { throw new Error("mock repository offline"); },
    delete: async () => false,
  };
  const errorRuntime = createRuntime({
    repository: errorRepository,
    session: { ...createAuthSession("error-user"), getCurrentUser: () => currentUser },
    fetchImpl: async (url) => url === "/api/auth/me" ? response(200, { uid: "error-user", email: "error@example.com" }) : response(200, {}),
  });
  await errorRuntime.authController.ready;
  assert.equal(errorRuntime.elements.get("#saved-projects-status").dataset.state, "error");
  assert.match(errorRuntime.elements.get("#saved-projects-status").textContent, /mock repository offline/);
});

test("New Project clears the working draft while Save creates and updates a project", async () => {
  const runtime = createRuntime();
  await runtime.authController.ready;
  runtime.analysisController.restoreProjectState(fullProjectState());
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => runtime.elements.get("#saved-project-list").children.length === 1, "save should create project");
  const savedId = runtime.savedProjectsController.getActiveProject().id;
  const createdDate = runtime.elements.get("#saved-project-list").children[0].children[0].children[1].textContent;
  assert.match(createdDate, /Created .* · Updated /);

  const updated = fullProjectState("Updated request text.");
  updated.brief.project_title = "Updated bakery title";
  updated.saved_brief = structuredClone(updated.brief);
  runtime.analysisController.restoreProjectState(updated);
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => runtime.elements.get("#saved-projects-status").textContent.includes("Updated bakery title"), "save should update active project");
  assert.equal(runtime.savedProjectsController.getActiveProject().id, savedId);
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 1);
  assert.match(runtime.elements.get("#saved-project-list").children[0].children[0].children[1].textContent, /Updated /);

  runtime.elements.get("#new-project-button").dispatch("click");
  assert.equal(runtime.analysisController.getProjectState().request_text, "");
  assert.equal(runtime.analysisController.getProjectState().analysis, null);
  assert.equal(runtime.savedProjectsController.getActiveProject().id, null);
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 1);
});

for (const method of ["POST", "PUT"]) {
  test(`${method} never reaches the adapter with pending edits or outdated questions and preserves the draft`, async () => {
    const repository = createInMemoryProjectsRepository();
    const save = repository.save;
    const writes = [];
    const traffic = [];
    repository.save = (session, input) => {
      writes.push(input);
      return save(session, input);
    };
    const runtime = createRuntime({ repository, fetchImpl: async (url, options) => {
      if (url === "/api/auth/me") return response(200, { uid: "user-a", email: "user-a@example.com" });
      traffic.push(url);
      if (url === "/api/questions/config") return response(500, { error: "AI unavailable" });
      if (url === "/api/questions/fallback") return response(200, {
        generation_mode: "fallback",
        questions: [{ id: "fresh", requirement_ids: ["req-2", "req-3"], question: "When and where will delivery start?", source: "fallback" }],
      });
      return response(200, JSON.parse(options.body));
    }});
    await runtime.authController.ready;
    const el = selector => runtime.elements.get(selector);
    const controller = runtime.analysisController;
    const saveProject = () => el("#save-project-button").dispatch("click");
    const blocked = async message => {
      const draft = controller.getProjectState();
      const requests = [...traffic];
      saveProject();
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.match(el("#saved-projects-status").textContent, message);
      assert.deepEqual(controller.getProjectState(), draft);
      assert.deepEqual(writes, []);
      assert.deepEqual(traffic, requests);
    };
    controller.restoreProjectState(fullProjectState());
    if (method === "PUT") {
      saveProject();
      await waitFor(() => runtime.savedProjectsController.getActiveProject().id, "initial save");
      writes.length = 0;
    }
    const id = runtime.savedProjectsController.getActiveProject().id;
    el("#brief-title").value = "Updated title";
    el("#brief-title").dispatch("input");
    await blocked(/Save Changes.*validate/);
    el("#save-brief-button").dispatch("click");
    await waitFor(() => controller.getProjectState().saved_brief.project_title === "Updated title", "F3 validation");
    assert.deepEqual(traffic, ["/api/brief/validate"]);
    await blocked(/outdated.*Regenerate.*delete all/i);
    if (method === "POST") {
      el("#questions-list").children[0].children.at(-1).dispatch("click");
    } else {
      el("#generate-questions-button").dispatch("click");
      await waitFor(() => !controller.getProjectState().clarification_outdated, "regeneration refreshes questions");
    }
    assert.equal(controller.getProjectState().clarification_outdated, false);
    saveProject();
    await waitFor(() => el("#saved-projects-status").textContent.startsWith("Saved"), "resolved questions allow save");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].id, id);
    assert.deepEqual(writes[0].state.clarification_questions.map(q => q.id),
      method === "POST" ? [] : ["fresh", "manual-question-1"]);
  });
}

test("Open restores the saved analysis, edited brief, questions, and selection state", async () => {
  const runtime = createRuntime();
  await runtime.authController.ready;
  const expected = fullProjectState();
  runtime.analysisController.restoreProjectState(expected);
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => runtime.elements.get("#saved-project-list").children.length === 1, "project should save");

  runtime.elements.get("#new-project-button").dispatch("click");
  assert.equal(runtime.analysisController.getProjectState().request_text, "");
  firstAction(runtime, "open").dispatch("click");
  await waitFor(() => runtime.savedProjectsController.getActiveProject().id !== null, "project should open");

  const restored = runtime.analysisController.getProjectState();
  assert.equal(restored.request_text, expected.request_text);
  assert.deepEqual(restored.analysis, expected.analysis);
  assert.deepEqual(restored.brief, expected.brief);
  assert.deepEqual(restored.clarification_questions, expected.clarification_questions);
  assert.equal(runtime.elements.get("#original").textContent, expected.request_text);
  assert.equal(runtime.elements.get("#brief-title").value, "Northside Bakery Online");
  assert.equal(runtime.elements.get("#questions-list").children.length, 1);
  assert.equal(runtime.elements.get("#questions-list").children[0].children[0].children[0].children[0].checked, false);
});

test("Edit renames and updates a project; Delete requires confirmation and supports cancel", async () => {
  const runtime = createRuntime();
  await runtime.authController.ready;
  runtime.analysisController.restoreProjectState(fullProjectState());
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => runtime.elements.get("#saved-project-list").children.length === 1, "project should save");
  const projectId = runtime.savedProjectsController.getActiveProject().id;

  firstAction(runtime, "edit").dispatch("click");
  runtime.elements.get("#project-dialog-title").value = "Renamed bakery project";
  runtime.elements.get("#project-dialog-confirm").dispatch("click");
  await waitFor(() => runtime.elements.get("#saved-project-list").children[0].children[0].children[0].textContent === "Renamed bakery project", "rename should render");
  assert.equal(runtime.savedProjectsController.getActiveProject().id, projectId);
  assert.match(runtime.elements.get("#saved-project-list").children[0].children[0].children[1].textContent, /Created .* · Updated /);

  firstAction(runtime, "delete").dispatch("click");
  assert.equal(runtime.elements.get("#project-dialog").open, true);
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 1);
  runtime.elements.get("#project-dialog-cancel").dispatch("click");
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 1);

  firstAction(runtime, "delete").dispatch("click");
  runtime.elements.get("#project-dialog-confirm").dispatch("click");
  await waitFor(() => runtime.elements.get("#saved-project-list").children.length === 0, "confirmed delete should remove project");
  assert.equal(runtime.elements.get("#project-dialog").open, false);
});

test("pending DELETE blocks Cancel, Escape and backdrop, recovers from failure and reconciles success", async () => {
  const id = "d".repeat(32);
  let finish;
  let deletes = 0;
  const runtime = createRuntime({ repository: null, fetchImpl: async (url, options) => {
    if (url === "/api/auth/me") return response(200, { uid: "user-a", email: "user-a@example.com" });
    if (options.method === "POST") return response(201, { id, ...JSON.parse(options.body) });
    if (options.method === "GET") return response(200, { projects: [] });
    assert.equal(url, "/api/projects/" + id);
    assert.equal(options.method, "DELETE");
    deletes++;
    return new Promise(resolve => { finish = resolve; });
  }});
  await runtime.authController.ready;
  const el = selector => runtime.elements.get(selector);
  const dialog = el("#project-dialog");
  const cancel = el("#project-dialog-cancel");
  const confirm = el("#project-dialog-confirm");
  runtime.analysisController.restoreProjectState(fullProjectState());
  el("#save-project-button").dispatch("click");
  await waitFor(() => runtime.savedProjectsController.getActiveProject().id === id, "create");
  firstAction(runtime, "delete").dispatch("click");
  for (const attempt of [1, 2]) {
    confirm.dispatch("click");
    await waitFor(() => deletes === attempt, "DELETE pending");
    assert.equal(cancel.disabled, true);
    assert.equal(confirm.disabled, true);
    cancel.dispatch("click");
    assert.equal(dialog.dispatch("cancel").defaultPrevented, true);
    dialog.dispatch("click");
    confirm.dispatch("click");
    assert.equal(dialog.open, true);
    assert.equal(runtime.savedProjectsController.getActiveProject().id, id);
    assert.equal(el("#saved-project-list").children.length, 1);
    if (attempt === 1) {
      finish(Response.json({ error: "Project storage unavailable." }, { status: 503 }));
      await waitFor(() => !confirm.disabled, "retry available");
      assert.equal(cancel.disabled, false);
      assert.equal(dialog.open, true);
      assert.equal(el("#project-dialog-error").hidden, false);
      assert.match(el("#project-dialog-error").textContent, /delete project.*storage unavailable/i);
    } else {
      finish(Response.json({ message: "Project deleted successfully." }));
      await waitFor(() => !dialog.open, "successful deletion closes dialog");
    }
  }
  assert.equal(deletes, 2);
  assert.equal(runtime.savedProjectsController.getActiveProject().id, null);
  assert.equal(el("#saved-project-list").children.length, 0);
  assert.equal(el("#saved-projects-empty").hidden, false);
});

test("Account switching and logout clear saved projects, active project, and modal state", async () => {
  const runtime = createRuntime();
  await runtime.authController.ready;
  runtime.analysisController.restoreProjectState(fullProjectState());
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => runtime.elements.get("#saved-project-list").children.length === 1, "project should save");
  firstAction(runtime, "delete").dispatch("click");
  assert.equal(runtime.elements.get("#project-dialog").open, true);

  runtime.session.switchTo("user-b");
  await waitFor(() => runtime.authController.getUser()?.uid === "user-b", "second account should verify");
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 0);
  assert.equal(runtime.elements.get("#project-dialog").open, false);
  assert.equal(runtime.elements.get("#project-dialog-message").textContent, "");
  assert.equal(runtime.elements.get("#project-dialog-title").value, "");
  assert.equal(runtime.savedProjectsController.getActiveProject().id, null);

  runtime.analysisController.restoreProjectState(fullProjectState("B's private request"));
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => runtime.elements.get("#saved-project-list").children.length === 1, "B should save a separate project");
  runtime.session.switchTo(null);
  await waitFor(() => runtime.authController.getUser() === null && runtime.elements.get("#workspace").hidden, "logout should close workspace");
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 0);
  assert.equal(runtime.savedProjectsController.getActiveProject().id, null);
});

test("stale async project list and save responses are discarded after account switch", async () => {
  let finishAccountAList;
  const repository = createInMemoryProjectsRepository();
  const baseList = repository.list.bind(repository);
  repository.list = (snapshot) => snapshot.uid === "user-a"
    ? new Promise((resolve) => { finishAccountAList = () => resolve([{ id: "stale-a", title: "Account A project", created_at: "2026-01-01", updated_at: "2026-01-01", state: fullProjectState() }]); })
    : baseList(snapshot);
  let finishAccountASave;
  const baseSave = repository.save.bind(repository);
  repository.save = (snapshot, input) => snapshot.uid === "user-a"
    ? new Promise((resolve) => { finishAccountASave = () => resolve({ id: "late-a-save", title: input.title, created_at: "2026-01-01", updated_at: "2026-01-02", state: input.state }); })
    : baseSave(snapshot, input);
  const runtime = createRuntime({ repository });
  await waitFor(() => typeof finishAccountAList === "function", "A list request should be pending");
  runtime.session.switchToDelayed("user-b");
  finishAccountAList();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 0);
  runtime.session.deliverCurrentUser();
  await waitFor(() => runtime.authController.getUser()?.uid === "user-b", "B should verify while A list is pending");
  await runtime.authController.ready;
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 0);

  runtime.session.switchTo("user-a");
  await waitFor(() => runtime.authController.getUser()?.uid === "user-a", "A should verify again");
  runtime.analysisController.restoreProjectState(fullProjectState());
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => typeof finishAccountASave === "function", "A save should be pending");
  runtime.session.switchToDelayed("user-b");
  finishAccountASave();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 0);
  runtime.session.deliverCurrentUser();
  await waitFor(() => runtime.authController.getUser()?.uid === "user-b", "B should verify while A save is pending");
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 0);
  assert.equal(runtime.savedProjectsController.getActiveProject().id, null);
  assert.equal(runtime.elements.get("#saved-projects-status").textContent, "No saved projects yet.");
});

test("logout during an in-flight project save discards the result before rendering private data", async () => {
  let finishSave;
  const repository = createInMemoryProjectsRepository();
  const baseSave = repository.save.bind(repository);
  repository.save = (snapshot, input) => new Promise((resolve, reject) => {
    finishSave = () => baseSave(snapshot, input).then(resolve, reject);
  });
  const runtime = createRuntime({ repository });
  await runtime.authController.ready;
  runtime.analysisController.restoreProjectState(fullProjectState());
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => typeof finishSave === "function", "save should be pending");
  runtime.session.switchToDelayed(null);
  finishSave();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 0);
  assert.equal(runtime.savedProjectsController.getActiveProject().id, null);
  runtime.session.deliverCurrentUser();
  await waitFor(() => runtime.elements.get("#workspace").hidden, "logout should close the private workspace");
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 0);
});

test("production CRUD uses exact authenticated payloads and renames a summary without losing content", async () => {
  const calls = [];
  const id = "a".repeat(32);
  const path = "/api/projects/" + id;
  const created_at = "2026-01-01T00:00:00.000001Z";
  let stored;
  const runtime = createRuntime({ repository: null, fetchImpl: async (url, options) => {
    if (url === "/api/auth/me") return response(200, { uid: "user-a", email: "user-a@example.com" });
    const { method, headers, body } = options;
    calls.push([method, url]);
    assert.equal(headers.get("Authorization"), "Bearer user-a-token");
    assert.equal(headers.get("Content-Type"), "application/json");
    if (method === "POST" || method === "PUT") {
      stored = { id, created_at, updated_at: created_at, ...JSON.parse(body) };
      return Response.json(stored, { status: method === "POST" ? 201 : 200 });
    }
    assert.equal(body, undefined);
    if (url === "/api/projects") return Response.json({ projects: stored
      ? [{ id, created_at, updated_at: stored.updated_at, project_title: stored.brief.project_title }] : [] });
    if (method === "GET") return Response.json(stored);
    return Response.json({ message: "Project deleted successfully." });
  }});
  await runtime.authController.ready;
  const state = fullProjectState();
  const questions = [
    { id: "manual-question-1", requirement_ids: [], question: "Who approves?", source: "manual", selected: false },
    { id: "q-1", requirement_ids: ["req-2"], question: "Q".repeat(2032), source: "fallback", selected: true },
  ];
  state.clarification_questions = questions.map(q => ({ ...q, edited: false, requirement_labels: [] }));
  runtime.analysisController.restoreProjectState(state);
  const el = selector => runtime.elements.get(selector);
  const click = selector => el(selector).dispatch("click");
  click("#save-project-button");
  await waitFor(() => runtime.savedProjectsController.getActiveProject().id === id, "create failed");
  assert.deepEqual(stored, { id, created_at, updated_at: created_at, brief: state.brief, questions });
  click("#new-project-button");
  await runtime.savedProjectsController.reload();
  firstAction(runtime, "edit").dispatch("click");
  el("#project-dialog-title").value = "Renamed";
  click("#project-dialog-confirm");
  await waitFor(() => !el("#project-dialog").open, "rename failed");
  assert.deepEqual(stored.brief, { ...state.brief, project_title: "Renamed" });
  assert.deepEqual(stored.questions, questions);
  firstAction(runtime, "open").dispatch("click");
  await waitFor(() => runtime.savedProjectsController.getActiveProject().id === id, "open failed");
  const restored = runtime.analysisController.getProjectState();
  assert.deepEqual(restored.analysis, state.analysis);
  assert.deepEqual(restored.original_brief, state.original_brief);
  assert.deepEqual(restored.brief, stored.brief);
  assert.deepEqual(restored.clarification_questions.map(q => q.selected), [false, true]);
  click("#add-question-button");
  assert.equal(runtime.analysisController.getClarificationQuestions().at(-1).id, "manual-question-2");
  runtime.analysisController.restoreProjectState({ ...restored, clarification_questions: [] });
  click("#save-project-button");
  await waitFor(() => el("#saved-projects-status").textContent.startsWith("Saved"), "update failed");
  assert.deepEqual(stored.questions, []);
  firstAction(runtime, "delete").dispatch("click");
  assert.equal(el("#project-dialog-confirm").disabled, false);
  click("#project-dialog-cancel");
  firstAction(runtime, "delete").dispatch("click");
  click("#project-dialog-confirm");
  await waitFor(() => !el("#saved-project-list").children.length, "delete failed");
  assert.deepEqual(calls, [
    ["GET", "/api/projects"], ["POST", "/api/projects"], ["GET", "/api/projects"],
    ["GET", path], ["PUT", path], ["GET", path], ["PUT", path], ["DELETE", path],
  ]);
});

test("production adapter rejects a response whose JSON finishes after the Firebase user changes", async () => {
  let finishJson;
  const session = createAuthSession();
  let controller;
  const repository = createApiProjectsRepository({
    authenticatedFetch: async () => ({ ok: true, status: 200, json: () => new Promise((resolve) => { finishJson = () => resolve({ projects: [] }); }) }),
    authAdapter: session.authAdapter,
    getAuthController: () => controller,
  });
  const context = { user: session.getCurrentUser(), uid: "user-a", generation: 7, verified: true };
  controller = { getSessionContext: () => context };
  const snapshot = { user: context.user, uid: context.uid, sessionGeneration: context.generation };
  repository.activateSession(snapshot);
  const pending = repository.list(snapshot);
  await waitFor(() => typeof finishJson === "function", "response JSON should be pending");
  session.switchTo("user-b");
  finishJson();
  await assert.rejects(pending, /authentication session changed/i);
});

test("REST failures keep drafts visible and distinguish storage and authentication outages", async () => {
  let failure;
  const runtime = createRuntime({ repository: null, fetchImpl: async url => {
    if (url === "/api/auth/me") return Response.json({ uid: "user-a", email: "user-a@example.com" });
    if (!failure) return Response.json({ projects: [] });
    return Response.json(failure.body, { status: failure.status });
  }});
  await runtime.authController.ready;
  runtime.analysisController.restoreProjectState(fullProjectState());
  const draft = runtime.analysisController.getProjectState();
  for (const [status, body] of [
    [400, { error: "Invalid JSON request body." }],
    [404, { error: "Project not found." }],
    [413, { error: "Project is too large to store." }],
    [503, { error: "Project storage unavailable." }],
    [503, { error: "Authentication service unavailable.", code: "AUTH_UNAVAILABLE" }],
  ]) {
    failure = { status, body };
    const save = runtime.elements.get("#save-project-button");
    save.dispatch("click");
    await waitFor(() => !save.disabled, "save should unlock");
    assert.ok(runtime.elements.get("#saved-projects-status").textContent.includes(body.error));
    assert.deepEqual(runtime.analysisController.getProjectState(), draft);
    assert.equal(runtime.elements.get("#workspace").hidden, false);
  }
});

test("project requests refresh once for the initiating Firebase User and clear private data on final 401", async () => {
  const session = createAuthSession();
  const owner = session.getCurrentUser();
  const tokens = [];
  session.authAdapter.getIdToken = async (force, user) => {
    tokens.push({ force, user });
    return force ? "renewed" : "initial";
  };
  const headers = [];
  const runtime = createRuntime({ repository: null, session, fetchImpl: async (url, options) => {
    if (url === "/api/auth/me") return Response.json({ uid: owner.uid, email: owner.email });
    if (options.method === "GET") return Response.json({ projects: [] });
    headers.push(options.headers.get("Authorization"));
    return Response.json({ error: "Authentication required.", code: headers.length === 1 ? "TOKEN_EXPIRED" : "UNAUTHORIZED" }, { status: 401 });
  }});
  await runtime.authController.ready;
  runtime.analysisController.restoreProjectState(fullProjectState());
  runtime.elements.get("#save-project-button").dispatch("click");
  await waitFor(() => session.getCurrentUser() === null, "final 401 should end the session");
  assert.deepEqual(headers, ["Bearer initial", "Bearer renewed"]);
  assert.equal(tokens.filter(token => token.force).length, 1);
  assert.ok(tokens.every(token => token.user === owner));
  assert.equal(runtime.analysisController.getProjectState().brief, null);
  assert.equal(runtime.elements.get("#workspace").hidden, true);
});

test("project limits reject oversized UTF-8 bodies, titles, requirements and invalid IDs before dispatch", async () => {
  const user = { uid: "a" };
  const snapshot = { user, uid: user.uid, sessionGeneration: 1 };
  let requests = 0;
  const repository = createApiProjectsRepository({
    authenticatedFetch: async () => { requests++; throw new Error("Unexpected request"); },
    authAdapter: { getCurrentUser: () => user },
    getAuthController: () => ({ getSessionContext: () => ({ user, uid: user.uid, generation: 1, verified: true }) }),
  });
  repository.activateSession(snapshot);
  const state = fullProjectState();
  const save = (title = "Title") => repository.save(snapshot, { title, state });
  await assert.rejects(save("X".repeat(201)), /200/);
  await assert.rejects(repository.get(snapshot, "A".repeat(32)), /not found/);
  await assert.rejects(repository.delete(snapshot, "../projects"), /not found/);
  for (const size of [250000, 1048576]) {
    state.clarification_questions[0].question = "🍞".repeat(size);
    await assert.rejects(save(), /too large/);
  }
  state.brief.requirements = Array(201).fill(state.brief.requirements[0]);
  await assert.rejects(save(), /200 requirements/);
  assert.equal(requests, 0);
});

test("same-UID Firebase replacement during rename JSON prevents PUT and clears private fields", async () => {
  const id = "b".repeat(32);
  const calls = [];
  let finish;
  const runtime = createRuntime({ repository: null, fetchImpl: async (url, options) => {
    if (url === "/api/auth/me") return response(200, { uid: "user-a", email: "user-a@example.com" });
    calls.push(options.method);
    if (url === "/api/projects") return response(200, { projects: calls.length === 1 ? [{ id, project_title: "Private" }] : [] });
    return { status: 200, json: () => new Promise(resolve => {
      finish = () => resolve({ id, brief: fullProjectState().brief, questions: [] });
    }) };
  }});
  await runtime.authController.ready;
  runtime.analysisController.restoreProjectState(fullProjectState());
  firstAction(runtime, "edit").dispatch("click");
  runtime.elements.get("#project-dialog-confirm").dispatch("click");
  await waitFor(() => finish, "rename should fetch full content");
  runtime.session.switchToDelayed("user-a");
  finish();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["GET", "GET"]);
  runtime.session.deliverCurrentUser();
  await waitFor(() => calls.length === 3, "new user should reload projects");
  assert.equal(runtime.elements.get("#project-dialog-title").value, "");
  assert.equal(runtime.elements.get("#project-dialog").open, false);
  assert.equal(runtime.analysisController.getProjectState().brief, null);
  assert.equal(runtime.elements.get("#saved-project-list").children.length, 0);
});
