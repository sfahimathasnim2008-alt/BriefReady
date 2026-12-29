import test from "node:test";
import assert from "node:assert/strict";
import { createAnalysisController, MODEL_ID } from "../frontend/app.js";

class Element {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.value = "";
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this.attributes = {};
  }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  focus() { this.ownerDocument.activeElement = this; }
  dispatch(name) { this.listeners.get(name)?.({ preventDefault() {} }); }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  querySelector(selector) {
    const found = this.children.find((child) => selector === "textarea"
      ? child.tagName === "TEXTAREA"
      : selector === "input" ? child.tagName === "INPUT"
        : selector === "select" ? child.tagName === "SELECT"
          : selector === "button" ? child.tagName === "BUTTON" : false);
    if (found) return found;
    for (const child of this.children) {
      const nested = child.querySelector?.(selector);
      if (nested) return nested;
    }
    return null;
  }
}

const analysis = {
  original_text: "We need a bakery site. The budget is still open. Launch date is not provided.",
  analysis_mode: "fallback",
  project_type: "Bakery site",
  confirmed: [{ requirement: "Show a menu", evidence: "a bakery site" }],
  unclear: [{ requirement: "Affordable budget", evidence: "budget is still open", reason: "The expected range is unclear." }],
  missing: [{ requirement: "Launch date", reason: "The launch date was not provided." }],
};

const questionSchema = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          requirement_ids: { type: "array", items: { type: "string", minLength: 1 } },
          question: { type: "string", minLength: 1 },
        },
        required: ["requirement_ids", "question"],
        additionalProperties: false,
      },
    },
  },
  required: ["questions"],
  additionalProperties: false,
};

const selectors = [
  "#request-form", "#controls", "#message", "#count", "#original", "#error", "#loading",
  "#loading-progress", "#analysis", "#clear-button", "#analysis-note", "#analysis-mode",
  "#unresponsive-notice", "#restart-ai-button", "#project-type", "#confirmed-list",
  '[data-empty="confirmed"]', "#confirmed-count", "#confirmed-label", "#unclear-list",
  '[data-empty="unclear"]', "#unclear-count", "#unclear-label", "#missing-list",
  '[data-empty="missing"]', "#missing-count", "#missing-label", "#editable-brief", "#brief-status",
  "#brief-title", "#brief-loading", "#brief-error", "#brief-original-analysis", "#brief-confirmed-list",
  "#brief-unclear-list", "#brief-missing-list", "#add-confirmed-item", "#add-unclear-item",
  "#add-missing-item", "#save-brief-button", "#reset-brief-button", "#questions-total-count",
  "#questions-selected-count", "#questions-hint", "#questions-loading", "#questions-error",
  "#questions-empty", "#questions-outdated", "#questions-list", "#generate-questions-button", "#add-question-button",
];

