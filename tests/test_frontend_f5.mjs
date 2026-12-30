import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AuthError,
  createAuthController,
  createAuthenticatedFetch,
  createFirebaseAuthAdapter,
  initializeFirebaseAuthAdapter,
  StaleAuthRequestError,
} from "../frontend/auth.js";
import { bootstrapApplication, createAnalysisController, createApplicationAuthenticatedFetch, createInMemoryProjectsRepository } from "../frontend/app.js";

// F5 isolates authentication behavior from the project API. Production bootstrap
// now defaults to REST, so select the existing in-memory seam for this test file.
globalThis.briefReadyProjectsRepository = createInMemoryProjectsRepository();

class Element {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.value = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.type = "";
    this.checked = false;
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.children = [];
  }
  addEventListener(type, callback) { this.listeners.set(type, callback); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  dispatch(type) { this.listeners.get(type)?.({ preventDefault() {} }); }
  focus() { this.ownerDocument.activeElement = this; }
  querySelector(selector) { return this.children.find((child) => selector === "textarea" ? child.tagName === "TEXTAREA" : selector === "input" ? child.tagName === "INPUT" : selector === "select" ? child.tagName === "SELECT" : selector === "button" ? child.tagName === "BUTTON" : false) ?? null; }
}

const ids = [
  "#auth-gate", "#workspace", "#login-form", "#register-form", "#auth-banner", "#auth-heading",
  "#auth-retry-button", "#workspace-auth-notice", "#auth-user-email", "#logout-button", "#theme-toggle", "#login-email", "#login-password",
  "#register-email", "#register-password", "#register-confirm-password", "#login-error", "#register-error",
  "#login-submit", "#register-submit", "#show-login", "#show-register",
];

function createDom(savedTheme = null, prefersDark = false) {
  const elements = new Map(ids.map((id) => [id, new Element()]));
  for (const id of ["#login-password", "#register-password", "#register-confirm-password"]) elements.get(id).type = "password";
  const passwordToggles = ["login-password", "register-password", "register-confirm-password"].map((id) => {
    const button = new Element();
    button.dataset.passwordToggle = id;
    return button;
  });
  const storage = {
    value: savedTheme,
    getItem() { return this.value; },
    setItem(_key, value) { this.value = value; },
  };
  const documentRef = {
    documentElement: { dataset: {} },
    querySelector: (selector) => selector.startsWith("#") ? elements.get(selector) ?? null : null,
    querySelectorAll: () => passwordToggles,
  };
  const matchMedia = () => ({ matches: prefersDark });
  return { documentRef, elements, passwordToggles, storage, matchMedia };
}

function adapter(overrides = {}) {
  return {
    register: async (email) => ({ user: { uid: "u1", email } }),
    login: async (email) => ({ user: { uid: "u1", email } }),
    logout: async () => {},
    restoreSession: async () => null,
    getIdToken: async () => null,
    ...overrides,
  };
}

const appSelectors = [
  "#saved-projects", "#saved-project-list", "#saved-projects-status", "#saved-projects-empty", "#saved-projects-loading", "#save-project-button", "#new-project-button",
  "#project-dialog", "#project-dialog-heading", "#project-dialog-message", "#project-dialog-title", "#project-dialog-title-label", "#project-dialog-error", "#project-dialog-confirm", "#project-dialog-cancel",
  "#request-form", "#controls", "#message", "#count", "#original", "#error", "#loading", "#loading-progress", "#analysis", "#clear-button", "#analysis-note", "#analysis-mode", "#unresponsive-notice", "#restart-ai-button", "#project-type",
  "#confirmed-list", '[data-empty="confirmed"]', "#confirmed-count", "#confirmed-label", "#unclear-list", '[data-empty="unclear"]', "#unclear-count", "#unclear-label", "#missing-list", '[data-empty="missing"]', "#missing-count", "#missing-label",
  "#editable-brief", "#brief-status", "#brief-title", "#brief-loading", "#brief-error", "#brief-original-analysis", "#brief-confirmed-list", "#brief-unclear-list", "#brief-missing-list", "#add-confirmed-item", "#add-unclear-item", "#add-missing-item", "#save-brief-button", "#reset-brief-button",
  "#questions-total-count", "#questions-selected-count", "#questions-hint", "#questions-loading", "#questions-error", "#questions-empty", "#questions-outdated", "#questions-list", "#generate-questions-button", "#add-question-button",
];

const sampleAnalysis = {
  original_text: "Build the bakery site.", analysis_mode: "fallback", project_type: "Bakery site",
  confirmed: [{ requirement: "Show a menu", evidence: "Build the bakery site.", reason: null }],
  unclear: [{ requirement: "Budget", evidence: "Budget remains open.", reason: "Range not stated." }],
  missing: [{ requirement: "Launch date", evidence: null, reason: "Date not stated." }],
};

function createAnalysisHarness({ sessionStorageRef = null, getSessionContext = null, fetchImpl: providedFetchImpl = null } = {}) {
  const elements = new Map(appSelectors.map((selector) => [selector, new Element()]));
  const documentRef = {
    body: new Element("body"), activeElement: null,
    querySelector: (selector) => elements.get(selector) ?? null,
    createElement: (tagName) => { const node = new Element(tagName); node.ownerDocument = documentRef; return node; },
  };
  documentRef.activeElement = documentRef.body;
  for (const element of elements.values()) element.ownerDocument = documentRef;
  elements.get("#request-form").querySelector = () => { const button = new Element("button"); button.ownerDocument = documentRef; return button; };
  const createBrief = (data) => ({
    project_title: data.project_type,
    original_analysis: structuredClone(data),
    requirements: ["confirmed", "unclear", "missing"].flatMap((category) => data[category].map((item, index) => ({
      id: `${category}-${index}`, requirement: item.requirement, category, source: data.analysis_mode,
      original_requirement_id: `${category}-${index}`, evidence: item.evidence ?? null, reason: item.reason ?? null,
    }))),
  });
  const controller = createAnalysisController({
    documentRef,
    sessionStorageRef,
    getSessionContext: getSessionContext ?? undefined,
    fetchImpl: providedFetchImpl ?? (async (_url, options = {}) => {
      const body = JSON.parse(options.body ?? "{}");
      const brief = body.requirements ? body : createBrief(body);
      return { ok: true, status: 200, json: async () => brief };
    }),
  });
  return { controller, elements };
}

function createProductionDocument() {
  const elements = new Map([...new Set([...ids, ...appSelectors])].map((selector) => [selector, new Element()]));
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
  elements.get("#request-form").querySelector = () => { const button = new Element("button"); button.ownerDocument = documentRef; return button; };
  return { documentRef, elements };
}

