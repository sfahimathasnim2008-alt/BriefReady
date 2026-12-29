const FIREBASE_VERSION = "13.5.1";
const FIREBASE_CONFIG = Object.freeze({
  apiKey: "AIzaSyB-Pjzlz6y_hzL1sKXme3A-UfJB0uHu3eI",
  authDomain: "briefready-963b9.firebaseapp.com",
  projectId: "briefready-963b9",
  storageBucket: "briefready-963b9.firebasestorage.app",
  messagingSenderId: "124707514948",
  appId: "1:124707514948:web:c1feb19e3bedead61eaa11",
});

export async function createLiveFirebaseAuthAdapter(config = FIREBASE_CONFIG) {
  const appSdkUrl = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`;
  const authSdkUrl = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-auth.js`;
  const [appSdk, authSdk] = await Promise.all([import(appSdkUrl), import(authSdkUrl)]);
  return initializeFirebaseAuthAdapter({
    config,
    initializeApp: appSdk.initializeApp,
    getAuth: authSdk.getAuth,
    api: {
      createUserWithEmailAndPassword: authSdk.createUserWithEmailAndPassword,
      signInWithEmailAndPassword: authSdk.signInWithEmailAndPassword,
      signOut: authSdk.signOut,
      onAuthStateChanged: authSdk.onAuthStateChanged,
    },
  });
}

export function createFirebaseAuthAdapter({ auth, api }) {
  if (!auth || !api) throw new Error("Firebase Auth and its modular SDK functions are required.");
  const { createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged } = api;
  if (![createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged].every((fn) => typeof fn === "function")) {
    throw new Error("The Firebase Auth adapter is missing required SDK functions.");
  }
  return {
    register: (email, password) => createUserWithEmailAndPassword(auth, email, password),
    login: (email, password) => signInWithEmailAndPassword(auth, email, password),
    logout: () => signOut(auth),
    restoreSession: async () => auth.currentUser ?? null,
    getIdToken: async (forceRefresh = false) => auth.currentUser?.getIdToken(forceRefresh) ?? null,
    onAuthStateChanged: (callback) => onAuthStateChanged(auth, callback),
  };
}

export function initializeFirebaseAuthAdapter({ config, initializeApp, getAuth, api }) {
  if (!config || typeof initializeApp !== "function" || typeof getAuth !== "function") {
    throw new Error("Provide the shared Firebase public web config and Firebase app/auth SDK functions.");
  }
  const app = initializeApp(config);
  return createFirebaseAuthAdapter({ auth: getAuth(app), api });
}

export function createUnconfiguredAuthAdapter(message = "Firebase Auth is not configured yet. Connect the shared BriefReady Firebase web config to continue.") {
  const missingConfig = async () => { throw new Error(message); };
  return {
    register: missingConfig,
    login: missingConfig,
    logout: async () => {},
    restoreSession: async () => null,
    getIdToken: async () => null,
  };
}

async function responseError(response) {
  try { return await (response.clone?.() ?? response).json(); } catch { return {}; }
}

export function createAuthenticatedFetch(fetchImpl, authAdapter, onUnauthorized = () => {}, onServiceUnavailable = () => {}) {
  return async (url, options = {}) => {
    const headers = new Headers(options.headers ?? {});
    const token = await authAdapter?.getIdToken?.();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    let response = await fetchImpl(url, { ...options, headers });
    if (response.status === 401) {
      const payload = await responseError(response);
      if (payload.code === "TOKEN_EXPIRED") {
        try {
          const refreshedToken = await authAdapter?.getIdToken?.(true);
          if (refreshedToken) {
            const retryHeaders = new Headers(options.headers ?? {});
            retryHeaders.set("Authorization", `Bearer ${refreshedToken}`);
            response = await fetchImpl(url, { ...options, headers: retryHeaders });
          }
        } catch {}
      }
      if (response.status === 401) await onUnauthorized(payload);
    }
    if (response.status === 503) {
      const payload = await responseError(response);
      if (payload.code === "AUTH_UNAVAILABLE") await onServiceUnavailable(payload);
    }
    return response;
  };
}

