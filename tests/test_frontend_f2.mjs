import test from "node:test";
import assert from "node:assert/strict";
import { createAnalysisController, MODEL_ID } from "../frontend/app.js";

class Element {
  constructor() {
    this.value = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
  }

  addEventListener(name, callback) {
    this.listeners.set(name, callback);
  }

  append(child) { this.children.push(child); }
  replaceChildren() { this.children = []; }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  querySelector() { return new Element(); }
}

function makeDocument() {
  const elements = new Map();
  const selectors = [
    "#request-form", "#controls", "#message", "#count", "#original", "#error", "#loading",
    "#loading-progress", "#analysis", "#clear-button", "#analysis-note", "#analysis-mode",
    "#project-type", "#confirmed-list", '[data-empty="confirmed"]', "#confirmed-count", "#confirmed-label",
    "#unclear-list", '[data-empty="unclear"]', "#unclear-count", "#unclear-label",
    "#missing-list", '[data-empty="missing"]', "#missing-count", "#missing-label",
  ];
  for (const selector of selectors) elements.set(selector, new Element());
  const documentRef = {
    body: new Element(),
    activeElement: null,
    querySelector: (selector) => elements.get(selector) ?? null,
    createElement: () => new Element(),
  };
  documentRef.activeElement = documentRef.body;
  for (const element of elements.values()) element.ownerDocument = documentRef;
  elements.get("#request-form").querySelector = () => {
    const button = new Element();
    button.ownerDocument = documentRef;
    return button;
  };
  return { documentRef, elements };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const validRaw = JSON.stringify({ project_type: "Website", confirmed: [], unclear: [], missing: [] });
const analysisConfig = {
  model_id: MODEL_ID,
  system_prompt: "Analyze the client request and return JSON.",
  json_schema: { type: "object" },
};

function fallbackBody(requestText) {
  return { original_text: requestText, analysis_mode: "fallback", project_type: "Website", confirmed: [], unclear: [], missing: [] };
}

function makeHarness({ fetchImpl, createEngine, timeoutOverrides, safeInputTokens, systemPrompt } = {}) {
  const { documentRef, elements } = makeDocument();
  const fetchCalls = [];
  const defaultFetch = async (url, options = {}) => {
    fetchCalls.push({ url, options });
    if (url === "/api/analysis-config") {
      return response(200, { ...analysisConfig, system_prompt: systemPrompt ?? analysisConfig.system_prompt });
    }
    if (url === "/api/validate-analysis") {
      const payload = JSON.parse(options.body);
      return response(200, { ...payload.analysis, original_text: payload.request_text, analysis_mode: "ai" });
    }
    if (url === "/api/fallback-analysis") {
      const payload = JSON.parse(options.body);
      return response(200, fallbackBody(payload.request_text));
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  let engineCreates = 0;
  const engine = createEngine?.() ?? {
    chat: { completions: { create: async () => ({ choices: [{ message: { content: validRaw } }] }) } },
    interruptGenerate() {},
  };
  const controller = createAnalysisController({
    documentRef,
    fetchImpl: fetchImpl ?? defaultFetch,
    getGpu: () => ({ requestAdapter: async () => ({}) }),
    loadWebLLM: async () => ({ CreateMLCEngine: async () => { engineCreates += 1; return engine; } }),
    timeoutOverrides: { config: 100, model: 25, generation: 25, validation: 100, fallback: 100, ...timeoutOverrides },
    safeInputTokens,
  });
  return {
    controller,
    elements,
    fetchCalls,
    getEngineCreates: () => engineCreates,
  };
}

async function waitFor(predicate, message = "condition was not reached") {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail(message);
}

test("Clear unlocks immediately and ignores late results after a new request", async () => {
  const firstGeneration = deferred();
  let calls = 0;
  let interrupts = 0;
  const harness = makeHarness({
    createEngine: () => ({
      interruptGenerate() { interrupts += 1; },
      chat: { completions: { create: () => (++calls === 1 ? firstGeneration.promise : Promise.resolve({ choices: [{ message: { content: validRaw } }] })) } },
    }),
  });

  const stale = harness.controller.submit("old request");
  await waitFor(() => calls === 1);
  assert.equal(harness.elements.get("#controls").disabled, true);
  harness.controller.clear();
  assert.equal(harness.elements.get("#controls").disabled, false);
  assert.equal(harness.elements.get("#loading").textContent, "");
  assert.equal(harness.elements.get("#loading-progress").hidden, true);
  assert.equal(harness.elements.get("#analysis").hidden, true);
  assert.equal(interrupts, 1);

  await harness.controller.submit("new request");
  assert.equal(harness.elements.get("#original").textContent, "new request");
  firstGeneration.resolve({ choices: [{ message: { content: JSON.stringify({ project_type: "Old", confirmed: [], unclear: [], missing: [] }) } }] });
  await stale;
  assert.equal(harness.elements.get("#original").textContent, "new request");
});

test("timed-out initialization detaches and a later request can initialize again", async () => {
  const lateInit = deferred();
  let creates = 0;
  const workingEngine = {
    chat: { completions: { create: async () => ({ choices: [{ message: { content: validRaw } }] }) } },
  };
  const { documentRef } = makeDocument();
  let createCalls = 0;
  const ctl = createAnalysisController({
    documentRef,
    fetchImpl: async (url, options = {}) => {
      if (url === "/api/analysis-config") return response(200, analysisConfig);
      if (url === "/api/validate-analysis") {
        const req = JSON.parse(options.body);
        return response(200, { ...JSON.parse(validRaw), original_text: req.request_text, analysis_mode: "ai" });
      }
      return response(200, fallbackBody(JSON.parse(options.body).request_text));
    },
    getGpu: () => ({ requestAdapter: async () => ({}) }),
    loadWebLLM: async () => ({ CreateMLCEngine: () => (++createCalls === 1 ? lateInit.promise : workingEngine) }),
    timeoutOverrides: { config: 100, model: 8, generation: 100, validation: 100, fallback: 100 },
  });
  await ctl.submit("first");
  assert.equal(documentRef.querySelector("#analysis-mode").textContent, "Rule-based fallback analysis");
  await ctl.submit("second");
  assert.equal(documentRef.querySelector("#analysis-mode").textContent, "AI analysis");
  assert.equal(createCalls, 2);
  let unloaded = false;
  lateInit.resolve({ unload() { unloaded = true; } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(unloaded, true);
});

test("generation timeout interrupts and fallback does not prevent healthy engine reuse", async () => {
  const stalledGeneration = deferred();
  let calls = 0;
  let interrupted = 0;
  const harness = makeHarness({
    timeoutOverrides: { generation: 8 },
    createEngine: () => ({
      interruptGenerate() { interrupted += 1; },
      chat: { completions: { create: () => (++calls === 1 ? stalledGeneration.promise : Promise.resolve({ choices: [{ message: { content: validRaw } }] })) } },
    }),
  });
  await harness.controller.submit("first");
  assert.equal(harness.elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
  await harness.controller.submit("second");
  assert.equal(harness.elements.get("#analysis-mode").textContent, "AI analysis");
  assert.equal(calls, 2);
  assert.equal(harness.getEngineCreates(), 1);
  assert.ok(interrupted >= 1);
  stalledGeneration.resolve({ choices: [{ message: { content: validRaw } }] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(harness.elements.get("#original").textContent, "second");
});

test("malformed JSON gets one corrective retry", async () => {
  const prompts = [];
  let calls = 0;
  const harness = makeHarness({
    createEngine: () => ({ chat: { completions: { create: async ({ messages }) => {
      prompts.push(messages);
      calls += 1;
      return { choices: [{ message: { content: calls === 1 ? "{oops" : validRaw } }] };
    } } } }),
  });
  await harness.controller.submit("request");
  assert.equal(calls, 2);
  assert.match(prompts[1].at(-1).content, /Invalid JSON/);
  assert.equal(harness.fetchCalls.filter(({ url }) => url === "/api/validate-analysis").length, 1);
});

test("wrong raw keys are retried and rejected before validation", async () => {
  let calls = 0;
  const harness = makeHarness({
    createEngine: () => ({ chat: { completions: { create: async () => {
      calls += 1;
      return { choices: [{ message: { content: JSON.stringify({ project_type: "Website", confirmed: [], unclear: [] }) } }] };
    } } } }),
  });
  await harness.controller.submit("request");
  assert.equal(calls, 2);
  assert.equal(harness.fetchCalls.filter(({ url }) => url === "/api/validate-analysis").length, 0);
  assert.equal(harness.elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
});

test("validation rejection gets one corrective retry", async () => {
  const prompts = [];
  let modelCalls = 0;
  let validationCalls = 0;
  const harness = makeHarness({
    createEngine: () => ({ chat: { completions: { create: async ({ messages }) => {
      prompts.push(messages);
      modelCalls += 1;
      return { choices: [{ message: { content: validRaw } }] };
    } } } }),
    fetchImpl: async (url, options = {}) => {
      if (url === "/api/analysis-config") return response(200, analysisConfig);
      if (url === "/api/validate-analysis") {
        validationCalls += 1;
        if (validationCalls === 1) return response(400, { error: "Evidence did not match." });
        const req = JSON.parse(options.body);
        return response(200, { ...JSON.parse(validRaw), original_text: req.request_text, analysis_mode: "ai" });
      }
      return response(200, fallbackBody(JSON.parse(options.body).request_text));
    },
  });
  await harness.controller.submit("request");
  assert.equal(modelCalls, 2);
  assert.match(prompts[1].at(-1).content, /Evidence did not match/);
});

for (const failureCase of [
  { name: "network errors", fail: () => { throw new TypeError("Failed to fetch"); } },
  { name: "5xx responses", fail: () => response(503, { error: "Unavailable" }) },
]) {
  test(`${failureCase.name} do not retry generation`, async () => {
    let modelCalls = 0;
    let fallbackCalls = 0;
    const harness = makeHarness({
      createEngine: () => ({ chat: { completions: { create: async () => {
        modelCalls += 1;
        return { choices: [{ message: { content: validRaw } }] };
      } } } }),
      fetchImpl: async (url, options = {}) => {
        if (url === "/api/analysis-config") return response(200, analysisConfig);
        if (url === "/api/validate-analysis") return failureCase.fail();
        if (url === "/api/fallback-analysis") {
          fallbackCalls += 1;
          return response(200, fallbackBody(JSON.parse(options.body).request_text));
        }
        throw new Error("Unexpected endpoint");
      },
    });
    await harness.controller.submit("request");
    assert.equal(modelCalls, 1);
    assert.equal(fallbackCalls, 1);
  });
}

test("oversized input skips WebLLM and calls fallback", async () => {
  let fallbackCalls = 0;
  const harness = makeHarness({
    safeInputTokens: 100,
    fetchImpl: async (url, options = {}) => {
      if (url === "/api/analysis-config") return response(200, analysisConfig);
      if (url === "/api/fallback-analysis") {
        fallbackCalls += 1;
        return response(200, fallbackBody(JSON.parse(options.body).request_text));
      }
      throw new Error(`Unexpected ${url}`);
    },
  });
  await harness.controller.submit("x".repeat(1000));
  assert.equal(harness.getEngineCreates(), 0);
  assert.equal(fallbackCalls, 1);
  assert.match(harness.elements.get("#analysis-note").textContent, /too large/);
});
