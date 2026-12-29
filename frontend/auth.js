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
    logout: (ownerUser = null) => ownerUser && auth.currentUser !== ownerUser ? Promise.resolve(false) : signOut(auth),
    restoreSession: async () => auth.currentUser ?? null,
    getIdToken: async (forceRefresh = false, ownerUser = null) => ownerUser?.getIdToken(forceRefresh) ?? null,
    getCurrentUser: () => auth.currentUser ?? null,
    onAuthStateChanged: (callback) => onAuthStateChanged(auth, callback),
    waitForInitialAuthState: () => new Promise((resolve) => {
      let unsubscribe = () => {};
      let settled = false;
      const stop = onAuthStateChanged(auth, (user) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        resolve(user);
      });
      unsubscribe = stop;
      if (settled) unsubscribe();
    }),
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

export class AuthError extends Error {
  constructor(status, code, message) {
    super(message || "Authentication request failed.");
    this.name = "AuthError";
    this.status = status;
    this.code = code || "AUTH_ERROR";
  }
}

export class StaleAuthRequestError extends Error {
  constructor() { super("The authentication session changed while this request was pending."); this.name = "StaleAuthRequestError"; }
}

export function createAuthenticatedFetch(fetchImpl, authAdapter, onUnauthorized = () => {}, onServiceUnavailable = () => {}, getSessionContext = null, requireSessionContext = false) {
  const activeControllers = new Set();
  const hasCurrentUserGetter = typeof authAdapter?.getCurrentUser === "function";
  const readCurrentUser = () => {
    try { return hasCurrentUserGetter ? authAdapter.getCurrentUser() ?? null : null; } catch { return null; }
  };
  const contextIsCurrent = (started, initiatingUser) => {
    if (!started) return !requireSessionContext;
    const current = getSessionContext?.();
    const firebaseUser = readCurrentUser();
    return current?.generation === started.generation
      && current?.uid === started.uid
      && (!hasCurrentUserGetter || (firebaseUser === initiatingUser && firebaseUser?.uid === started.uid));
  };
  const authenticatedFetch = async (url, options = {}) => {
    const started = getSessionContext?.() ?? null;
    const initiatingUser = readCurrentUser();
    if (requireSessionContext && (!started?.uid || !hasCurrentUserGetter || !initiatingUser || initiatingUser.uid !== started.uid)) {
      throw new AuthError(401, "UNAUTHORIZED", "A verified account session is required for this request.");
    }
    const controller = new AbortController();
    const externalSignal = options.signal;
    const abortFromCaller = () => controller.abort();
    if (externalSignal?.aborted) controller.abort();
    else externalSignal?.addEventListener("abort", abortFromCaller, { once: true });
    activeControllers.add(controller);
    const request = (token) => {
      const headers = new Headers(options.headers ?? {});
      if (token) headers.set("Authorization", `Bearer ${token}`);
      return fetchImpl(url, { ...options, headers, signal: controller.signal });
    };
    const assertCurrentSession = () => {
      if (!contextIsCurrent(started, initiatingUser)) {
        controller.abort();
        throw new StaleAuthRequestError();
      }
    };
    const dispatch = async (token) => {
      assertCurrentSession();
      try {
        const response = await request(token);
        assertCurrentSession();
        return response;
      } catch (failure) {
        assertCurrentSession();
        throw failure;
      }
    };
    try {
      let token;
      assertCurrentSession();
      try { token = await authAdapter?.getIdToken?.(false, initiatingUser); } catch (failure) {
        assertCurrentSession();
        throw new AuthError(0, "TOKEN_ACQUISITION_UNAVAILABLE", failure?.message || "Your sign-in token is temporarily unavailable. Please retry.");
      }
      assertCurrentSession();
      if (requireSessionContext && !token) {
        const failure = new AuthError(401, "UNAUTHORIZED", "A valid sign-in token is required for this request.");
        await onUnauthorized(failure, started);
        assertCurrentSession();
        throw failure;
      }
      let response = await dispatch(token);
      if (response.status === 401) {
        const payload = await responseError(response);
        assertCurrentSession();
        if (payload.code === "TOKEN_EXPIRED") {
          let refreshedToken;
          assertCurrentSession();
          try { refreshedToken = await authAdapter?.getIdToken?.(true, initiatingUser); } catch (failure) {
            assertCurrentSession();
            throw new AuthError(0, "TOKEN_ACQUISITION_UNAVAILABLE", failure?.message || "Your sign-in token is temporarily unavailable. Please retry.");
          }
          assertCurrentSession();
          if (!refreshedToken) {
            await onUnauthorized(new AuthError(401, "UNAUTHORIZED", "Your session expired. Log in again."), started);
            assertCurrentSession();
            throw new AuthError(401, "UNAUTHORIZED", "Your session expired. Log in again.");
          }
          response = await dispatch(refreshedToken);
        }
        if (response.status === 401) {
          const finalPayload = await responseError(response);
          assertCurrentSession();
          const authFailure = new AuthError(401, finalPayload.code || payload.code || "UNAUTHORIZED", finalPayload.error);
          await onUnauthorized(authFailure, started);
          assertCurrentSession();
          throw authFailure;
        }
      }
      if (response.status === 503) {
        const payload = await responseError(response);
        assertCurrentSession();
        if (payload.code === "AUTH_UNAVAILABLE") {
          const authFailure = new AuthError(503, payload.code, payload.error);
          await onServiceUnavailable(authFailure, started);
          assertCurrentSession();
          throw authFailure;
        }
      }
      return response;
    } finally {
      externalSignal?.removeEventListener("abort", abortFromCaller);
      activeControllers.delete(controller);
    }
  };
  authenticatedFetch.invalidateSession = () => {
    for (const controller of activeControllers) controller.abort();
    activeControllers.clear();
  };
  return authenticatedFetch;
}

