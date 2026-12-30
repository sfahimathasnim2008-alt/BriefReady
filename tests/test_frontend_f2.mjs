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
    "#unresponsive-notice", "#restart-ai-button",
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
const textSchema = { type: "string", minLength: 1 };
const entrySchema = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const analysisConfig = {
  model_id: MODEL_ID,
  system_prompt: "Analyze the client request and return JSON.",
  json_schema: {
    type: "object",
    properties: {
      project_type: textSchema,
      confirmed: { type: "array", items: entrySchema({ requirement: textSchema, evidence: textSchema }) },
      unclear: { type: "array", items: entrySchema({ requirement: textSchema, evidence: textSchema, reason: textSchema }) },
      missing: { type: "array", items: entrySchema({ requirement: textSchema, reason: textSchema }) },
    },
    required: ["project_type", "confirmed", "unclear", "missing"],
    additionalProperties: false,
  },
};

function fallbackBody(requestText) {
  return { original_text: requestText, analysis_mode: "fallback", project_type: "Website", confirmed: [], unclear: [], missing: [] };
}

function makeHarness({ fetchImpl, createEngine, timeoutOverrides, safeInputTokens, systemPrompt, analysisConfigOverride, sessionStorageRef, windowRef } = {}) {
  const { documentRef, elements } = makeDocument();
  const fetchCalls = [];
  const defaultFetch = async (url, options = {}) => {
    fetchCalls.push({ url, options });
    if (url === "/api/analysis-config") {
      return response(200, { ...(analysisConfigOverride ?? analysisConfig), system_prompt: systemPrompt ?? analysisConfig.system_prompt });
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
    sessionStorageRef,
    windowRef,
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
    timeoutOverrides: { engineWait: 8 },
    createEngine: () => ({
      interruptGenerate() { interrupts += 1; return Promise.reject(new Error("interrupt rejected")); },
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
  assert.equal(calls, 1, "the busy engine must not receive an overlapping generation");
  assert.equal(harness.elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
  firstGeneration.resolve({ choices: [{ message: { content: JSON.stringify({ project_type: "Old", confirmed: [], unclear: [], missing: [] }) } }] });
  await stale;
  await harness.controller.submit("later request");
  assert.equal(calls, 1, "the unresponsive engine must not receive a new generation");
  assert.equal(harness.elements.get("#unresponsive-notice").hidden, false);
  assert.equal(harness.elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
  assert.equal(harness.elements.get("#original").textContent, "later request");
});

test("timed-out initialization shows the unresponsive notice and keeps using fallback", async () => {
  const lateInit = deferred();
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
    timeoutOverrides: { config: 100, model: 8, generation: 100, validation: 100, fallback: 100, engineWait: 8, cleanup: 8 },
  });
  await ctl.submit("first");
  assert.equal(documentRef.querySelector("#analysis-mode").textContent, "Rule-based fallback analysis");
  assert.equal(documentRef.querySelector("#unresponsive-notice").hidden, false);
  await ctl.submit("second");
  assert.equal(documentRef.querySelector("#analysis-mode").textContent, "Rule-based fallback analysis");
  assert.equal(createCalls, 1, "a pending initialization must not be duplicated");
  assert.match(documentRef.querySelector("#analysis-note").textContent, /engine became unresponsive/);
  lateInit.resolve({ async unload() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test("generation timeout interrupts, shows notice, and keeps later requests on fallback", async () => {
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
  assert.equal(harness.elements.get("#unresponsive-notice").hidden, false);
  assert.match(harness.elements.get("#analysis-note").textContent, /engine became unresponsive/);
  stalledGeneration.resolve({ choices: [{ message: { content: validRaw } }] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await harness.controller.submit("second");
  assert.equal(harness.elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
  assert.equal(calls, 1);
  assert.equal(harness.getEngineCreates(), 1);
  assert.ok(interrupted >= 1);
  assert.equal(harness.elements.get("#original").textContent, "second");
});

test("Restart AI saves the current request and reloads, then page initialization restores and clears it", () => {
  const values = new Map();
  const sessionStorageRef = {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  let reloads = 0;
  const windowRef = { location: { reload() { reloads += 1; } } };
  const first = makeHarness({ sessionStorageRef, windowRef });
  const message = first.elements.get("#message");
  message.value = "Current client request";
  first.elements.get("#restart-ai-button").listeners.get("click")();
  assert.equal(values.get("briefready_pending_request"), "Current client request");
  assert.equal(reloads, 1);

  const restored = makeHarness({ sessionStorageRef, windowRef });
  assert.equal(restored.elements.get("#message").value, "Current client request");
  assert.equal(restored.elements.get("#count").textContent, "22 / 10,000");
  assert.equal(values.has("briefready_pending_request"), false);
});

test("nested schema required keys reject inherited Object prototype properties", async () => {
  const nested = entrySchema({ requirement: textSchema, evidence: textSchema, toString: textSchema });
  const customConfig = {
    ...analysisConfig,
    json_schema: {
      ...analysisConfig.json_schema,
      properties: {
        ...analysisConfig.json_schema.properties,
        confirmed: { type: "array", items: nested },
      },
    },
  };
  const invalidRaw = JSON.stringify({
    project_type: "Website",
    confirmed: [{ requirement: "Bakery", evidence: "The client mentioned a bakery." }],
    unclear: [],
    missing: [],
  });
  let generationCalls = 0;
  const harness = makeHarness({
    analysisConfigOverride: customConfig,
    createEngine: () => ({ chat: { completions: { create: async () => {
      generationCalls += 1;
      return { choices: [{ message: { content: invalidRaw } }] };
    } } } }),
  });
  await harness.controller.submit("request");
  assert.equal(generationCalls, 2);
  assert.equal(harness.fetchCalls.filter(({ url }) => url === "/api/validate-analysis").length, 0);
  assert.equal(harness.elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
});

test("malformed JSON gets one corrective retry", async () => {
  const prompts = [];
  const generationOptions = [];
  let calls = 0;
  const harness = makeHarness({
    createEngine: () => ({ chat: { completions: { create: async (options) => {
      const { messages } = options;
      prompts.push(messages);
      calls += 1;
      generationOptions.push(options);
      return { choices: [{ message: { content: calls === 1 ? "{oops" : validRaw } }] };
    } } } }),
  });
  await harness.controller.submit("request");
  assert.equal(calls, 2);
  assert.match(prompts[1].at(-1).content, /Invalid JSON/);
  assert.equal(generationOptions.length, 2);
  assert.deepEqual(generationOptions.map(({ max_tokens }) => max_tokens), [1024, 1024]);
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

for (const [section, item] of [
  ["confirmed", { requirement: "Bakery" }],
  ["unclear", { requirement: "Budget", evidence: "affordable", reason: 3 }],
  ["missing", { requirement: "Deadline" }],
]) {
  test(`nested ${section} schema violations retry before backend validation`, async () => {
    const invalidRaw = JSON.stringify({
      project_type: "Website",
      confirmed: section === "confirmed" ? [item] : [],
      unclear: section === "unclear" ? [item] : [],
      missing: section === "missing" ? [item] : [],
    });
    let generationCalls = 0;
    const harness = makeHarness({
      createEngine: () => ({ chat: { completions: { create: async () => {
        generationCalls += 1;
        return { choices: [{ message: { content: invalidRaw } }] };
      } } } }),
    });
    await harness.controller.submit("request");
    assert.equal(generationCalls, 2);
    assert.equal(harness.fetchCalls.filter(({ url }) => url === "/api/validate-analysis").length, 0);
    assert.equal(harness.elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
  });
}

test("truncated JSON gets one bounded retry, then falls back", async () => {
  const options = [];
  let generationCalls = 0;
  const harness = makeHarness({
    createEngine: () => ({ chat: { completions: { create: async (request) => {
      options.push(request);
      generationCalls += 1;
      return { choices: [{ finish_reason: "length", message: { content: validRaw } }] };
    } } } }),
  });
  await harness.controller.submit("request");
  assert.equal(generationCalls, 2);
  assert.deepEqual(options.map(({ max_tokens }) => max_tokens), [1024, 1024]);
  assert.equal(harness.elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
});

test("oversized corrective prompt skips the retry and falls back", async () => {
  let generationCalls = 0;
  const harness = makeHarness({
    safeInputTokens: 1800,
    systemPrompt: "S",
    createEngine: () => ({ chat: { completions: { create: async () => {
      generationCalls += 1;
      return { choices: [{ message: { content: `{${"x".repeat(1000)}` } }] };
    } } } }),
  });
  await harness.controller.submit("R");
  assert.equal(generationCalls, 1);
  assert.equal(harness.fetchCalls.filter(({ url }) => url === "/api/validate-analysis").length, 0);
  assert.equal(harness.elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
  assert.match(harness.elements.get("#analysis-note").textContent, /safe budget/);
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
  assert.match(prompts[1].at(-1).content, /original client request below/);
  assert.ok(prompts[1].at(-1).content.endsWith("\n\nrequest"));
  assert.deepEqual(prompts[1].map(({ role }) => role), ["system", "user"]);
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

test("WebLLM evidence wrappers are removed only when the inner quote is literal", async () => {
  const source = "Add search. [Product catalog] is required. Payments are optional.";
  const modelOutput = {
    project_type: "Website",
    confirmed: [
      { requirement: "Search", evidence: "[Add search.]" },
      { requirement: "Catalog", evidence: "[Product catalog]" },
    ],
    unclear: [
      { requirement: "Payments", evidence: "[Payments are optional.]", reason: "Confirm scope." },
      { requirement: "Paraphrase", evidence: "[Payments are required.]", reason: "Check evidence." },
    ],
    missing: [],
  };
  const harness = makeHarness({createEngine: () => ({
    chat: {completions: {create: async () => ({choices: [{message: {content: JSON.stringify(modelOutput)}}]})}},
  })});
  await harness.controller.submit(source);
  const request = harness.fetchCalls.find(({url}) => url === "/api/validate-analysis");
  const body = JSON.parse(request.options.body);
  assert.equal(body.request_text, source);
  assert.deepEqual(body.analysis.confirmed.map(entry => entry.evidence), ["Add search.", "[Product catalog]"]);
  assert.deepEqual(body.analysis.unclear.map(entry => entry.evidence), ["Payments are optional.", "[Payments are required.]"]);
});

test("WebLLM cannot confirm an exclusion using unrelated affirmative evidence", async () => {
  let calls = 0;
  const harness = makeHarness({createEngine: () => ({
    chat: {completions: {create: async () => {
      calls += 1;
      return {choices: [{message: {content: JSON.stringify({
        project_type: "E-commerce",
        confirmed: [{requirement: "Do not add online payments", evidence: "[product catalog]"}],
        missing: [], unclear: [],
      })}}]};
    }}},
  })});
  await harness.controller.submit("Include a product catalog. Do not add online payments.");
  assert.equal(calls, 2);
  assert.equal(harness.fetchCalls.filter(({url}) => url === "/api/validate-analysis").length, 0);
  assert.equal(harness.fetchCalls.filter(({url}) => url === "/api/fallback-analysis").length, 1);
});

test("WebLLM cannot suggest an explicit exclusion as a missing feature", async () => {
  const harness = makeHarness({createEngine: () => ({
    chat: {completions: {create: async () => ({choices: [{message: {content: JSON.stringify({
      project_type: "E-commerce",
      confirmed: [], unclear: [],
      missing: [{requirement: "Do not add online payments.", reason: "The client explicitly excluded it."}],
    })}}]})}},
  })});
  await harness.controller.submit("Include a product catalog. Do not add online payments.");
  assert.equal(harness.fetchCalls.filter(({url}) => url === "/api/validate-analysis").length, 0);
  assert.equal(harness.fetchCalls.filter(({url}) => url === "/api/fallback-analysis").length, 1);
});

test("WebLLM evidence with different ASCII case is copied from a unique original span", async () => {
  const source = "Read temperature every minute and send an alert above 8 C. Shipping prices are undecided. WiFi or wifi.";
  const modelOutput = {
    project_type: "IoT",
    confirmed: [{requirement: "Temperature alert", evidence: "[Send an alert above 8 C]"}],
    unclear: [
      {requirement: "Shipping prices", evidence: "shipping prices are undecided", reason: "Confirm pricing."},
      {requirement: "Radio", evidence: "WIFI", reason: "Confirm radio."},
      {requirement: "Alert threshold", evidence: "send an alert above 9 C", reason: "Confirm threshold."},
    ],
    missing: [],
  };
  const harness = makeHarness({createEngine: () => ({
    chat: {completions: {create: async () => ({choices: [{message: {content: JSON.stringify(modelOutput)}}]})}},
  })});
  await harness.controller.submit(source);
  const request = harness.fetchCalls.find(({url}) => url === "/api/validate-analysis");
  const { analysis } = JSON.parse(request.options.body);
  assert.equal(analysis.confirmed[0].evidence, "send an alert above 8 C");
  assert.deepEqual(analysis.unclear.map(({ evidence }) => evidence), [
    "Shipping prices are undecided", "WIFI", "send an alert above 9 C",
  ]);
});

test("WebLLM retries a copied confirmed feature paired with another literal quote", async () => {
  let calls = 0;
  const harness = makeHarness({createEngine: () => ({
    chat: {completions: {create: async () => {
      calls += 1;
      return {choices: [{message: {content: JSON.stringify({
        project_type: "Mobile app",
        confirmed: [{
          requirement: "Send weather alerts",
          evidence: calls === 1 ? "Save trail maps offline" : "send weather alerts",
        }],
        unclear: [], missing: [],
      })}}]};
    }}},
  })});
  await harness.controller.submit("Save trail maps offline and send weather alerts.");
  assert.equal(calls, 2);
  const validations = harness.fetchCalls.filter(({url}) => url === "/api/validate-analysis");
  assert.equal(validations.length, 1);
  assert.equal(JSON.parse(validations[0].options.body).analysis.confirmed[0].evidence, "send weather alerts");
  assert.equal(harness.fetchCalls.filter(({url}) => url === "/api/fallback-analysis").length, 0);
});
