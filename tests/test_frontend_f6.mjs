import test from "node:test";
import assert from "node:assert/strict";
import { bootstrapApplication, createInMemoryProjectsRepository } from "../frontend/app.js";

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
  dispatch(type) { this.listeners.get(type)?.({ preventDefault() {}, target: this }); }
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
  confirmed: [{ requirement: "Show product menu", evidence: "bakery site", reason: null }],
  unclear: [{ requirement: "Delivery area", evidence: "online ordering", reason: "The service area is not specified." }],
  missing: [{ requirement: "Launch date", evidence: null, reason: "No target date was stated." }],
};

function fullProjectState(requestText = analysis.original_text) {
  const originalBrief = {
    project_title: "Bakery site",
    original_analysis: analysis,
    requirements: [
      { id: "r-confirmed", requirement: "Show product menu", category: "confirmed", source: "fallback", original_requirement_id: "r-confirmed", evidence: "bakery site", reason: null },
      { id: "r-unclear", requirement: "Delivery area", category: "unclear", source: "fallback", original_requirement_id: "r-unclear", evidence: "online ordering", reason: "The service area is not specified." },
      { id: "r-missing", requirement: "Launch date", category: "missing", source: "fallback", original_requirement_id: "r-missing", evidence: null, reason: "No target date was stated." },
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
      requirement_ids: ["r-unclear"],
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

  runtime.analysisController.restoreProjectState(fullProjectState("Updated request text."));
  runtime.analysisController.restoreProjectState({ ...fullProjectState("Updated request text."), brief: { ...fullProjectState().brief, project_title: "Updated bakery title" } });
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