export function createAuthController({ documentRef, authAdapter, authenticatedFetch, storage, matchMedia = globalThis.matchMedia, onSessionChange = () => {}, onSessionCandidate = () => {}, onSessionVerified = () => {} }) {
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
  const retryButton = get("#auth-retry-button");
  let user = null;
  let candidateUser = null;
  let sessionGeneration = 0;
  let verificationPromise = null;
  let verifyingUid = null;
  let unsubscribe = null;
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
  const clearPasswordFields = () => {
    for (const selector of ["#login-password", "#register-password", "#register-confirm-password"]) {
      const input = get(selector);
      input.value = "";
      input.type = "password";
    }
    documentRef.querySelectorAll?.("[data-password-toggle]").forEach((button) => {
      button.textContent = "Show";
      button.setAttribute("aria-label", "Show password");
      button.setAttribute("aria-pressed", "false");
    });
  };
  const applyVerifiedUser = async (nextUser) => {
    const previous = user;
    user = nextUser ?? null;
    gate.hidden = Boolean(user);
    workspace.hidden = !user;
    emailLabel.hidden = !user;
    emailLabel.textContent = user?.email ?? "";
    logoutButton.hidden = !user;
    logoutButton.disabled = false;
    retryButton.hidden = true;
    showBanner("");
    const workspaceNotice = get("#workspace-auth-notice");
    if (workspaceNotice) { workspaceNotice.textContent = ""; workspaceNotice.hidden = true; }
    if ((previous?.uid ?? previous?.email ?? null) !== (user?.uid ?? user?.email ?? null)) await onSessionChange(previous, user);
  };
  const getSessionContext = () => ({
    generation: sessionGeneration,
    uid: candidateUser?.uid ?? user?.uid ?? null,
    user: candidateUser ?? null,
    verified: Boolean(user && candidateUser?.uid === user.uid),
  });
  const hasCurrentUserGetter = typeof authAdapter.getCurrentUser === "function";
  const readFirebaseUser = () => {
    try { return hasCurrentUserGetter ? authAdapter.getCurrentUser() ?? null : null; } catch { return null; }
  };
  const contextIsCurrent = (context) => Boolean(context
    && context.generation === sessionGeneration
    && context.uid === (candidateUser?.uid ?? user?.uid ?? null));
  const firebaseUserOwnsContext = (context, ownerUser) => !hasCurrentUserGetter
    || Boolean(ownerUser && ownerUser.uid === context?.uid && (!candidateUser || candidateUser === ownerUser));
  const signOutStillOwned = (context, ownerUser) => {
    if (contextIsCurrent(context)) {
      if (!hasCurrentUserGetter) return true;
      const current = readFirebaseUser();
      return current === ownerUser || current === null;
    }
    return !candidateUser && !user && (!hasCurrentUserGetter || readFirebaseUser() === null);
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
    const submitGeneration = sessionGeneration;
    button.textContent = name === "login" ? "Logging in…" : "Creating account…";
    try {
      const result = await authAdapter[name](values.email, values.password);
      const resultUser = result?.user ?? result;
      if (hasCurrentUserGetter && readFirebaseUser() !== resultUser) return;
      await verifyAndApply(resultUser);
    } catch (failure) {
      if (sessionGeneration === submitGeneration) showBanner(failure?.message || "Authentication failed. Check your details and try again.");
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
    const context = getSessionContext();
    const ownerUser = readFirebaseUser();
    if (!contextIsCurrent(context) || !firebaseUserOwnsContext(context, ownerUser)) return;
    logoutButton.disabled = true;
    try { await authAdapter.logout(ownerUser); } catch (failure) {
      if (signOutStillOwned(context, ownerUser)) showBanner(failure.message || "Could not log out.");
    }
    if (!signOutStillOwned(context, ownerUser)) return;
    const clearing = verifyAndApply(null);
    const clearingGeneration = sessionGeneration;
    await clearing;
    if (sessionGeneration === clearingGeneration && !candidateUser && !user) showForm("login");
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

  const verifyAndApply = async (nextCandidate) => {
    const nextUid = nextCandidate?.uid ?? null;
    const currentUid = candidateUser?.uid ?? user?.uid ?? null;
    const currentCandidate = candidateUser ?? user;
    const sameCandidate = nextUid === currentUid && (!nextUid || nextCandidate === currentCandidate);
    if (nextUid && sameCandidate && (verificationPromise || verifyingUid === nextUid)) return verificationPromise;
    if (!sameCandidate) {
      const previous = candidateUser ?? user;
      sessionGeneration += 1;
      authenticatedFetch?.invalidateSession?.();
      verificationPromise = null;
      verifyingUid = nextUid;
      candidateUser = nextCandidate ?? null;
      user = null;
      gate.hidden = false;
      workspace.hidden = true;
      emailLabel.textContent = "";
      emailLabel.hidden = true;
      logoutButton.hidden = true;
      retryButton.hidden = true;
      clearPasswordFields();
      const transitionGeneration = sessionGeneration;
      const transitionCandidate = candidateUser;
      await onSessionChange(previous, candidateUser);
      if (transitionGeneration !== sessionGeneration || transitionCandidate !== candidateUser) return;
    } else if (!nextUid) {
      candidateUser = null;
      user = null;
      verifyingUid = null;
      gate.hidden = false;
      workspace.hidden = true;
      emailLabel.textContent = "";
      emailLabel.hidden = true;
      logoutButton.hidden = true;
      retryButton.hidden = true;
      onSessionCandidate(null);
      return;
    }
    if (!candidateUser) return;
    onSessionCandidate(candidateUser);
    if (!authenticatedFetch) return applyVerifiedUser(candidateUser);
    const candidate = candidateUser;
    const uid = candidate.uid;
    const generation = sessionGeneration;
    const firebaseUser = readFirebaseUser();
    const identityIsCurrent = () => generation === sessionGeneration
      && candidateUser === candidate
      && candidateUser?.uid === uid
      && (!hasCurrentUserGetter || (firebaseUser === candidate && firebaseUser?.uid === uid && readFirebaseUser() === firebaseUser));
    if (!identityIsCurrent()) return;
    verifyingUid = uid;
    const pending = (async () => {
      try {
        const response = await authenticatedFetch("/api/auth/me", { method: "GET" });
        if (!identityIsCurrent()) return;
        if (!response.ok) throw new AuthError(response.status, "IDENTITY_VERIFICATION_FAILED", "Could not verify this account.");
        const identity = await response.json();
        if (!identityIsCurrent()) return;
        if (identity?.uid !== uid) throw new AuthError(401, "UNAUTHORIZED", "The verified account did not match the signed-in account.");
        await applyVerifiedUser({ ...candidate, uid, email: identity.email ?? null });
        if (!identityIsCurrent() || user?.uid !== uid) return;
        await onSessionVerified(user);
      } catch (failure) {
        if (!identityIsCurrent()) return;
        if (failure instanceof StaleAuthRequestError) return;
        if (failure instanceof AuthError && failure.status === 401) {
          const clearing = verifyAndApply(null);
          const clearingGeneration = sessionGeneration;
          await clearing;
          if (sessionGeneration !== clearingGeneration || candidateUser || user) return;
          showForm("login");
          showBanner("Your session expired. Log in again to continue.");
          return;
        }
        showBanner(failure instanceof AuthError && failure.code === "AUTH_UNAVAILABLE"
          ? "Authentication service is temporarily unavailable. Your session is still active; retry verification shortly."
          : "Could not verify your session right now. Check your connection and retry.");
        retryButton.hidden = false;
      }
    })();
    verificationPromise = pending;
    try { await pending; } finally {
      if (verificationPromise === pending) verificationPromise = null;
      if (generation === sessionGeneration && verifyingUid === uid) verifyingUid = null;
    }
  };
  const expireSession = async (failure = null, startedContext = null) => {
    const context = startedContext ?? getSessionContext();
    const ownerUser = readFirebaseUser();
    if (!contextIsCurrent(context) || !firebaseUserOwnsContext(context, ownerUser)) return;
    try { await authAdapter.logout(ownerUser); } catch {}
    if (!signOutStillOwned(context, ownerUser)) return;
    const clearing = verifyAndApply(null);
    const clearingGeneration = sessionGeneration;
    await clearing;
    if (sessionGeneration !== clearingGeneration || candidateUser || user) return;
    showForm("login");
    showBanner(failure?.message || "Your session expired. Log in again to continue.");
  };
  retryButton.addEventListener("click", () => { retryButton.disabled = true; void verifyAndApply(candidateUser).finally(() => { retryButton.disabled = false; }); });
  get("#login-submit").disabled = false;
  get("#register-submit").disabled = false;
  const ready = Promise.resolve().then(async () => {
    const initialUser = authAdapter.waitForInitialAuthState
      ? await authAdapter.waitForInitialAuthState()
      : await authAdapter.restoreSession();
    unsubscribe = authAdapter.onAuthStateChanged?.((nextUser) => {
      const firebaseUser = readFirebaseUser();
      if (hasCurrentUserGetter && firebaseUser !== (nextUser ?? null)) return;
      const currentCandidate = candidateUser ?? user;
      if ((nextUser?.uid ?? null) !== (currentCandidate?.uid ?? null) || (nextUser ?? null) !== (currentCandidate ?? null)) void verifyAndApply(nextUser);
    });
    await verifyAndApply(hasCurrentUserGetter ? readFirebaseUser() : initialUser);
  }).catch((failure) => {
    showBanner(failure?.message || "Could not restore your session. Please log in.");
    retryButton.hidden = false;
  });
  return {
    ready,
    expireSession,
    showServiceError: () => {
      const notice = get("#workspace-auth-notice");
      notice.textContent = "Authentication service is temporarily unavailable. Your session is still active; please retry shortly.";
      notice.hidden = false;
    },
    getSessionContext,
    getUser: () => user,
    destroy: () => unsubscribe?.(),
  };
}