function createBrief(data) {
  const requirements = [];
  for (const category of ["confirmed", "unclear", "missing"]) {
    for (const item of data[category]) {
      const id = `req-${requirements.length + 1}`;
      requirements.push({
        id,
        requirement: item.requirement,
        category,
        source: data.analysis_mode,
        original_requirement_id: id,
        evidence: item.evidence ?? null,
        reason: item.reason ?? null,
      });
    }
  }
  return { project_title: data.project_type, original_analysis: structuredClone(data), requirements };
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function modelQuestionOutput(ids = ["req-2", "req-3"]) {
  return JSON.stringify({ questions: [{ requirement_ids: ids, question: "What details should we confirm?" }] });
}

function fallbackQuestions(brief) {
  return {
    generation_mode: "fallback",
    questions: brief.requirements.filter((item) => ["unclear", "missing"].includes(item.category)).map((item, index) => ({
      id: `q-${index + 1}`,
      requirement_ids: [item.id],
      question: `Could you clarify ${item.requirement}?`,
      source: "fallback",
    })),
  };
}

function makeController({ llmCreate, fallbackImpl, validateQuestionImpl, createImpl, validateBriefImpl, timeoutOverrides, createEngineImpl } = {}) {
  const elements = new Map(selectors.map((selector) => [selector, new Element()]));
  elements.get("#unresponsive-notice").hidden = true;
  const documentRef = {
    body: new Element("body"),
    activeElement: null,
    querySelector: (selector) => elements.get(selector) ?? null,
    createElement: (tagName) => {
      const element = new Element(tagName);
      element.ownerDocument = documentRef;
      return element;
    },
  };
  documentRef.activeElement = documentRef.body;
  for (const element of elements.values()) element.ownerDocument = documentRef;
  elements.get("#request-form").querySelector = () => {
    const button = new Element("button");
    button.ownerDocument = documentRef;
    return button;
  };
  const calls = [];
  let generationCalls = 0;
  let engineCreations = 0;
  const model = {
    chat: { completions: { create: async (options) => {
      generationCalls += 1;
      return llmCreate ? llmCreate(options, generationCalls) : { choices: [{ message: { content: modelQuestionOutput() } }] };
    } } },
  };
  const controller = createAnalysisController({
    documentRef,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options });
      if (url === "/api/analysis-config") return response(200, { model_id: MODEL_ID, system_prompt: "Analyze the client request.", json_schema: {} });
      if (url === "/api/validate-analysis") {
        const body = JSON.parse(options.body);
        return response(200, { ...body.analysis, original_text: body.request_text, analysis_mode: "ai" });
      }
      if (url === "/api/fallback-analysis") {
        const body = JSON.parse(options.body);
        return response(200, { ...analysis, original_text: body.request_text, analysis_mode: "fallback" });
      }
      if (url === "/api/brief/create") return createImpl ? createImpl(options) : response(200, createBrief(JSON.parse(options.body)));
      if (url === "/api/brief/validate") return validateBriefImpl ? validateBriefImpl(options) : response(200, JSON.parse(options.body));
      if (url === "/api/questions/config") return response(200, { model_id: MODEL_ID, system_prompt: "Write focused clarification questions.", json_schema: questionSchema });
      if (url === "/api/questions/fallback") {
        const brief = JSON.parse(options.body);
        return fallbackImpl ? fallbackImpl(brief, options) : response(200, fallbackQuestions(brief));
      }
      if (url === "/api/questions/validate") {
        const body = JSON.parse(options.body);
        if (validateQuestionImpl) return validateQuestionImpl(body, options);
        return response(200, {
          generation_mode: "ai",
          questions: body.questions.map((item, index) => ({ id: `q-${index + 1}`, ...item, source: "ai" })),
        });
      }
      throw new Error(`Unexpected endpoint ${url}`);
    },
    getGpu: () => ({ requestAdapter: async () => ({}) }),
    loadWebLLM: async () => ({ CreateMLCEngine: async (...args) => {
      engineCreations += 1;
      return createEngineImpl ? createEngineImpl(...args) : model;
    } }),
    timeoutOverrides,
    sessionStorageRef: null,
  });
  return { controller, elements, calls, model, getGenerationCalls: () => generationCalls, getEngineCreations: () => engineCreations };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitUntil(predicate, message) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}

function findClass(root, className) {
  if (String(root.className ?? "").split(/\s+/).includes(className)) return root;
  for (const child of root.children ?? []) {
    const found = findClass(child, className);
    if (found) return found;
  }
  return null;
}

async function validate({ controller, elements }, input = analysis) {
  controller.renderAnalysis(input);
  await tick();
  elements.get("#save-brief-button").dispatch("click");
  await tick();
  assert.equal(elements.get("#brief-status").textContent, "Validated");
}