export function createAuthController({ documentRef, authAdapter, authenticatedFetch, storage, matchMedia = globalThis.matchMedia, onSessionChange = () => {} }) {
  if (!storage) {
    try { storage = globalThis.localStorage; } catch {}
  }
  const get = (selector) => documentRef.querySelector(selector);
  const gate = get("#auth-gate");
  const workspace = get("#workspace");
  const loginForm = get("#login-form");
  const registerForm = get("#register-form");
  const banner = get("#auth-banner");
  const emailLabel = get("#auth-user-email");
  const logoutButton = get("#logout-button");
  const themeButton = get("#theme-toggle");
  let user = null;
  let submitting = false;

  const showBanner = (message = "") => {
    banner.textContent = message;
    banner.hidden = !message;
  };
  const showForm = (name) => {
    loginForm.hidden = name !== "login";
    registerForm.hidden = name !== "register";
    get("#auth-heading").textContent = name === "login" ? "Log in" : "Create your account";
    showBanner("");
    get(name === "login" ? "#login-error" : "#register-error").textContent = "";
    get(name === "login" ? "#login-error" : "#register-error").hidden = true;
  };
  const applyUser = async (nextUser) => {
    const previous = user;
    user = nextUser ?? null;
    gate.hidden = Boolean(user);
    workspace.hidden = !user;
    emailLabel.hidden = !user;
    emailLabel.textContent = user?.email ?? "";
    logoutButton.hidden = !user;
    if ((previous?.uid ?? previous?.email ?? null) !== (user?.uid ?? user?.email ?? null)) await onSessionChange(previous, user);
  };
  const validate = (name) => {
    const isLogin = name === "login";
    const email = get(isLogin ? "#login-email" : "#register-email").value.trim();
    const password = get(isLogin ? "#login-password" : "#register-password").value;
    const confirmation = isLogin ? "" : get("#register-confirm-password").value;
    if (!email || !password || (!isLogin && !confirmation)) return { error: "Complete every field to continue." };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Enter a valid email address." };
    if (password.length < 8) return { error: "Your password must be at least 8 characters." };
    if (!isLogin && password !== confirmation) return { error: "The passwords do not match." };
    return { email, password };
  };
  const submit = async (name, event) => {
    event.preventDefault();
    if (submitting) return;
    const form = name === "login" ? loginForm : registerForm;
    const error = get(name === "login" ? "#login-error" : "#register-error");
    error.textContent = "";
    error.hidden = true;
    const values = validate(name);
    if (values.error) { error.textContent = values.error; error.hidden = false; return; }
    submitting = true;
    const button = get(name === "login" ? "#login-submit" : "#register-submit");
    button.disabled = true;
    button.textContent = name === "login" ? "Logging in…" : "Creating account…";
    try {
      const result = await authAdapter[name](values.email, values.password);
      await verifyAndApply(result?.user ?? result);
    } catch (failure) {
      showBanner(failure?.message || "Authentication failed. Check your details and try again.");
    } finally {
      submitting = false;
      button.disabled = false;
      button.textContent = name === "login" ? "Log in" : "Create account";
    }
  };

  loginForm.addEventListener("submit", (event) => { void submit("login", event); });
  registerForm.addEventListener("submit", (event) => { void submit("register", event); });
  get("#show-register").addEventListener("click", () => showForm("register"));
  get("#show-login").addEventListener("click", () => showForm("login"));
  logoutButton.addEventListener("click", async () => {
    logoutButton.disabled = true;
    try { await authAdapter.logout(); } catch (failure) { showBanner(failure.message || "Could not log out."); }
    await applyUser(null);
    showForm("login");
    logoutButton.disabled = false;
  });
  documentRef.querySelectorAll?.("[data-password-toggle]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = get(`#${button.dataset.passwordToggle}`);
      const visible = input.type === "password";
      input.type = visible ? "text" : "password";
      button.textContent = visible ? "Hide" : "Show";
      button.setAttribute("aria-label", visible ? "Hide password" : "Show password");
      button.setAttribute("aria-pressed", String(visible));
    });
  });
  get("#theme-toggle")?.addEventListener("click", () => {
    const next = documentRef.documentElement.dataset.theme === "dark" ? "light" : "dark";
    documentRef.documentElement.dataset.theme = next;
    try { storage?.setItem("briefready_theme", next); } catch {}
    themeButton.setAttribute("aria-pressed", String(next === "dark"));
    themeButton.setAttribute("aria-label", `Switch to ${next === "dark" ? "light" : "dark"} mode`);
    themeButton.textContent = next === "dark" ? "☀ Light mode" : "☾ Dark mode";
  });
  try {
    const savedTheme = storage?.getItem("briefready_theme");
    const theme = savedTheme === "light" || savedTheme === "dark" ? savedTheme : (matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    documentRef.documentElement.dataset.theme = theme;
    themeButton.setAttribute("aria-pressed", String(theme === "dark"));
    themeButton.setAttribute("aria-label", `Switch to ${theme === "dark" ? "light" : "dark"} mode`);
    themeButton.textContent = theme === "dark" ? "☀ Light mode" : "☾ Dark mode";
  } catch { documentRef.documentElement.dataset.theme = "light"; }

  const expireSession = async () => {
    try { await authAdapter.logout(); } catch {}
    await applyUser(null);
    showForm("login");
    showBanner("Your session expired. Log in again to continue.");
  };
  const verifyAndApply = async (candidate) => {
    if (!candidate || !authenticatedFetch) return applyUser(candidate);
    try {
      const response = await authenticatedFetch("/api/auth/me", { method: "GET" });
      if (response.status === 503) {
        showBanner("Authentication service is temporarily unavailable. Your session is still active; please try again shortly.");
        return applyUser(candidate);
      }
      if (!response.ok) return applyUser(null);
      const identity = await response.json();
      return applyUser({ ...candidate, uid: identity.uid, email: identity.email ?? null });
    } catch {
      showBanner("Could not verify your session right now. Please try again shortly.");
      return applyUser(candidate);
    }
  };
  const restoreAndVerifySession = async () => verifyAndApply(await authAdapter.restoreSession());
  const ready = Promise.resolve().then(restoreAndVerifySession).catch((failure) => {
    showBanner(failure?.message || "Could not restore your session. Please log in.");
    return applyUser(null);
  });
  const unsubscribe = authAdapter.onAuthStateChanged?.((nextUser) => { void applyUser(nextUser); });
  return {
    ready,
    expireSession,
    showServiceError: () => showBanner("Authentication service is temporarily unavailable. Your session is still active; please try again shortly."),
    getUser: () => user,
    destroy: () => unsubscribe?.(),
  };
}
