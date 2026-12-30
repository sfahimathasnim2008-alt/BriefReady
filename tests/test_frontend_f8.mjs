import assert from "node:assert/strict";
import test from "node:test";

import { createApiProjectsRepository, createApplicationAuthenticatedFetch, createSavedProjectsController } from "../frontend/app.js";
import { createResponseReview } from "../frontend/response-review.js";
import { createClientShare } from "../frontend/share.js";

const key = char => char.repeat(64);
const token = "A".repeat(43);
const revision = key("a");
const questionId = key("b");
const manualId = key("c");
const responseId = key("d");
const projectId = "e".repeat(32);
const date = "2026-12-31T10:00:00.000000Z";

function dom() {
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.value = "";
      this.dataset = {};
      this.children = [];
      this.listeners = new Map();
    }
    addEventListener(type, handler) { this.listeners.set(type, handler); }
    setAttribute(name, value) { this[name] = value; }
    append(...children) { this.children.push(...children); }
    replaceChildren() { this.children = []; }
    fire(type) { this.listeners.get(type)?.({target: this, preventDefault() {}}); }
    focus() { this.focused = true; }
  }
  const elements = new Map();
  return {
    createElement: tag => new Element(tag),
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, new Element(selector));
      return elements.get(selector);
    },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function form() {
  return Response.json({
    project_title: "Bakery", revision,
    questions: [{ id: questionId, question: "<b>When?</b>" }, { id: manualId, question: "Who?" }],
  });
}

function ownerPage(answer = {}) {
  return {
    counts: {pending: 1, accepted: 0, rejected: 0},
    next_cursor: null,
    responses: [{id: responseId, created_at: date, answers: [{
      question_id: questionId, question: "When?", answer: "  Maybe Friday? <script>  ",
      requirements: [{id: "req-2", requirement: "Timeline"}], stale: false,
      status: "pending", changes: [], ...answer,
    }]}],
  };
}

test("public form requests only selected IDs, submits exact partial answers and prevents double clicks", async () => {
  const documentRef = dom();
  const get = selector => documentRef.querySelector(selector);
  const calls = [];
  let finish;
  const client = createClientShare({
    documentRef, enableResponses: true, readFragment: () => "#" + token,
    fetchImpl: async (path, options) => {
      calls.push({path, options});
      if (path.endsWith("/response-form")) return form();
      return new Promise(resolve => { finish = resolve; });
    },
  });
  await client.load();
  const [first, second] = get("#client-question-list").children;
  assert.equal(first.children[0].textContent, "<b>When?</b>");
  assert.equal(first.children[0].htmlFor, first.children[1].id);
  const answer = " \n Probably Friday   ";
  first.children[1].value = answer;
  second.children[1].value = "  ";
  const formElement = get("#client-response-form");
  formElement.fire("submit");
  formElement.fire("submit");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].path, "/api/shared-projects/responses");
  assert.equal(calls[1].options.credentials, "omit");
  assert.deepEqual(JSON.parse(calls[1].options.body), {token, revision, answers: [{question_id: questionId, answer}]});
  finish(Response.json({id: responseId, duplicate: false}, {status: 201}));
  await flush();
  assert.match(get("#client-response-feedback").textContent, /submitted for review/);
  assert.equal(first.children[1].disabled, true);
  assert.equal(get("#client-submit").disabled, false);
});