test("AI flow loads question config, sends unresolved IDs only, and validates against the complete F3 brief", async () => {
  let modelOptions;
  let submitted;
  const app = makeController({
    llmCreate: async (options) => { modelOptions = options; return { choices: [{ message: { content: modelQuestionOutput(["req-2", "req-3"]) } }] }; },
    validateQuestionImpl: (body) => {
      submitted = body;
      return response(200, {
        generation_mode: "ai",
        questions: body.questions.map((item, index) => ({ id: `q-${index + 1}`, ...item, source: "ai" })),
      });
    },
  });
  await validate(app);
  const completeBrief = app.controller.getBriefState();
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();

  const configCall = app.calls.find(({ url }) => url === "/api/questions/config");
  const validateCall = app.calls.find(({ url }) => url === "/api/questions/validate");
  assert.equal(configCall.options.method, "GET");
  assert.ok(validateCall);
  assert.equal(app.calls.some(({ url }) => url === "/api/questions/fallback"), false);
  const promptInput = JSON.parse(modelOptions.messages[1].content);
  assert.deepEqual(promptInput, { requirements: [
    { id: "req-2", category: "unclear", requirement: "Affordable budget", reason: "The expected range is unclear." },
    { id: "req-3", category: "missing", requirement: "Launch date", reason: "The launch date was not provided." },
  ] });
  assert.equal(modelOptions.messages[0].content, "Write focused clarification questions.");
  assert.deepEqual(Object.keys(submitted).sort(), ["brief", "questions"]);
  assert.deepEqual(submitted.brief, completeBrief);
  assert.deepEqual(submitted.questions, [{ requirement_ids: ["req-2", "req-3"], question: "What details should we confirm?" }]);
  const question = app.controller.getClarificationQuestions()[0];
  assert.deepEqual(question.requirement_ids, ["req-2", "req-3"]);
  assert.deepEqual(question.requirement_labels, ["Affordable budget", "Launch date"]);
  assert.equal(question.source, "ai");
  assert.equal(findClass(app.elements.get("#questions-list"), "question-source").textContent, "AI");
});

test("invalid AI output gets one corrective retry then uses the fallback API", async () => {
  let fallbackBody;
  const app = makeController({
    llmCreate: async (_options, call) => ({ choices: [{ message: { content: call === 1 ? "{bad json" : "still not json" } }] }),
    fallbackImpl: (brief) => {
      fallbackBody = brief;
      return response(200, fallbackQuestions(brief));
    },
  });
  await validate(app);
  const brief = app.controller.getBriefState();
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  assert.equal(app.getGenerationCalls(), 2);
  assert.equal(app.calls.filter(({ url }) => url === "/api/questions/validate").length, 0);
  assert.equal(app.calls.filter(({ url }) => url === "/api/questions/fallback").length, 1);
  assert.deepEqual(fallbackBody, brief);
  assert.equal(findClass(app.elements.get("#questions-list"), "question-source").textContent, "Fallback");
});

test("accepts a backend fallback question longer than 2,000 characters for a maximum-length requirement", async () => {
  const requirementText = "r".repeat(2_000);
  let fallbackQuestion = "";
  const longRequirementAnalysis = {
    ...analysis,
    unclear: [{ requirement: requirementText, evidence: "The budget remains open.", reason: "The range is unclear." }],
    missing: [],
  };
  const app = makeController({
    llmCreate: async () => ({ choices: [{ message: { content: "invalid JSON" } }] }),
    fallbackImpl: (brief) => {
      const requirement = brief.requirements.find((item) => item.category === "unclear");
      fallbackQuestion = `Could you clarify ${requirement.requirement}?`;
      return response(200, {
        generation_mode: "fallback",
        questions: [{ id: "q-long", requirement_ids: [requirement.id], question: fallbackQuestion, source: "fallback" }],
      });
    },
  });
  await validate(app, longRequirementAnalysis);
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();

  assert.ok(fallbackQuestion.length > 2_000);
  assert.equal(app.controller.getClarificationQuestions()[0].question, fallbackQuestion);
  assert.equal(app.controller.getClarificationQuestions()[0].source, "fallback");
  assert.equal(app.elements.get("#questions-error").hidden, true);
});

test("HTTP 400 from fallback shows an error and preserves previously displayed questions", async () => {
  let failFallback = false;
  const app = makeController({
    llmCreate: async () => ({ choices: [{ message: { content: "not json" } }] }),
    fallbackImpl: (brief) => failFallback
      ? response(400, { error: "Brief contains an invalid requirement." })
      : response(200, fallbackQuestions(brief)),
  });
  await validate(app);
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  const initialQuestions = app.controller.getClarificationQuestions();
  failFallback = true;
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  assert.deepEqual(app.controller.getClarificationQuestions(), initialQuestions);
  assert.match(app.elements.get("#questions-error").textContent, /invalid requirement/);
});

