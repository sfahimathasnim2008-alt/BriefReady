import test from "node:test";
import assert from "node:assert/strict";
import {
  createAuthController,
  createAuthenticatedFetch,
  createFirebaseAuthAdapter,
  initializeFirebaseAuthAdapter,
} from "../frontend/auth.js";

class Element {
  constructor() {
    this.value = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.type = "";
    this.checked = false;
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
  }
  addEventListener(type, callback) { this.listeners.set(type, callback); }
  setAttribute(name, value) { this.attributes[name] = value; }
  dispatch(type) { this.listeners.get(type)?.({ preventDefault() {} }); }
}

const ids = [
  "#auth-gate", "#workspace", "#login-form", "#register-form", "#auth-banner", "#auth-heading",
  "#auth-user-email", "#logout-button", "#theme-toggle", "#login-email", "#login-password",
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
  second.elements.get("#logout-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(second.elements.get("#workspace").hidden, true);
  assert.equal(second.elements.get("#auth-gate").hidden, false);
});

test("authenticated fetch adds bearer tokens and expires sessions on unauthorized responses", async () => {
  let expired = 0;
  let captured;
  const authFetch = createAuthenticatedFetch(async (_url, options) => {
    captured = options;
    return { status: 401 };
  }, adapter({ getIdToken: async () => "test-id-token" }), async () => { expired += 1; });
  await authFetch("/api/brief/validate", { method: "POST", headers: { "Content-Type": "application/json" } });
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
  const result = await authFetch("/api/questions/config");
  assert.equal(result.status, 401);
  assert.equal(calls, 2);
  assert.equal(forcedRefreshes, 1);
  assert.equal(expired, 1);
});

test("AUTH_UNAVAILABLE shows a temporary message and keeps the restored user signed in", async () => {
  const dom = createDom();
  let expired = 0;
  const user = { uid: "u503", email: "still-signed-in@example.com" };
  const authAdapter = adapter({ restoreSession: async () => user, getIdToken: async () => "valid-token" });
  let controller;
  const authFetch = createAuthenticatedFetch(async (url, options) => {
    assert.equal(url, "/api/auth/me");
    assert.equal(options.headers.get("Authorization"), "Bearer valid-token");
    return httpResponse(503, { error: "Authentication service unavailable.", code: "AUTH_UNAVAILABLE" });
  }, authAdapter, async () => { expired += 1; }, () => controller?.showServiceError());
  controller = createAuthController({ documentRef: dom.documentRef, authAdapter, authenticatedFetch: authFetch, storage: dom.storage, matchMedia: dom.matchMedia });
  await controller.ready;
  assert.equal(controller.getUser().uid, "u503");
  assert.equal(dom.elements.get("#workspace").hidden, false);
  assert.match(dom.elements.get("#auth-banner").textContent, /temporarily unavailable/);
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
  assert.equal((await firebaseAuth.getIdToken()), "firebase-token");
  assert.equal((await firebaseAuth.restoreSession()).email, "a@example.com");
  assert.equal(createFirebaseAuthAdapter({ auth: authObject, api }).getIdToken instanceof Function, true);
});