test("registration validates fields and completes account creation", async () => {
  let registrations = 0;
  const dom = createDom();
  const auth = createAuthController({ documentRef: dom.documentRef, authAdapter: adapter({
    register: async (email, password) => {
      registrations += 1;
      assert.equal(email, "new@example.com");
      assert.equal(password, "strongpass");
      return { user: { uid: "new", email } };
    },
  }), storage: dom.storage, matchMedia: dom.matchMedia });
  await auth.ready;
  dom.elements.get("#show-register").dispatch("click");
  dom.elements.get("#register-form").dispatch("submit");
  assert.match(dom.elements.get("#register-error").textContent, /every field/);
  dom.elements.get("#register-email").value = "invalid";
  dom.elements.get("#register-password").value = "short";
  dom.elements.get("#register-confirm-password").value = "different";
  dom.elements.get("#register-form").dispatch("submit");
  assert.match(dom.elements.get("#register-error").textContent, /valid email/);
  dom.elements.get("#register-email").value = "new@example.com";
  dom.elements.get("#register-password").value = "strongpass";
  dom.elements.get("#register-confirm-password").value = "different";
  dom.elements.get("#register-form").dispatch("submit");
  assert.match(dom.elements.get("#register-error").textContent, /do not match/);
  dom.elements.get("#register-confirm-password").value = "strongpass";
  dom.elements.get("#register-form").dispatch("submit");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(registrations, 1);
  assert.equal(dom.elements.get("#workspace").hidden, false);
  assert.equal(dom.elements.get("#auth-user-email").textContent, "new@example.com");
});

test("login validation, invalid credentials, and accessible password visibility work", async () => {
  let logins = 0;
  const dom = createDom();
  const auth = createAuthController({ documentRef: dom.documentRef, authAdapter: adapter({
    login: async () => {
      logins += 1;
      if (logins === 1) throw new Error("Email or password is incorrect.");
      return { user: { uid: "u1", email: "person@example.com" } };
    },
  }), storage: dom.storage, matchMedia: dom.matchMedia });
  await auth.ready;
  dom.elements.get("#login-form").dispatch("submit");
  assert.match(dom.elements.get("#login-error").textContent, /every field/);
  dom.elements.get("#login-email").value = "person@example.com";
  dom.elements.get("#login-password").value = "password8";
  const toggle = dom.passwordToggles[0];
  toggle.dispatch("click");
  assert.equal(dom.elements.get("#login-password").type, "text");
  assert.equal(toggle.attributes["aria-pressed"], "true");
  toggle.dispatch("click");
  assert.equal(dom.elements.get("#login-password").type, "password");
  dom.elements.get("#login-form").dispatch("submit");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(dom.elements.get("#auth-banner").textContent, /incorrect/);
  dom.elements.get("#login-form").dispatch("submit");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(dom.elements.get("#workspace").hidden, false);
});

test("logout clears private state through the session-change hook and refresh restores session", async () => {
  let storedUser = null;
  let privateState = "brief and questions";
  const sharedAdapter = adapter({
    login: async (email) => { storedUser = { uid: "u2", email }; return { user: storedUser }; },
    restoreSession: async () => storedUser,
    logout: async () => { storedUser = null; },
  });
  const first = createDom();
  const auth1 = createAuthController({
    documentRef: first.documentRef,
    authAdapter: sharedAdapter,
    storage: first.storage,
    matchMedia: first.matchMedia,
    onSessionChange: () => { privateState = ""; },
  });
  await auth1.ready;
  first.elements.get("#login-email").value = "user@example.com";
  first.elements.get("#login-password").value = "password8";
  first.elements.get("#login-form").dispatch("submit");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(privateState, "");

  const second = createDom();
  const auth2 = createAuthController({ documentRef: second.documentRef, authAdapter: sharedAdapter, storage: second.storage, matchMedia: second.matchMedia });
  await auth2.ready;
  assert.equal(second.elements.get("#workspace").hidden, false);
  assert.equal(second.elements.get("#auth-user-email").textContent, "user@example.com");
  second.elements.get("#login-password").value = "secret-value";
  second.passwordToggles[0].dispatch("click");
  second.elements.get("#logout-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(second.elements.get("#workspace").hidden, true);
  assert.equal(second.elements.get("#auth-gate").hidden, false);
  assert.equal(second.elements.get("#login-password").value, "");
  assert.equal(second.elements.get("#login-password").type, "password");
  assert.equal(second.passwordToggles[0].attributes["aria-pressed"], "false");
});

test("authenticated fetch adds bearer tokens and expires sessions on unauthorized responses", async () => {
  let expired = 0;
  let captured;
  const authFetch = createAuthenticatedFetch(async (_url, options) => {
    captured = options;
    return { status: 401 };
  }, adapter({ getIdToken: async () => "test-id-token" }), async () => { expired += 1; });
  await assert.rejects(authFetch("/api/brief/validate", { method: "POST", headers: { "Content-Type": "application/json" } }), AuthError);
  assert.equal(captured.headers.get("Authorization"), "Bearer test-id-token");
  assert.equal(expired, 1);
});

test("all ten protected F5 API paths receive bearer authorization through the adapter", async () => {
  const protectedPaths = [
    ["GET", "/api/auth/me"], ["GET", "/api/analysis-config"], ["GET", "/api/questions/config"],
    ["POST", "/api/analyze"], ["POST", "/api/validate-analysis"], ["POST", "/api/fallback-analysis"],
    ["POST", "/api/brief/create"], ["POST", "/api/brief/validate"], ["POST", "/api/questions/validate"],
    ["POST", "/api/questions/fallback"],
  ];
  const observed = [];
  const authFetch = createAuthenticatedFetch(async (url, options) => {
    observed.push([options.method, url, options.headers.get("Authorization")]);
    return httpResponse(200, {});
  }, adapter({ getIdToken: async () => "all-endpoints-token" }));
  for (const [method, path] of protectedPaths) await authFetch(path, { method });
  assert.deepEqual(observed, protectedPaths.map(([method, path]) => [method, path, "Bearer all-endpoints-token"]));
});

function httpResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    clone() { return httpResponse(status, body); },
  };
}