test("unsaved brief edits block generation, and an empty unresolved brief skips AI and APIs", async () => {
  const app = makeController();
  await validate(app);
  app.elements.get("#brief-title").value = "Edited title";
  app.elements.get("#brief-title").dispatch("input");
  assert.equal(app.elements.get("#generate-questions-button").disabled, true);
  app.elements.get("#generate-questions-button").dispatch("click");
  assert.equal(app.calls.some(({ url }) => url === "/api/questions/config"), false);
  app.elements.get("#save-brief-button").dispatch("click");
  await tick();
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();

  const noUnresolvedData = { ...analysis, confirmed: [{ requirement: "Show a menu", evidence: "a bakery site" }], unclear: [], missing: [] };
  const empty = makeController();
  await validate(empty, noUnresolvedData);
  empty.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  assert.equal(empty.getGenerationCalls(), 0);
  assert.equal(empty.calls.some(({ url }) => url.startsWith("/api/questions/")), false);
  assert.match(empty.elements.get("#questions-empty").textContent, /no unclear or missing requirements/);
});

test("editing generated question changes its source to Manual while select, add, associations, and delete work", async () => {
  const app = makeController({ llmCreate: async () => ({ choices: [{ message: { content: modelQuestionOutput(["req-2", "req-3"]) } }] }) });
  await validate(app);
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  const card = app.elements.get("#questions-list").children[0];
  const checkbox = card.querySelector("input");
  checkbox.checked = false;
  checkbox.dispatch("change");
  assert.equal(app.elements.get("#questions-selected-count").textContent, "0");
  const textarea = card.querySelector("textarea");
  textarea.value = "What should we confirm?\nPlease include examples.";
  textarea.dispatch("input");
  assert.equal(findClass(card, "question-source").textContent, "Manual");
  assert.equal(app.controller.getClarificationQuestions()[0].source, "manual");

  app.elements.get("#add-question-button").dispatch("click");
  const manualCard = app.elements.get("#questions-list").lastElementChild;
  assert.equal(findClass(manualCard, "question-source").textContent, "Manual");
  const selector = manualCard.querySelector("select");
  selector.value = "req-3";
  selector.dispatch("change");
  assert.deepEqual(app.controller.getClarificationQuestions().at(-1).requirement_ids, ["req-3"]);
  assert.equal(manualCard.querySelector("textarea").tagName, "TEXTAREA");
  manualCard.querySelector("button").dispatch("click");
  assert.equal(app.elements.get("#questions-total-count").textContent, "1");
  assert.equal(app.controller.getClarificationQuestions()[0].requirement_ids.join(","), "req-2,req-3");
});

test("F2 waits through delayed F4 generation without treating lock contention as an engine timeout", async () => {
  let resolveFirstGeneration;
  let firstGenerationResolved = false;
  let active = 0;
  let maxActive = 0;
  const app = makeController({ llmCreate: async (_options, call) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (call === 1) {
      return new Promise((resolve) => {
        resolveFirstGeneration = () => {
          if (firstGenerationResolved) return;
          firstGenerationResolved = true;
          active -= 1;
          resolve({ choices: [{ message: { content: modelQuestionOutput() } }] });
        };
      });
    }
    active -= 1;
    return { choices: [{ message: { content: JSON.stringify({
      project_type: "Replacement bakery site",
      confirmed: [],
      unclear: [{ requirement: "Budget", evidence: "Budget", reason: "Budget is open." }],
      missing: [],
    }) } }] };
  }, timeoutOverrides: { engineWait: 10 } });
  await validate(app);
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  assert.equal(app.getGenerationCalls(), 1);
  const replacement = app.controller.submit("Replacement request with Budget details.");
  await tick();
  assert.equal(app.getGenerationCalls(), 1);
  try {
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(app.elements.get("#unresponsive-notice").hidden, true);
  } finally {
    resolveFirstGeneration();
    await replacement;
  }
  await tick();
  assert.equal(app.getGenerationCalls(), 2);
  assert.equal(maxActive, 1);
  assert.equal(app.getEngineCreations(), 1);
  assert.deepEqual(app.controller.getClarificationQuestions(), []);
});

test("healthy cold model initialization may outlast the lock wait and still serves F4", async () => {
  let finishInitialization;
  const app = makeController({
    timeoutOverrides: { engineWait: 10, model: 500 },
    createEngineImpl: () => new Promise((resolve) => { finishInitialization = () => resolve(app.model); }),
  });
  await validate(app);
  app.elements.get("#generate-questions-button").dispatch("click");
  await waitUntil(() => finishInitialization, "F4 did not begin model initialization");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(app.elements.get("#unresponsive-notice").hidden, true);
  finishInitialization();
  await waitUntil(() => app.elements.get("#questions-loading").hidden, "question generation did not settle");
  await tick();
  assert.equal(app.getEngineCreations(), 1);
  assert.equal(app.elements.get("#unresponsive-notice").hidden, true);
  assert.equal(app.controller.getClarificationQuestions().length, 1);
});