test("public form handles validation, lost requests, stale forms and retry deduplication", async () => {
  const documentRef = dom();
  const get = selector => documentRef.querySelector(selector);
  let result;
  let sends = 0;
  const client = createClientShare({
    documentRef, enableResponses: true, readFragment: () => "#" + token,
    fetchImpl: async path => {
      if (path.endsWith("/response-form")) return form();
      sends += 1;
      if (!result) throw new Error("offline");
      return result;
    },
  });
  await client.load();
  const submit = get("#client-response-form");
  const firstInput = () => get("#client-question-list").children[0].children[1];
  firstInput().value = "";
  submit.fire("submit");
  assert.equal(sends, 0);
  assert.match(get("#client-response-feedback").textContent, /Enter 1–50/);
  firstInput().value = "Friday";
  submit.fire("submit");
  await flush();
  assert.equal(firstInput().value, "Friday");
  assert.match(get("#client-response-feedback").textContent, /Try again/);
  result = Response.json({error: "Reload the form before submitting.", code: "RESPONSE_STALE"}, {status: 409});
  submit.fire("submit");
  await flush();
  assert.equal(get("#client-submit").disabled, true);
  assert.equal(firstInput().value, "Friday");
  await client.load();
  firstInput().value = "Friday";
  result = Response.json({id: responseId, duplicate: true});
  submit.fire("submit");
  await flush();
  assert.match(get("#client-response-feedback").textContent, /already submitted/);
});

test("public form discards a delayed submission result after changing links", async () => {
  const documentRef = dom();
  let fragment = "#" + token;
  let finish;
  const client = createClientShare({
    documentRef, enableResponses: true, readFragment: () => fragment,
    fetchImpl: async path => path.endsWith("/response-form") ? form() : new Promise(resolve => { finish = resolve; }),
  });
  await client.load();
  documentRef.querySelector("#client-question-list").children[0].children[1].value = "Friday";
  documentRef.querySelector("#client-response-form").fire("submit");
  fragment = "#invalid";
  await client.load();
  finish(Response.json({id: responseId, duplicate: false}, {status: 201}));
  await flush();
  assert.match(documentRef.querySelector("#client-status").textContent, /invalid/);
  assert.equal(documentRef.querySelector("#client-response-feedback").textContent, "");
  assert.deepEqual(documentRef.querySelector("#client-question-list").children, []);
});

test("owner review displays exact text, submits edited proposal, and refreshes counts", async () => {
  const documentRef = dom();
  const get = selector => documentRef.querySelector(selector);
  const calls = [];
  let page = ownerPage();
  const session = {};
  const dialogs = createResponseReview({
    documentRef, sessionIsCurrent: value => value === session,
    onProjectChanged: (...args) => calls.push(args),
    repository: {
      listClientResponses: async () => page,
      decideClientAnswer: async (...args) => {
        calls.push(args);
        page = ownerPage({status: "accepted", changes: args.at(-1).changes});
        page.counts = {pending: 0, accepted: 1, rejected: 0};
        return {status: "accepted", counts: page.counts, project_updated_at: date};
      },
    },
  });
  dialogs.open(projectId, session);
  await flush();
  const card = get("#response-review-list").children[0].children[1];
  assert.equal(card.children[2].textContent, "  Maybe Friday? <script>  ");
  const proposed = card.children.find(node => node.tag === "label").children[0];
  proposed.value = "Confirm the planned launch Friday.";
  const accept = card.children.at(-1).children[0];
  accept.fire("click");
  accept.fire("click");
  await flush();
  assert.deepEqual(calls, [
    [session, projectId, responseId, questionId, {
      decision: "accepted", changes: [{requirement_id: "req-2", requirement: "Confirm the planned launch Friday."}],
    }],
    [projectId, date],
  ]);
  assert.match(get("#response-review-counts").textContent, /0 pending · 1 accepted/);
  assert.match(get("#response-review-status").textContent, /saved to the project brief/);
});

test("owner can reject a stale answer and an account switch discards pending review data", async () => {
  const documentRef = dom();
  const get = selector => documentRef.querySelector(selector);
  let session = {};
  let finish;
  const decisions = [];
  const dialogs = createResponseReview({
    documentRef, sessionIsCurrent: value => value === session, onProjectChanged: () => assert.fail(),
    repository: {
      listClientResponses: async () => ownerPage({stale: true}),
      decideClientAnswer: async (...args) => {
        decisions.push(args.at(-1));
        return new Promise(resolve => { finish = resolve; });
      },
    },
  });
  dialogs.open(projectId, session);
  await flush();
  const [accept, reject] = get("#response-review-list").children[0].children[1].children.at(-1).children;
  assert.equal(accept.disabled, true);
  accept.fire("click");
  reject.fire("click");
  assert.deepEqual(decisions, [{decision: "rejected", changes: []}]);
  assert.equal(get("#response-review-close").disabled, true);
  session = {};
  dialogs.reset();
  finish({status: "rejected", counts: {pending: 0, accepted: 0, rejected: 1}});
  await flush();
  assert.equal(get("#response-review-dialog").hidden, true);
  assert.deepEqual(get("#response-review-list").children, []);
});

