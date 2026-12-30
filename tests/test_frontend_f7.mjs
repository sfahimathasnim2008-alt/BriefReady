import assert from "node:assert/strict";
import test from "node:test";

import { createApiProjectsRepository, createApplicationAuthenticatedFetch, createSavedProjectsController } from "../frontend/app.js";
import { createShareDialog } from "../frontend/share-dialog.js";
import { createClientShare, setupClientTheme } from "../frontend/share.js";

const token = "A".repeat(43);
const active = { status: "active", expires_at: "2030-03-01T12:00:00Z" };
const inactive = { status: "inactive", expires_at: null };
const projectId = "a".repeat(32);

function documentFixture() {
  class Element {
    constructor() {
      this.hidden = false;
      this.disabled = false;
      this.dataset = {};
      this.listeners = new Map();
      this.children = [];
    }
    addEventListener(type, handler) { this.listeners.set(type, handler); }
    fire(type) { return this.listeners.get(type)?.({ target: this, preventDefault() {} }); }
    setAttribute(key, value) { this[key] = value; }
    replaceChildren() { this.children = []; }
    append(...children) { this.children.push(...children); }
    focus() { this.focused = true; }
    select() { this.selected = true; }
  }

  const nodes = new Map();
  return {
    documentElement: { dataset: {} },
    querySelector(id) {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id);
    },
    createElement: () => new Element(),
  };
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
}

test("Saved Projects opens the owner dialog and uses the authenticated REST adapter", async () => {
  const documentRef = documentFixture();
  const owner = {uid: "test-owner"};
  const session = {uid: owner.uid, user: owner, generation: 1, verified: true};
  const authAdapter = { getCurrentUser: () => owner, getIdToken: async () => "fixture" };
  const authController = { getSessionContext: () => session };
  const calls = [];
  const authenticatedFetch = createApplicationAuthenticatedFetch(async (path, options) => {
    calls.push([options.method, path, options.headers.get("Authorization")]);
    if (path === "/api/projects") {
      return Response.json({projects: [
        {id: projectId, project_title: "Project", created_at: active.expires_at, updated_at: active.expires_at},
      ]});
    }
    if (options.method === "POST") return Response.json({...active, token}, {status: 201});
    if (options.method === "DELETE") return Response.json({...active, status: "revoked"});
    return Response.json(inactive);
  }, authAdapter, () => authController);
  const repository = createApiProjectsRepository({authenticatedFetch, authAdapter, getAuthController: () => authController});
  const controller = createSavedProjectsController({
    documentRef, repository, analysisController: {}, authAdapter, getAuthController: () => authController,
  });
  Object.defineProperty(globalThis, "location", {value: {origin: "https://briefready.example"}, configurable: true});
  try {
    await controller.onSessionVerified();
    const get = id => documentRef.querySelector(id);
    const card = get("#saved-project-list").children[0];
    card.children[1].children.find(button => button.dataset.projectAction === "share").fire("click");
    await flush();
    assert.equal(get("#share-status").textContent, "Sharing is off.");
    get("#share-generate").fire("click");
    await flush();
    assert.equal(get("#share-link").value, `https://briefready.example/share#${token}`);
    assert.match(get("#share-status").textContent, /Expiration:/);
    get("#share-revoke").fire("click");
    await flush();
    assert.equal(get("#share-link").value, "");
    assert.equal(get("#share-status").textContent, "This link has been revoked.");
    const sharePath = `/api/projects/${projectId}/share`;
    assert.deepEqual(calls, [
      ["GET", "/api/projects", "Bearer fixture"], ["GET", sharePath, "Bearer fixture"],
      ["POST", sharePath, "Bearer fixture"], ["DELETE", sharePath, "Bearer fixture"],
    ]);
    controller.onSessionChange();
    assert.equal(get("#share-dialog").hidden, true);
    assert.equal(get("#saved-project-list").children.length, 0);
  } finally {
    delete globalThis.location;
  }
});

test("owner dialog locks duplicate generation, copies only the current link and clears it on close", async () => {
  const documentRef = documentFixture();
  const get = name => documentRef.querySelector(`#share-${name}`);
  const session = {};
  const copied = [];
  let release;
  let generations = 0;
  const ownerDialog = createShareDialog({
    documentRef,
    origin: () => "https://briefready.example",
    sessionIsCurrent: value => value === session,
    copyText: async text => copied.push(text),
    repository: {
      getShareStatus: async () => inactive,
      generateShare: async () => {
        generations++;
        return new Promise(resolve => { release = resolve; });
      },
    },
  });
  ownerDialog.open(projectId, session);
  await flush();
  get("generate").fire("click");
  get("generate").fire("click");
  get("dialog").fire("cancel");
  assert.equal(generations, 1);
  assert.equal(get("dialog").open, true);
  release({...active, token});
  await flush();
  await get("copy").fire("click");
  assert.deepEqual(copied, [`https://briefready.example/share#${token}`]);
  assert.match(get("status").textContent, /Link copied/);
  get("close").fire("click");
  assert.equal(get("link").value, "");
  assert.equal(get("dialog").hidden, true);
});