test("TOKEN_EXPIRED forces one refresh and retries once with the refreshed bearer token", async () => {
  const tokenRequests = [];
  const capturedHeaders = [];
  let calls = 0;
  let expired = 0;
  const authFetch = createAuthenticatedFetch(async (_url, options) => {
    calls += 1;
    capturedHeaders.push(options.headers.get("Authorization"));
    return calls === 1
      ? httpResponse(401, { error: "Session expired.", code: "TOKEN_EXPIRED" })
      : httpResponse(200, { ok: true });
  }, adapter({
    getIdToken: async (forceRefresh = false) => {
      tokenRequests.push(forceRefresh);
      return forceRefresh ? "fresh-token" : "stale-token";
    },
  }), async () => { expired += 1; });

  const result = await authFetch("/api/analysis-config", { method: "GET" });
  assert.equal(result.status, 200);
  assert.deepEqual(tokenRequests, [false, true]);
  assert.deepEqual(capturedHeaders, ["Bearer stale-token", "Bearer fresh-token"]);
  assert.equal(calls, 2);
  assert.equal(expired, 0);
});

test("TOKEN_EXPIRED has one retry maximum and expires after a second 401", async () => {
  let calls = 0;
  let forcedRefreshes = 0;
  let expired = 0;
  const authFetch = createAuthenticatedFetch(async () => {
    calls += 1;
    return httpResponse(401, { error: "Session expired.", code: "TOKEN_EXPIRED" });
  }, adapter({ getIdToken: async (force = false) => { if (force) forcedRefreshes += 1; return "token"; } }), async () => { expired += 1; });
  await assert.rejects(authFetch("/api/questions/config"), (error) => error instanceof AuthError && error.code === "TOKEN_EXPIRED");
  assert.equal(calls, 2);
  assert.equal(forcedRefreshes, 1);
  assert.equal(expired, 1);
});

test("account switching during token refresh discards the request before retry", async () => {
  let context = { generation: 3, uid: "account-a" };
  let finishRefresh;
  let requestCalls = 0;
  let signouts = 0;
  const authFetch = createAuthenticatedFetch(async () => {
    requestCalls += 1;
    return httpResponse(401, { error: "Session expired.", code: "TOKEN_EXPIRED" });
  }, adapter({ getIdToken: (force = false) => force
    ? new Promise((resolve) => { finishRefresh = () => resolve("account-a-refreshed"); })
    : Promise.resolve("account-a-token") }), async () => { signouts += 1; }, () => {}, () => context);
  const pending = authFetch("/api/brief/validate", { method: "POST" });
  while (!finishRefresh) await new Promise((resolve) => setTimeout(resolve, 0));
  context = { generation: 4, uid: "account-b" };
  finishRefresh();
  await assert.rejects(pending, StaleAuthRequestError);
  assert.equal(requestCalls, 1);
  assert.equal(signouts, 0);
});

test("stale 401 responses cannot sign out a newer account", async () => {
  let currentUser = { uid: "account-a", email: "a@example.com" };
  let finishRequest;
  let signouts = 0;
  const authAdapter = adapter({ waitForInitialAuthState: async () => currentUser, getCurrentUser: () => currentUser, logout: async () => { signouts += 1; }, getIdToken: async () => "account-a-token" });
  const { documentRef } = createProductionDocument();
  const runtime = bootstrapApplication({ documentRef, authAdapter, fetchImpl: (url) => url === "/api/auth/me"
    ? Promise.resolve(httpResponse(200, { uid: currentUser.uid, email: currentUser.email }))
    : new Promise((resolve) => { finishRequest = () => resolve(httpResponse(401, { error: "Authentication required.", code: "UNAUTHORIZED" })); }) });
  await runtime.authController.ready;
  const pending = runtime.authenticatedFetch("/api/questions/config");
  while (!finishRequest) await new Promise((resolve) => setTimeout(resolve, 0));
  currentUser = { uid: "account-b", email: "b@example.com" };
  finishRequest();
  await assert.rejects(pending, StaleAuthRequestError);
  assert.equal(signouts, 0);
});

test("production application bootstrap fails closed and will not replay account A with account B token", async () => {
  let currentUser = { uid: "account-a" };
  let finishRefresh;
  let requests = 0;
  let signouts = 0;
  const authAdapter = adapter({
    waitForInitialAuthState: async () => currentUser,
    getCurrentUser: () => currentUser,
    logout: async () => { signouts += 1; },
    getIdToken: (force = false) => force
      ? new Promise((resolve) => { finishRefresh = () => resolve("account-b-token"); })
      : Promise.resolve("account-a-token"),
  });
  const { documentRef } = createProductionDocument();
  const runtime = bootstrapApplication({ documentRef, authAdapter, fetchImpl: async (url, options) => {
    if (url === "/api/auth/me") return httpResponse(200, { uid: currentUser.uid, email: `${currentUser.uid}@example.com` });
    requests += 1;
    assert.equal(options.headers.get("Authorization"), "Bearer account-a-token");
    return httpResponse(401, { error: "Session expired.", code: "TOKEN_EXPIRED" });
  } });
  await runtime.authController.ready;
  const pending = runtime.authenticatedFetch("/api/brief/validate", { method: "POST" });
  while (!finishRefresh) await new Promise((resolve) => setTimeout(resolve, 0));
  currentUser = { uid: "account-b" };
  finishRefresh();
  await assert.rejects(pending, StaleAuthRequestError);
  assert.equal(requests, 1);
  assert.equal(signouts, 0);
  const emptyRuntime = bootstrapApplication({ documentRef: createProductionDocument().documentRef, authAdapter: adapter(), fetchImpl: async () => httpResponse(200, {}) });
  await assert.rejects(emptyRuntime.authenticatedFetch("/api/auth/me"), (failure) => failure instanceof AuthError && failure.code === "UNAUTHORIZED");
});

test("production bootstrap discards a token acquired after the Firebase uid changes", async () => {
  let currentUser = { uid: "account-a", email: "a@example.com" };
  let tokenCalls = 0;
  let finishTokenAcquisition;
  let signouts = 0;
  const fetches = [];
  const authAdapter = adapter({
    waitForInitialAuthState: async () => currentUser,
    getCurrentUser: () => currentUser,
    logout: async () => { signouts += 1; },
    getIdToken: () => {
      tokenCalls += 1;
      if (tokenCalls === 1) return Promise.resolve("account-a-session-token");
      return new Promise((resolve) => { finishTokenAcquisition = () => resolve("account-b-token"); });
    },
  });
  const { documentRef } = createProductionDocument();
  const runtime = bootstrapApplication({ documentRef, authAdapter, fetchImpl: async (url, options) => {
    fetches.push({ url, authorization: options.headers.get("Authorization") });
    if (url === "/api/auth/me") return httpResponse(200, { uid: currentUser.uid, email: currentUser.email });
    return httpResponse(200, {});
  } });
  await runtime.authController.ready;
  const pending = runtime.authenticatedFetch("/api/brief/validate", { method: "POST" });
  while (!finishTokenAcquisition) await new Promise((resolve) => setTimeout(resolve, 0));
  currentUser = { uid: "account-b", email: "b@example.com" };
  finishTokenAcquisition();
  await assert.rejects(pending, StaleAuthRequestError);
  assert.equal(fetches.filter(({ url }) => url === "/api/brief/validate").length, 0);
  assert.deepEqual(fetches.map(({ authorization }) => authorization), ["Bearer account-a-session-token"]);
  assert.equal(signouts, 0);
});