test("production owner adapter authenticates list and decisions and rejects changed sessions", async () => {
  const owner = {uid: "owner"};
  const session = {uid: owner.uid, user: owner, sessionGeneration: 1};
  let live = owner;
  let pause;
  const calls = [];
  const authAdapter = {getCurrentUser: () => live, getIdToken: async () => "fixture"};
  const getAuthController = () => ({getSessionContext: () => ({...session, generation: 1, verified: true})});
  const authenticatedFetch = createApplicationAuthenticatedFetch(async (path, options) => {
    calls.push([path, options.method, options.headers.get("Authorization"), options.body]);
    if (options.method === "GET") return Response.json(ownerPage());
    return {status: 200, json: () => new Promise(resolve => { pause = resolve; })};
  }, authAdapter, getAuthController);
  const repository = createApiProjectsRepository({authenticatedFetch, authAdapter, getAuthController});
  repository.activateSession(session);
  assert.equal((await repository.listClientResponses(session, projectId, responseId)).counts.pending, 1);
  const body = {decision: "rejected", changes: []};
  const pending = repository.decideClientAnswer(session, projectId, responseId, questionId, body);
  await flush();
  live = {uid: "different"};
  pause({status: "rejected"});
  await assert.rejects(pending, /authentication session changed/i);
  assert.deepEqual(calls, [
    [`/api/projects/${projectId}/responses?after=${responseId}`, "GET", "Bearer fixture", undefined],
    [`/api/projects/${projectId}/responses/${responseId}/answers/${questionId}`, "PUT", "Bearer fixture", JSON.stringify(body)],
  ]);
});

for (const dirty of [false, true]) {
  test(`approved changes refresh the saved brief and ${dirty ? "preserve a dirty editor" : "refresh a clean editor"}`, async () => {
    const documentRef = dom();
    const get = id => documentRef.querySelector(id);
    const user = {uid: "owner"};
    const authAdapter = {getCurrentUser: () => user};
    const getAuthController = () => ({getSessionContext: () => ({uid: user.uid, user, generation: 1, verified: true})});
    let editor;
    const analysisController = {
      getProjectState: () => editor,
      restoreProjectState(state) { editor = structuredClone(state); },
    };
    let page = ownerPage();
    let project = {id: projectId, title: "Bakery", created_at: date, updated_at: date, state: {draft: "Before"}};
    const repository = {
      activateSession() {},
      list: async () => [project],
      get: async () => project,
      listClientResponses: async () => page,
      async decideClientAnswer() {
        project = {...project, updated_at: "2026-12-31T10:01:00.000000Z", state: {draft: "After"}};
        page = ownerPage({status: "accepted"});
        return {status: "accepted", counts: page.counts, project_updated_at: project.updated_at};
      },
    };
    const controller = createSavedProjectsController({documentRef, repository, analysisController,
      authAdapter, getAuthController});
    await controller.onSessionVerified();
    const action = key => get("#saved-project-list").children[0].children[1].children
      .find(button => button.dataset.projectAction === key);
    action("open").fire("click");
    await flush();
    assert.equal(editor.draft, "Before");
    if (dirty) editor.draft = "Unsaved owner text";
    action("responses").fire("click");
    await flush();
    get("#response-review-list").children[0].children[1].children.at(-1).children[0].fire("click");
    await flush();
    assert.equal(editor.draft, dirty ? "Unsaved owner text" : "After");
    assert.match(get("#saved-projects-status").textContent, dirty ? /Reopen/ : /includes the approved changes/);
  });
}