test("replacement F2 reuses the in-flight F4 cold initialization", async () => {
  let finishInitialization;
  const app = makeController({
    timeoutOverrides: { engineWait: 10, model: 500 },
    createEngineImpl: () => new Promise((resolve) => { finishInitialization = () => resolve(app.model); }),
    llmCreate: async () => ({ choices: [{ message: { content: JSON.stringify({
      project_type: "Replacement bakery site",
      confirmed: [],
      unclear: [{ requirement: "Budget", evidence: "Budget", reason: "Budget is open." }],
      missing: [],
    }) } }] }),
  });
  await validate(app);
  app.elements.get("#generate-questions-button").dispatch("click");
  await waitUntil(() => finishInitialization, "F4 did not begin model initialization");
  const replacement = app.controller.submit("Replacement request with Budget details.");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(app.elements.get("#unresponsive-notice").hidden, true);
  assert.equal(app.getEngineCreations(), 1);
  finishInitialization();
  await replacement;
  assert.equal(app.getEngineCreations(), 1);
  assert.equal(app.getGenerationCalls(), 1);
  assert.equal(app.elements.get("#unresponsive-notice").hidden, true);
  assert.deepEqual(app.controller.getClarificationQuestions(), []);
});

test("a stalled cold initialization still times out and exposes Restart AI", async () => {
  let finishInitialization;
  const app = makeController({
    timeoutOverrides: { engineWait: 5, model: 12 },
    createEngineImpl: () => new Promise((resolve) => { finishInitialization = () => resolve(app.model); }),
    llmCreate: async () => ({ choices: [{ message: { content: modelQuestionOutput() } }] }),
  });
  await validate(app);
  app.elements.get("#generate-questions-button").dispatch("click");
  await waitUntil(() => finishInitialization, "F4 did not begin model initialization");
  const replacement = app.controller.submit("Replacement request with Budget details.");
  await replacement;
  assert.equal(app.getEngineCreations(), 1);
  assert.equal(app.elements.get("#unresponsive-notice").hidden, false);
  assert.equal(app.elements.get("#restart-ai-button").hidden, false);
  finishInitialization();
  await tick();
});

test("regeneration refreshes manual requirement labels and clears confirmed or deleted associations", async () => {
  const app = makeController({
    llmCreate: async () => ({
      choices: [{ message: { content: modelQuestionOutput(["req-2", "req-3"]) } }],
    }),
  });
  await validate(app);

  const addManualQuestion = (text, requirementId, selected = true) => {
    app.elements.get("#add-question-button").dispatch("click");
    const card = app.elements.get("#questions-list").lastElementChild;
    const questionInput = card.querySelector("textarea");
    questionInput.value = text;
    questionInput.dispatch("input");
    const selector = card.querySelector("select");
    selector.value = requirementId;
    selector.dispatch("change");
    const checkbox = card.querySelector("input");
    checkbox.checked = selected;
    checkbox.dispatch("change");
    return app.controller.getClarificationQuestions().at(-1).id;
  };
  const budgetQuestionId = addManualQuestion("Keep this edited budget question.", "req-2", false);
  const launchQuestionId = addManualQuestion("Keep this launch question.", "req-3");

  const budgetRow = app.elements.get("#brief-unclear-list").children[0];
  budgetRow.querySelector("textarea").value = "Updated budget requirement wording";
  budgetRow.querySelector("textarea").dispatch("input");
  app.elements.get("#save-brief-button").dispatch("click");
  await tick();
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();

  let manualBudget = app.controller.getClarificationQuestions().find((item) => item.id === budgetQuestionId);
  let manualLaunch = app.controller.getClarificationQuestions().find((item) => item.id === launchQuestionId);
  assert.deepEqual(manualBudget.requirement_ids, ["req-2"]);
  assert.deepEqual(manualBudget.requirement_labels, ["Updated budget requirement wording"]);
  assert.equal(manualBudget.question, "Keep this edited budget question.");
  assert.equal(manualBudget.selected, false);
  assert.deepEqual(manualLaunch.requirement_labels, ["Launch date"]);

  const updatedBudgetRow = app.elements.get("#brief-unclear-list").children[0];
  updatedBudgetRow.querySelector("select").value = "confirmed";
  updatedBudgetRow.querySelector("select").dispatch("change");
  app.elements.get("#save-brief-button").dispatch("click");
  await tick();
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();

  manualBudget = app.controller.getClarificationQuestions().find((item) => item.id === budgetQuestionId);
  manualLaunch = app.controller.getClarificationQuestions().find((item) => item.id === launchQuestionId);
  assert.deepEqual(manualBudget.requirement_ids, []);
  assert.deepEqual(manualBudget.requirement_labels, []);
  assert.equal(manualBudget.question, "Keep this edited budget question.");
  assert.equal(manualBudget.selected, false);
  assert.deepEqual(manualLaunch.requirement_ids, ["req-3"]);

  app.elements.get("#brief-missing-list").children[0].querySelector("button").dispatch("click");
  app.elements.get("#save-brief-button").dispatch("click");
  await tick();
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();

  manualLaunch = app.controller.getClarificationQuestions().find((item) => item.id === launchQuestionId);
  assert.deepEqual(manualLaunch.requirement_ids, []);
  assert.deepEqual(manualLaunch.requirement_labels, []);
  assert.equal(manualLaunch.question, "Keep this launch question.");
  assert.equal(manualLaunch.selected, true);
});