test("owner dialog drops an old account's delayed token and supports manual copy on clipboard failure", async () => {
  const documentRef = documentFixture();
  const get = name => documentRef.querySelector(`#share-${name}`);
  let session = { name: "first" };
  let release;
  const ownerDialog = createShareDialog({
    documentRef,
    origin: () => "https://briefready.example",
    sessionIsCurrent: value => value === session,
    copyText: async () => { throw new Error("blocked"); },
    repository: {
      getShareStatus: async () => inactive,
      generateShare: async initiating => initiating.name === "first"
        ? new Promise(resolve => { release = resolve; }) : {...active, token},
    },
  });
  ownerDialog.open(projectId, session);
  await flush();
  get("generate").fire("click");
  session = { name: "second" };
  ownerDialog.reset();
  ownerDialog.open(projectId, session);
  release({...active, token: "B".repeat(43)});
  await flush();
  assert.equal(get("link").value, "");
  get("generate").fire("click");
  await flush();
  await get("copy").fire("click");
  assert.equal(get("link").selected, true);
  assert.match(get("error").textContent, /copy the link manually/);
  ownerDialog.reset();
  assert.equal(get("link").value, "");
});

test("public page exchanges the fragment without authentication and renders text only", async () => {
  const documentRef = documentFixture();
  let release;
  const calls = [];
  const client = createClientShare({
    documentRef,
    readFragment: () => "#" + token,
    fetchImpl: (...args) => {
      calls.push(args);
      return new Promise(resolve => { release = resolve; });
    },
  });
  const load = client.load();
  assert.match(documentRef.querySelector("#client-status").textContent, /Loading/);
  assert.equal(calls[0][0], "/api/shared-projects/resolve");
  assert.equal(calls[0][1].method, "POST");
  assert.equal(calls[0][1].credentials, "omit");
  assert.deepEqual(calls[0][1].headers, {"Content-Type": "application/json"});
  assert.deepEqual(JSON.parse(calls[0][1].body), {token});
  const title = "<em>Bakery</em>";
  const question = "<script>Read this</script>";
  release(Response.json({project_title: title, questions: [question]}));
  await load;
  assert.equal(documentRef.querySelector("#client-title").textContent, title);
  assert.equal(documentRef.querySelector("#client-question-list").children[0].textContent, question);
  assert.equal(documentRef.querySelector("#client-status").hidden, true);
});

test("public page distinguishes empty, invalid, expired, revoked and retryable errors", async () => {
  const documentRef = documentFixture();
  let fragment = "#bad";
  let response;
  let requests = 0;
  const client = createClientShare({
    documentRef, readFragment: () => fragment, fetchImpl: async () => { requests++; return response; },
  });
  await client.load();
  assert.equal(requests, 0);
  assert.match(documentRef.querySelector("#client-status").textContent, /invalid/);
  fragment = "#" + token;
  for (const [status, code, message] of [
    [404, "SHARE_INVALID", /invalid/], [410, "SHARE_EXPIRED", /expired/], [410, "SHARE_REVOKED", /revoked/],
    [503, undefined, /try again/i],
  ]) {
    response = Response.json({code}, {status});
    await client.load();
    assert.match(documentRef.querySelector("#client-status").textContent, message);
    assert.equal(documentRef.querySelector("#client-retry").hidden, status !== 503);
    assert.equal(documentRef.querySelector("#client-questions").hidden, true);
  }
  response = Response.json({project_title: "Bakery", questions: []});
  documentRef.querySelector("#client-retry").fire("click");
  await flush();
  assert.match(documentRef.querySelector("#client-status").textContent, /No clarification questions/);
});

test("public page ignores slow responses from a previous fragment", async () => {
  const documentRef = documentFixture();
  let fragment = "#" + token;
  let release;
  const client = createClientShare({
    documentRef, readFragment: () => fragment,
    fetchImpl: () => new Promise(resolve => { release = resolve; }),
  });
  const pending = client.load();
  fragment = "#invalid";
  await client.load();
  release(Response.json({project_title: "Stale", questions: ["Private to the previous link"]}));
  await pending;
  assert.equal(documentRef.querySelector("#client-title").textContent, "Shared project");
  assert.equal(documentRef.querySelector("#client-question-list").children.length, 0);
});

test("client theme uses and updates the owner's existing preference key", () => {
  const documentRef = documentFixture();
  const storage = new Map();
  setupClientTheme(documentRef, () => ({
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
  }), true);
  assert.equal(documentRef.documentElement.dataset.theme, "dark");
  documentRef.querySelector("#theme-toggle").fire("click");
  assert.equal(documentRef.documentElement.dataset.theme, "light");
  assert.equal(storage.get("briefready_theme"), "light");
});
