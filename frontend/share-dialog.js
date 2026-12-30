// The raw link is held only by the currently open owner dialog.
export function createShareDialog({ documentRef, repository, sessionIsCurrent,
  origin = () => globalThis.location.origin,
  copyText = text => globalThis.navigator.clipboard.writeText(text) }) {
  const get = name => documentRef.querySelector(`#share-${name}`);
  const dialog = get("dialog");
  if (!dialog) return null;
  const status = get("status");
  const error = get("error");
  const link = get("link");
  const generate = get("generate");
  const copy = get("copy");
  const revoke = get("revoke");
  const closeButton = get("close");
  let current = null;

  function isCurrent(entry) {
    return entry && current === entry && sessionIsCurrent(entry.session);
  }

  function render(entry) {
    const state = entry.share?.status;
    const expiry = entry.share?.expires_at;
    const messages = {
      inactive: "Sharing is off.",
      active: "Anyone with the link can view the selected questions.",
      expired: "This link has expired.",
      revoked: "This link has been revoked.",
    };
    status.textContent = (entry.pendingMessage || messages[state] || "Sharing status is unavailable.")
      + (expiry && (state === "active" || state === "expired") ? ` Expiration: ${new Date(expiry).toLocaleString()}.` : "");
    generate.textContent = state === "active" ? "Replace Link" : "Generate Share Link";
    generate.disabled = entry.busy || !state;
    revoke.hidden = state !== "active";
    revoke.disabled = entry.busy;
    link.value = entry.url;
    link.hidden = !entry.url;
    copy.hidden = !entry.url;
    copy.disabled = entry.busy;
    closeButton.disabled = entry.busy && entry.mutating;
  }

  function reset(restoreFocus = false) {
    const previous = current;
    current = null;
    link.value = "";
    link.hidden = true;
    copy.hidden = true;
    revoke.hidden = true;
    status.textContent = "";
    error.textContent = "";
    error.hidden = true;
    if (dialog.open && typeof dialog.close === "function") dialog.close();
    dialog.open = false;
    dialog.hidden = true;
    if (restoreFocus) previous?.trigger?.focus();
  }

  async function load(entry, operation, pendingMessage) {
    if (!isCurrent(entry) || entry.busy) return;
    entry.busy = true;
    entry.mutating = operation !== "getShareStatus";
    entry.pendingMessage = pendingMessage;
    if (entry.mutating) entry.url = "";
    error.hidden = true;
    render(entry);
    try {
      const result = await repository[operation](entry.session, entry.projectId);
      if (!isCurrent(entry)) return;
      entry.share = result;
      entry.url = result.token ? new URL(`/share#${result.token}`, origin()).href : "";
    } catch (failure) {
      if (!isCurrent(entry)) return;
      error.textContent = failure?.message || "Sharing could not be updated. Try again.";
      error.hidden = false;
    } finally {
      if (isCurrent(entry)) {
        entry.busy = false;
        entry.pendingMessage = "";
        render(entry);
      }
    }
  }

  function dismiss() {
    if (!closeButton.disabled) reset(true);
  }
  closeButton.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
  dialog.addEventListener("click", event => { if (event.target === dialog) dismiss(); });
  generate.addEventListener("click", () => {
    if (!generate.disabled) void load(current, "generateShare", "Generating link…");
  });
  revoke.addEventListener("click", () => {
    if (!revoke.disabled && current?.share?.status === "active") {
      void load(current, "revokeShare", "Revoking link…");
    }
  });
  copy.addEventListener("click", async () => {
    const entry = current;
    const url = entry?.url;
    if (!isCurrent(entry) || entry.busy || !url) return;
    error.hidden = true;
    try {
      await copyText(url);
      if (isCurrent(entry) && entry.url === url && !entry.busy) {
        render(entry);
        status.textContent += " Link copied.";
      }
    } catch {
      if (!isCurrent(entry) || entry.url !== url || entry.busy) return;
      error.textContent = "Clipboard unavailable. Select and copy the link manually.";
      error.hidden = false;
      link.focus();
      link.select();
    }
  });

  return {
    reset,
    open(projectId, session, trigger) {
      if (current || !sessionIsCurrent(session)) return;
      const entry = { projectId, session, trigger, url: "", share: null, busy: false };
      current = entry;
      dialog.hidden = false;
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.open = true;
      void load(entry, "getShareStatus", "Loading sharing status…");
    },
  };
}
