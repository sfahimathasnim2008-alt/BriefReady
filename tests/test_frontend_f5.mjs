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