test("validated brief immediately refreshes manual associations before question regeneration", async () => {
  const app = makeController();
  await validate(app);
  app.elements.get("#add-question-button").dispatch("click");
  const card = app.elements.get("#questions-list").lastElementChild;
  const questionInput = card.querySelector("textarea");
  questionInput.value = "Keep this manual question.";
  questionInput.dispatch("input");
  card.querySelector("select").value = "req-2";
  card.querySelector("select").dispatch("change");
  card.querySelector("input").checked = false;
  card.querySelector("input").dispatch("change");
  const manualId = app.controller.getClarificationQuestions()[0].id;

  const row = app.elements.get("#brief-unclear-list").children[0];
  row.querySelector("textarea").value = "Renamed and now confirmed budget requirement";
  row.querySelector("textarea").dispatch("input");
  row.querySelector("select").value = "confirmed";
  row.querySelector("select").dispatch("change");
  app.elements.get("#save-brief-button").dispatch("click");
  await tick();

  const retained = app.controller.getClarificationQuestions().find((item) => item.id === manualId);
  assert.deepEqual(retained.requirement_ids, []);
  assert.deepEqual(retained.requirement_labels, []);
  assert.equal(retained.question, "Keep this manual question.");
  assert.equal(retained.selected, false);
  assert.equal(app.calls.some(({ url }) => url.startsWith("/api/questions/")), false);
});

test("stale question responses are ignored after a brief edit, Clear, or replacement analysis", async () => {
  let resolveFallback;
  let fallbackCalls = 0;
  const app = makeController({
    llmCreate: async () => ({ choices: [{ message: { content: "invalid" } }] }),
    fallbackImpl: (brief) => {
      fallbackCalls += 1;
      return fallbackCalls === 1
        ? response(200, fallbackQuestions(brief))
        : new Promise((resolve) => { resolveFallback = () => resolve(response(200, fallbackQuestions(brief))); });
    },
  });
  await validate(app);
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  const oldQuestions = app.controller.getClarificationQuestions();

  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  app.elements.get("#brief-title").value = "Changed during generation";
  app.elements.get("#brief-title").dispatch("input");
  resolveFallback();
  await tick();
  assert.deepEqual(app.controller.getClarificationQuestions(), oldQuestions);

  app.elements.get("#save-brief-button").dispatch("click");
  await tick();
  app.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  const cleared = app.controller.clear();
  resolveFallback();
  await cleared;
  await tick();
  assert.deepEqual(app.controller.getClarificationQuestions(), []);
  assert.equal(app.elements.get("#questions-outdated").hidden, true);

  await app.controller.submit("Replacement brief with budget and launch date.");
  await tick();
  assert.deepEqual(app.controller.getClarificationQuestions(), []);
  assert.equal(app.elements.get("#questions-outdated").hidden, true);
});