test("production bootstrap discards pending Account A identity JSON after Firebase switches to B", async () => {
  const originalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const values = new Map([["briefready_pending_request", JSON.stringify({ uid: "account-a", request_text: "private A draft" })]]);
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
  try {
    let currentUser = { uid: "account-a", email: "a@example.com" };
    let authObserver;
    let finishIdentityJson;
    const authAdapter = adapter({
      waitForInitialAuthState: async () => currentUser,
      getCurrentUser: () => currentUser,
      onAuthStateChanged: (callback) => { authObserver = callback; return () => {}; },
      getIdToken: async (_forceRefresh, ownerUser) => `${ownerUser.uid}-token`,
    });
    const { documentRef, elements } = createProductionDocument();
    const runtime = bootstrapApplication({ documentRef, authAdapter, fetchImpl: (url, options) => {
      if (url !== "/api/auth/me") return Promise.resolve(httpResponse(200, {}));
      if (options.headers.get("Authorization") === "Bearer account-a-token") {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => new Promise((resolve) => { finishIdentityJson = () => resolve({ uid: "account-a", email: "a@example.com" }); }),
        });
      }
      return Promise.resolve(httpResponse(200, { uid: "account-b", email: "b@example.com" }));
    } });
    for (let attempt = 0; attempt < 100 && !finishIdentityJson; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(typeof finishIdentityJson, "function", "Account A identity JSON should be pending");

    currentUser = { uid: "account-b", email: "b@example.com" };
    finishIdentityJson();
    await runtime.authController.ready;

    assert.equal(runtime.authController.getUser(), null);
    assert.equal(elements.get("#workspace").hidden, true);
    assert.equal(elements.get("#auth-gate").hidden, false);
    assert.equal(elements.get("#auth-user-email").textContent, "");
    assert.equal(elements.get("#message").value, "");
    assert.equal(values.has("briefready_pending_request"), true);

    authObserver(currentUser);
    for (let attempt = 0; attempt < 100 && runtime.authController.getUser()?.uid !== "account-b"; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(runtime.authController.getUser()?.uid, "account-b");
    assert.equal(elements.get("#workspace").hidden, false);
    assert.equal(elements.get("#auth-user-email").textContent, "b@example.com");
    assert.equal(elements.get("#message").value, "");
    assert.equal(values.has("briefready_pending_request"), false);
  } finally {
    if (originalStorageDescriptor) Object.defineProperty(globalThis, "sessionStorage", originalStorageDescriptor);
    else delete globalThis.sessionStorage;
  }
});

test("production application bootstrap ignores a late 401 after switching accounts", async () => {
  let currentUser = { uid: "account-a" };
  let finishRequest;
  let signouts = 0;
  const authAdapter = adapter({ waitForInitialAuthState: async () => currentUser, getCurrentUser: () => currentUser, logout: async () => { signouts += 1; }, getIdToken: async () => "account-a-token" });
  const { documentRef } = createProductionDocument();
  const runtime = bootstrapApplication({ documentRef, authAdapter, fetchImpl: (url) => url === "/api/auth/me"
    ? Promise.resolve(httpResponse(200, { uid: currentUser.uid, email: "a@example.com" }))
    : new Promise((resolve) => { finishRequest = () => resolve(httpResponse(401, { error: "Authentication required.", code: "UNAUTHORIZED" })); }) });
  await runtime.authController.ready;
  const pending = runtime.authenticatedFetch("/api/questions/config");
  while (!finishRequest) await new Promise((resolve) => setTimeout(resolve, 0));
  currentUser = { uid: "account-b" };
  finishRequest();
  await assert.rejects(pending, StaleAuthRequestError);
  assert.equal(signouts, 0);
});

test("production bootstrap binds asynchronous initial and forced tokens to the captured Firebase User", async () => {
  let currentUser;
  let authObserver;
  const tokenCalls = [];
  let finishInitialToken;
  let finishForcedToken;
  let aCalls = 0;
  const userA = {
    uid: "account-a", email: "a@example.com",
    getIdToken(forceRefresh) {
      tokenCalls.push({ owner: this, forceRefresh });
      aCalls += 1;
      if (aCalls === 2) return new Promise((resolve) => { finishInitialToken = () => resolve("account-a-late-token"); });
      if (forceRefresh) return new Promise((resolve) => { finishForcedToken = () => resolve("account-a-late-refresh"); });
      return Promise.resolve("account-a-token");
    },
  };
  const userB = { uid: "account-b", email: "b@example.com", getIdToken: async function tokenForB(forceRefresh) { tokenCalls.push({ owner: this, forceRefresh }); return "account-b-token"; } };
  const userAAgain = {
    uid: "account-a", email: "a-again@example.com",
    getIdToken(forceRefresh) {
      tokenCalls.push({ owner: this, forceRefresh });
      if (forceRefresh) return new Promise((resolve) => { finishForcedToken = () => resolve("account-a-again-refreshed"); });
      return Promise.resolve("account-a-again-token");
    },
  };
  const userAThird = { uid: "account-a", email: "a-third@example.com", getIdToken: async function tokenForAThird(forceRefresh) { tokenCalls.push({ owner: this, forceRefresh }); return "account-a-third-token"; } };
  currentUser = userA;
  const auth = { get currentUser() { return currentUser; } };
  const authAdapter = createFirebaseAuthAdapter({
    auth,
    api: {
      createUserWithEmailAndPassword: async () => ({}),
      signInWithEmailAndPassword: async () => ({}),
      signOut: async () => {},
      onAuthStateChanged: (_auth, callback) => { authObserver = callback; callback(currentUser); return () => {}; },
    },
  });
  const observed = [];
  const { documentRef } = createProductionDocument();
  const runtime = bootstrapApplication({ documentRef, authAdapter, fetchImpl: async (url, options) => {
    observed.push({ url, token: options.headers.get("Authorization") });
    if (url === "/api/auth/me") {
      const uid = options.headers.get("Authorization")?.includes("account-b-token") ? "account-b" : "account-a";
      return httpResponse(200, { uid, email: uid === "account-b" ? userB.email : currentUser.email });
    }
    if (url === "/api/brief/validate") return httpResponse(401, { error: "Session expired.", code: "TOKEN_EXPIRED" });
    return httpResponse(200, {});
  } });
  await runtime.authController.ready;

  const initialRace = runtime.authenticatedFetch("/api/brief/validate", { method: "POST" });
  for (let attempt = 0; attempt < 100 && !finishInitialToken; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(typeof finishInitialToken, "function", "the initial token call should be pending for captured User A");
  currentUser = userB;
  authObserver(userB);
  currentUser = userAAgain;
  authObserver(userAAgain);
  for (let attempt = 0; attempt < 100 && runtime.authController.getUser()?.email !== userAAgain.email; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.authController.getUser()?.email, userAAgain.email);
  finishInitialToken();
  await assert.rejects(initialRace, StaleAuthRequestError);
  assert.equal(observed.filter(({ url }) => url === "/api/brief/validate").length, 0);
  assert.equal(tokenCalls.some(({ owner, forceRefresh }) => owner === userA && forceRefresh === false), true);

  const forcedRace = runtime.authenticatedFetch("/api/brief/validate", { method: "POST" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(observed.filter(({ url }) => url === "/api/brief/validate").length, 1);
  for (let attempt = 0; attempt < 100 && !finishForcedToken; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(typeof finishForcedToken, "function", "forced refresh should be pending for the captured User");
  currentUser = userB;
  authObserver(userB);
  currentUser = userAThird;
  authObserver(userAThird);
  for (let attempt = 0; attempt < 100 && runtime.authController.getUser()?.email !== userAThird.email; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.authController.getUser()?.email, userAThird.email);
  finishForcedToken();
  await assert.rejects(forcedRace, StaleAuthRequestError);
  assert.equal(observed.filter(({ url }) => url === "/api/brief/validate").length, 1);
  assert.equal(tokenCalls.some(({ owner, forceRefresh }) => owner === userAAgain && forceRefresh === true), true);
  assert.equal(runtime.authController.getUser()?.email, userAThird.email);
});

test("Account A expiry sign-out completing after Account B verifies leaves B workspace intact", async () => {
  const createUser = (uid, email) => ({ uid, email, getIdToken: async () => `${uid}-token` });
  let currentUser = createUser("account-a", "a@example.com");
  let authObserver;
  let finishSignOut;
  const auth = { get currentUser() { return currentUser; } };
  const authAdapter = createFirebaseAuthAdapter({
    auth,
    api: {
      createUserWithEmailAndPassword: async () => ({}),
      signInWithEmailAndPassword: async () => ({}),
      signOut: () => new Promise((resolve) => { finishSignOut = resolve; }),
      onAuthStateChanged: (_auth, callback) => { authObserver = callback; callback(currentUser); return () => {}; },
    },
  });
  const { documentRef, elements } = createProductionDocument();
  const runtime = bootstrapApplication({ documentRef, authAdapter, fetchImpl: async (url, options) => {
    if (url === "/api/auth/me") return httpResponse(200, { uid: options.headers.get("Authorization").includes("account-b") ? "account-b" : "account-a", email: currentUser.email });
    return httpResponse(200, {});
  } });
  await runtime.authController.ready;
  const accountAContext = runtime.authController.getSessionContext();
  const expiry = runtime.authController.expireSession(new AuthError(401, "UNAUTHORIZED", "Account A expired"), accountAContext);
  while (!finishSignOut) await new Promise((resolve) => setTimeout(resolve, 0));
  currentUser = createUser("account-b", "b@example.com");
  authObserver(currentUser);
  for (let attempt = 0; attempt < 20 && runtime.authController.getUser()?.uid !== "account-b"; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.get("#workspace").hidden, false);
  assert.equal(elements.get("#auth-gate").hidden, true);
  assert.equal(elements.get("#auth-user-email").textContent, "b@example.com");
  finishSignOut();
  await expiry;
  assert.equal(runtime.authController.getUser()?.uid, "account-b");
  assert.equal(elements.get("#workspace").hidden, false);
  assert.equal(elements.get("#auth-gate").hidden, true);
  assert.equal(elements.get("#auth-user-email").textContent, "b@example.com");
  assert.equal(elements.get("#auth-banner").hidden, true);
  assert.equal(elements.get("#logout-button").disabled, false);
});

test("temporary token refresh network failures preserve the session", async () => {
  let signouts = 0;
  let requests = 0;
  const authFetch = createAuthenticatedFetch(async () => {
    requests += 1;
    return httpResponse(401, { error: "Session expired.", code: "TOKEN_EXPIRED" });
  }, adapter({ getIdToken: async (force = false) => {
    if (force) throw new Error("network offline");
    return "old-token";
  } }), async () => { signouts += 1; });
  await assert.rejects(authFetch("/api/analysis-config"), (failure) => failure instanceof AuthError && failure.code === "TOKEN_ACQUISITION_UNAVAILABLE");
  assert.equal(requests, 1);
  assert.equal(signouts, 0);
});

test("AUTH_UNAVAILABLE shows a temporary workspace message and keeps the signed-in user", async () => {
  const dom = createDom();
  let expired = 0;
  const user = { uid: "u503", email: "still-signed-in@example.com" };
  const authAdapter = adapter({ restoreSession: async () => user, getIdToken: async () => "valid-token" });
  let controller;
  let requestCount = 0;
  const authFetch = createAuthenticatedFetch(async (url, options) => {
    requestCount += 1;
    assert.equal(options.headers.get("Authorization"), "Bearer valid-token");
    if (url === "/api/auth/me") return httpResponse(200, { uid: "u503", email: user.email });
    return httpResponse(503, { error: "Authentication service unavailable.", code: "AUTH_UNAVAILABLE" });
  }, authAdapter, async () => { expired += 1; }, () => controller?.showServiceError());
  controller = createAuthController({ documentRef: dom.documentRef, authAdapter, authenticatedFetch: authFetch, storage: dom.storage, matchMedia: dom.matchMedia });
  await controller.ready;
  await assert.rejects(authFetch("/api/brief/create", { method: "POST" }), (failure) => failure instanceof AuthError && failure.code === "AUTH_UNAVAILABLE");
  assert.equal(controller.getUser().uid, "u503");
  assert.equal(dom.elements.get("#workspace").hidden, false);
  assert.match(dom.elements.get("#workspace-auth-notice").textContent, /temporarily unavailable/);
  assert.equal(requestCount, 2);
  assert.equal(expired, 0);
});

test("auth identity accepts a null email without hiding the authenticated workspace", async () => {
  const dom = createDom();
  const user = { uid: "verified-user-id", email: "old@example.com" };
  const authAdapter = adapter({ restoreSession: async () => user, getIdToken: async () => "id-token" });
  let path;
  const authFetch = createAuthenticatedFetch(async (url, options) => {
    path = url;
    assert.equal(options.method, "GET");
    assert.equal(options.headers.get("Authorization"), "Bearer id-token");
    return httpResponse(200, { uid: "verified-user-id", email: null });
  }, authAdapter);
  const controller = createAuthController({ documentRef: dom.documentRef, authAdapter, authenticatedFetch: authFetch, storage: dom.storage, matchMedia: dom.matchMedia });
  await controller.ready;
  assert.equal(path, "/api/auth/me");
  assert.equal(controller.getUser().email, null);
  assert.equal(dom.elements.get("#auth-user-email").textContent, "");
  assert.equal(dom.elements.get("#workspace").hidden, false);
});

test("temporary identity verification failure keeps the gate closed and Retry can verify again", async () => {
  const dom = createDom();
  let attempts = 0;
  const user = { uid: "retry-user", email: "retry@example.com" };
  const authAdapter = adapter({ restoreSession: async () => user, getIdToken: async () => "token" });
  const authFetch = createAuthenticatedFetch(async () => {
    attempts += 1;
    return attempts === 1
      ? httpResponse(503, { error: "Authentication service unavailable.", code: "AUTH_UNAVAILABLE" })
      : httpResponse(200, { uid: user.uid, email: user.email });
  }, authAdapter);
  const controller = createAuthController({ documentRef: dom.documentRef, authAdapter, authenticatedFetch: authFetch, storage: dom.storage, matchMedia: dom.matchMedia });
  await controller.ready;
  assert.equal(dom.elements.get("#workspace").hidden, true);
  assert.equal(dom.elements.get("#auth-retry-button").hidden, false);
  dom.elements.get("#auth-retry-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempts, 2);
  assert.equal(dom.elements.get("#workspace").hidden, false);
  assert.equal(controller.getUser().uid, user.uid);
});

test("theme follows system preference and saves explicit user selection", () => {
  const dom = createDom(null, true);
  createAuthController({ documentRef: dom.documentRef, authAdapter: adapter(), storage: dom.storage, matchMedia: dom.matchMedia });
  assert.equal(dom.documentRef.documentElement.dataset.theme, "dark");
  assert.equal(dom.elements.get("#theme-toggle").attributes["aria-pressed"], "true");
  dom.elements.get("#theme-toggle").dispatch("click");
  assert.equal(dom.documentRef.documentElement.dataset.theme, "light");
  assert.equal(dom.storage.value, "light");
  assert.equal(dom.elements.get("#theme-toggle").attributes["aria-pressed"], "false");
});

test("Firebase adapter accepts shared config plumbing without storing ID tokens", async () => {
  let passedConfig;
  const authObject = { currentUser: { email: "a@example.com", getIdToken: async () => "firebase-token" } };
  const api = {
    createUserWithEmailAndPassword: async (_auth, email) => ({ user: { email } }),
    signInWithEmailAndPassword: async (_auth, email) => ({ user: { email } }),
    signOut: async () => {},
    onAuthStateChanged: (_auth, callback) => { callback(authObject.currentUser); return () => {}; },
  };
  const firebaseAuth = initializeFirebaseAuthAdapter({
    config: { apiKey: "public-config-value", authDomain: "example.test" },
    initializeApp: (config) => { passedConfig = config; return { name: "shared-app" }; },
    getAuth: () => authObject,
    api,
  });
  assert.equal(passedConfig.authDomain, "example.test");
  const capturedUser = authObject.currentUser;
  assert.equal((await firebaseAuth.getIdToken(false, capturedUser)), "firebase-token");
  assert.equal((await firebaseAuth.restoreSession()).email, "a@example.com");
  assert.equal(createFirebaseAuthAdapter({ auth: authObject, api }).getIdToken instanceof Function, true);
});

test("credential forms are safe before JavaScript initializes", () => {
  const html = readFileSync(new URL("../frontend/index.html", import.meta.url), "utf8");
  for (const formId of ["login-form", "register-form"]) {
    const form = html.match(new RegExp(`<form id="${formId}"([^>]*)>`))?.[1] ?? "";
    assert.match(form, /method="post"/);
    assert.match(form, /action="#"/);
  }
  for (const id of ["login-email", "login-password", "register-email", "register-password", "register-confirm-password"]) {
    const input = html.match(new RegExp(`<input id="${id}"([^>]*)>`))?.[1] ?? "";
    assert.doesNotMatch(input, /\bname=/);
  }
  assert.match(html, /id="login-submit"[^>]*disabled/);
  assert.match(html, /id="register-submit"[^>]*disabled/);
  assert.doesNotMatch(html, /onsubmit=/);
});

test("identity verification waits for the first Firebase state and discards delayed prior-account identity", async () => {
  const dom = createDom();
  const accountA = { uid: "account-a", email: "a@example.com" };
  const accountB = { uid: "account-b", email: "b@example.com" };
  let authStateChanged;
  let resolveA;
  const authAdapter = adapter({
    waitForInitialAuthState: async () => accountA,
    onAuthStateChanged: (callback) => { authStateChanged = callback; return () => {}; },
  });
  let controller;
  const authFetch = async (_url) => {
    const uid = controller.getSessionContext().uid;
    if (uid === accountA.uid) return new Promise((resolve) => { resolveA = () => resolve(httpResponse(200, { uid: accountA.uid, email: accountA.email })); });
    return httpResponse(200, { uid: accountB.uid, email: accountB.email });
  };
  controller = createAuthController({ documentRef: dom.documentRef, authAdapter, authenticatedFetch: authFetch, storage: dom.storage, matchMedia: dom.matchMedia });
  while (!resolveA) await new Promise((resolve) => setTimeout(resolve, 0));
  authStateChanged(accountB);
  await new Promise((resolve) => setTimeout(resolve, 0));
  resolveA();
  await controller.ready;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.getSessionContext().uid, accountB.uid);
  assert.equal(controller.getUser().email, accountB.email);
});

test("stale Firebase auth observer callbacks cannot replace the current uid", async () => {
  const dom = createDom();
  const currentUser = { uid: "account-b", email: "b@example.com" };
  let observer;
  const authAdapter = adapter({
    getCurrentUser: () => currentUser,
    waitForInitialAuthState: async () => currentUser,
    onAuthStateChanged: (callback) => { observer = callback; return () => {}; },
  });
  const controller = createAuthController({
    documentRef: dom.documentRef,
    authAdapter,
    authenticatedFetch: async () => httpResponse(200, { uid: currentUser.uid, email: currentUser.email }),
    storage: dom.storage,
    matchMedia: dom.matchMedia,
  });
  await controller.ready;
  observer({ uid: "account-a", email: "a@example.com" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.getSessionContext().uid, "account-b");
  assert.equal(controller.getUser().email, "b@example.com");
});

test("Restart AI drafts restore only for the backend-verified matching uid", () => {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
  let session = { generation: 2, uid: "user-a", verified: true };
  const first = createAnalysisHarness({ sessionStorageRef: storage, getSessionContext: () => session });
  first.elements.get("#message").value = "Private request for A";
  first.elements.get("#restart-ai-button").dispatch("click");
  const saved = JSON.parse(values.get("briefready_pending_request"));
  assert.equal(saved.uid, "user-a");

  const sameAccount = createAnalysisHarness({ sessionStorageRef: storage, getSessionContext: () => session });
  assert.equal(sameAccount.controller.restoreRestartDraft("user-a"), true);
  assert.equal(sameAccount.elements.get("#message").value, "Private request for A");
  values.set("briefready_pending_request", JSON.stringify(saved));
  session = { generation: 3, uid: "user-b", verified: true };
  const otherAccount = createAnalysisHarness({ sessionStorageRef: storage, getSessionContext: () => session });
  assert.equal(otherAccount.controller.restoreRestartDraft("user-b"), false);
  assert.equal(values.has("briefready_pending_request"), false);
});

function restartStorage(requestText, uid) {
  const values = new Map([["briefready_pending_request", JSON.stringify({ uid, request_text: requestText })]]);
  return { values, storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) } };
}

test("signed-out Firebase startup immediately discards a stored Restart AI draft", async () => {
  const { values, storage } = restartStorage("private A request", "user-a");
  const app = createAnalysisHarness({ sessionStorageRef: storage, getSessionContext: () => authController?.getSessionContext() });
  let authController;
  authController = createAuthController({
    documentRef: createDom().documentRef,
    authAdapter: adapter({ waitForInitialAuthState: async () => null }),
    onSessionCandidate: (user) => app.controller.discardRestartDraftUnlessUid(user?.uid ?? null),
  });
  await authController.ready;
  assert.equal(values.has("briefready_pending_request"), false);
});

test("mismatched Restart AI uid is removed before backend verification completes", async () => {
  const { values, storage } = restartStorage("private A request", "user-a");
  let authController;
  const app = createAnalysisHarness({ sessionStorageRef: storage, getSessionContext: () => authController?.getSessionContext() });
  let finishIdentity;
  authController = createAuthController({
    documentRef: createDom().documentRef,
    authAdapter: adapter({ waitForInitialAuthState: async () => ({ uid: "user-b", email: "b@example.com" }) }),
    authenticatedFetch: () => new Promise((resolve) => { finishIdentity = () => resolve(httpResponse(503, { error: "down", code: "AUTH_UNAVAILABLE" })); }),
    onSessionCandidate: (user) => app.controller.discardRestartDraftUnlessUid(user?.uid ?? null),
  });
  while (!finishIdentity) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(values.has("briefready_pending_request"), false);
  finishIdentity();
  await authController.ready;
  assert.equal(app.elements.get("#message").value, "");
});

test("matching Restart AI draft survives temporary verification failure and restores only after verification", async () => {
  const { values, storage } = restartStorage("private A request", "user-a");
  let authController;
  const app = createAnalysisHarness({ sessionStorageRef: storage, getSessionContext: () => authController?.getSessionContext() });
  let attempts = 0;
  const dom = createDom();
  authController = createAuthController({
    documentRef: dom.documentRef,
    authAdapter: adapter({ waitForInitialAuthState: async () => ({ uid: "user-a", email: "a@example.com" }) }),
    authenticatedFetch: async () => {
      attempts += 1;
      if (attempts === 1) throw new AuthError(503, "AUTH_UNAVAILABLE", "temporary outage");
      return httpResponse(200, { uid: "user-a", email: "a@example.com" });
    },
    onSessionCandidate: (user) => app.controller.discardRestartDraftUnlessUid(user?.uid ?? null),
    onSessionVerified: (user) => app.controller.restoreRestartDraft(user.uid),
  });
  await authController.ready;
  assert.equal(values.has("briefready_pending_request"), true);
  assert.equal(app.elements.get("#message").value, "");
  dom.elements.get("#auth-retry-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(app.elements.get("#message").value, "private A request");
  assert.equal(values.has("briefready_pending_request"), false);
});

test("Clear removes rendered private analysis, brief, questions, and pending draft", async () => {
  const values = new Map([["briefready_pending_request", "unused"]]);
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
  const app = createAnalysisHarness({ sessionStorageRef: storage, getSessionContext: () => ({ generation: 1, uid: "user-a", verified: true }) });
  app.controller.renderAnalysis(sampleAnalysis);
  for (let attempt = 0; attempt < 5; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  app.elements.get("#save-brief-button").dispatch("click");
  for (let attempt = 0; attempt < 3; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  app.elements.get("#add-question-button").dispatch("click");
  assert.equal(app.elements.get("#questions-list").children.length, 1);
  app.elements.get("#message").value = "Private client request";
  app.controller.clear();
  assert.equal(app.elements.get("#message").value, "");
  assert.equal(app.elements.get("#original").textContent, "");
  assert.equal(app.elements.get("#project-type").textContent, "");
  assert.equal(app.elements.get("#confirmed-list").children.length, 0);
  assert.equal(app.elements.get("#unclear-list").children.length, 0);
  assert.equal(app.elements.get("#missing-list").children.length, 0);
  assert.equal(app.elements.get("#brief-original-analysis").textContent, "");
  assert.equal(app.elements.get("#brief-confirmed-list").children.length, 0);
  assert.equal(app.elements.get("#questions-list").children.length, 0);
  assert.deepEqual(app.controller.getClarificationQuestions(), []);
  assert.equal(values.has("briefready_pending_request"), false);
});

test("authentication failures in F2 and F4 do not trigger fallback API traffic", async () => {
  const f2Calls = [];
  const f2Fetch = createAuthenticatedFetch(async (url) => {
    f2Calls.push(url);
    return httpResponse(503, { error: "Authentication service unavailable.", code: "AUTH_UNAVAILABLE" });
  }, adapter({ getIdToken: async () => "token" }));
  const f2 = createAnalysisHarness({ fetchImpl: f2Fetch });
  await f2.controller.submit("A bakery project request.");
  assert.deepEqual(f2Calls, ["/api/analysis-config"]);
  assert.match(f2.elements.get("#error").textContent, /Authentication service unavailable/);

  const f4Calls = [];
  const baseFetch = async (url, options = {}) => {
    f4Calls.push(url);
    if (url === "/api/brief/create") {
      const body = JSON.parse(options.body);
      const brief = {
        project_title: body.project_type,
        original_analysis: body,
        requirements: ["confirmed", "unclear", "missing"].flatMap((category) => body[category].map((item, index) => ({
          id: `${category}-${index}`, requirement: item.requirement, category, source: body.analysis_mode,
          original_requirement_id: `${category}-${index}`, evidence: item.evidence ?? null, reason: item.reason ?? null,
        }))),
      };
      return { ok: true, status: 200, json: async () => brief };
    }
    if (url === "/api/brief/validate") return { ok: true, status: 200, json: async () => JSON.parse(options.body) };
    if (url === "/api/questions/config") return httpResponse(503, { error: "Authentication service unavailable.", code: "AUTH_UNAVAILABLE" });
    return httpResponse(200, {});
  };
  const f4Fetch = createAuthenticatedFetch(baseFetch, adapter({ getIdToken: async () => "token" }));
  const f4 = createAnalysisHarness({ fetchImpl: f4Fetch });
  f4.controller.renderAnalysis(sampleAnalysis);
  for (let attempt = 0; attempt < 3; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  f4.elements.get("#save-brief-button").dispatch("click");
  for (let attempt = 0; attempt < 3; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  f4.elements.get("#generate-questions-button").dispatch("click");
  for (let attempt = 0; attempt < 3; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f4Calls.filter((url) => url === "/api/questions/fallback").length, 0);
  assert.match(f4.elements.get("#questions-error").textContent, /Authentication service unavailable/);
});

test("initial SDK token failures are typed and stop F2/F4 fallback traffic without logout", async () => {
  let signouts = 0;
  const session = { generation: 30, uid: "signed-in", verified: true };
  const authController = { getSessionContext: () => session, expireSession: () => { signouts += 1; } };
  const currentUser = { uid: "signed-in" };
  const failingAdapter = adapter({ getCurrentUser: () => currentUser, getIdToken: async () => { throw new Error("token endpoint offline"); } });
  const f2Calls = [];
  const f2 = createAnalysisHarness({ fetchImpl: createApplicationAuthenticatedFetch(async (url) => {
    f2Calls.push(url);
    return httpResponse(200, {});
  }, failingAdapter, () => authController) });
  await f2.controller.submit("F2 request");
  assert.deepEqual(f2Calls, []);
  assert.match(f2.elements.get("#error").textContent, /token endpoint offline/);
  assert.equal(signouts, 0);

  const f4Calls = [];
  const f4 = createAnalysisHarness({ fetchImpl: createApplicationAuthenticatedFetch(async (url, options = {}) => {
    f4Calls.push(url);
    if (url === "/api/brief/create") {
      const body = JSON.parse(options.body);
      const requirements = ["confirmed", "unclear", "missing"].flatMap((category) => body[category].map((item, index) => ({
        id: `${category}-${index}`, requirement: item.requirement, category, source: body.analysis_mode,
        original_requirement_id: `${category}-${index}`, evidence: item.evidence ?? null, reason: item.reason ?? null,
      })));
      return { ok: true, status: 200, json: async () => ({ project_title: body.project_type, original_analysis: body, requirements }) };
    }
    if (url === "/api/brief/validate") return { ok: true, status: 200, json: async () => JSON.parse(options.body) };
    return httpResponse(200, {});
  }, failingAdapter, () => authController) });
  f4.controller.renderAnalysis(sampleAnalysis);
  for (let attempt = 0; attempt < 4; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  f4.elements.get("#save-brief-button").dispatch("click");
  for (let attempt = 0; attempt < 3; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  f4.elements.get("#generate-questions-button").dispatch("click");
  for (let attempt = 0; attempt < 3; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f4Calls.filter((url) => url === "/api/questions/fallback").length, 0);
  assert.equal(f4Calls.length, 0);
  assert.equal(signouts, 0);
});

test("forced SDK token refresh failures stop F2/F4 fallback traffic without logout", async () => {
  let signouts = 0;
  const createRuntime = (fetchImpl) => {
    const currentUser = { uid: "refresh-user", email: "refresh@example.com" };
    const authAdapter = adapter({
      waitForInitialAuthState: async () => currentUser,
      getCurrentUser: () => currentUser,
      getIdToken: async (force = false) => {
        if (force) throw new Error("refresh token endpoint offline");
        return "valid-token";
      },
      logout: async () => { signouts += 1; },
    });
    const { documentRef } = createProductionDocument();
    return { ...bootstrapApplication({ documentRef, authAdapter, fetchImpl }), documentRef };
  };

  const f2Calls = [];
  const f2 = createRuntime(async (url) => {
    if (url === "/api/auth/me") return httpResponse(200, { uid: "refresh-user", email: "refresh@example.com" });
    f2Calls.push(url);
    return httpResponse(401, { error: "Session expired.", code: "TOKEN_EXPIRED" });
  });
  await f2.authController.ready;
  await f2.analysisController.submit("F2 refresh failure request");
  assert.deepEqual(f2Calls, ["/api/analysis-config"]);

  const f4Calls = [];
  const f4 = createRuntime(async (url, options = {}) => {
    if (url === "/api/auth/me") return httpResponse(200, { uid: "refresh-user", email: "refresh@example.com" });
    f4Calls.push(url);
    if (url === "/api/brief/create") {
      const body = JSON.parse(options.body);
      const requirements = ["confirmed", "unclear", "missing"].flatMap((category) => body[category].map((item, index) => ({
        id: `${category}-${index}`, requirement: item.requirement, category, source: body.analysis_mode,
        original_requirement_id: `${category}-${index}`, evidence: item.evidence ?? null, reason: item.reason ?? null,
      })));
      return { ok: true, status: 200, json: async () => ({ project_title: body.project_type, original_analysis: body, requirements }) };
    }
    if (url === "/api/brief/validate") return { ok: true, status: 200, json: async () => JSON.parse(options.body) };
    if (url === "/api/questions/config") return httpResponse(401, { error: "Session expired.", code: "TOKEN_EXPIRED" });
    return httpResponse(200, {});
  });
  await f4.authController.ready;
  f4.analysisController.renderAnalysis(sampleAnalysis);
  for (let attempt = 0; attempt < 4; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  f4.documentRef.querySelector("#save-brief-button").dispatch("click");
  for (let attempt = 0; attempt < 3; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  f4.documentRef.querySelector("#generate-questions-button").dispatch("click");
  for (let attempt = 0; attempt < 3; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f4Calls.filter((url) => url === "/api/questions/fallback").length, 0);
  assert.equal(f4Calls.filter((url) => url === "/api/questions/config").length, 1);
  assert.equal(signouts, 0);
});
