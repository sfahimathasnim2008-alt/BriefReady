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
    this.attributes = {};
  }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  querySelector(selector) {
    if (selector === "input") return this.children.find((child) => child.type === "text" || child.tagName === "TEXTAREA") ?? null;
    return null;
  }
  dispatch(name) { this.listeners.get(name)?.({ preventDefault() {} }); }
}

const selectors = [
  "#request-form", "#controls", "#message", "#count", "#original", "#error", "#loading",
  "#loading-progress", "#analysis", "#clear-button", "#analysis-note", "#analysis-mode",
  "#unresponsive-notice", "#restart-ai-button", "#project-type", "#confirmed-list",
  '[data-empty="confirmed"]', "#confirmed-count", "#confirmed-label", "#unclear-list",
  '[data-empty="unclear"]', "#unclear-count", "#unclear-label", "#missing-list",
  '[data-empty="missing"]', "#missing-count", "#missing-label", "#editable-brief", "#brief-status",
  "#brief-title", "#brief-loading", "#brief-error", "#brief-original-analysis", "#brief-confirmed-list",
  "#brief-unclear-list", "#brief-missing-list", "#add-confirmed-item", "#add-unclear-item",
  "#add-missing-item", "#save-brief-button", "#reset-brief-button",
];

const analysisResponse = {
  original_text: "Build a bakery website with online ordering. Show products. Delivery area is undecided. Launch date is not set.",
  analysis_mode: "fallback",
  project_type: "Bakery website",
  confirmed: [
    { requirement: "Online ordering", evidence: "online ordering" },
    { requirement: "Product gallery", evidence: "Show products" },
  ],
  unclear: [{ requirement: "Delivery area", evidence: "Delivery area", reason: "Area is unspecified." }],
  missing: [{ requirement: "Launch date", reason: "Launch timing is unspecified." }],
};

function makeInitialBrief(originalAnalysis) {
  const source = originalAnalysis.analysis_mode === "fallback" ? "fallback" : "ai";
  const requirements = [];
  for (const category of ["confirmed", "unclear", "missing"]) {
    originalAnalysis[category].forEach((item) => requirements.push({
      id: `req-${requirements.length + 1}`,
      requirement: item.requirement,
      category,
      source,
      original_requirement_id: `req-${requirements.length + 1}`,
      evidence: item.evidence ?? null,
      reason: item.reason ?? null,
    }));
  }
  return { project_title: "Bakery website", original_analysis: structuredClone(originalAnalysis), requirements };
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function normalizeBrief(brief) {
  const originals = new Map(brief.original_analysis.confirmed.concat(brief.original_analysis.unclear, brief.original_analysis.missing)
    .map((item, index) => [`req-${index + 1}`, item]));
  return {
    ...brief,
    requirements: brief.requirements.map((item) => {
      const original = originals.get(item.original_requirement_id);
      const originalCategory = original && ["confirmed", "unclear", "missing"].find((category) => brief.original_analysis[category].includes(original));
      const unchanged = Boolean(original && item.requirement === original.requirement && item.category === originalCategory && item.reason === (original.reason ?? null));
      return { ...item, source: unchanged ? brief.original_analysis.analysis_mode : "manual", evidence: unchanged ? (original.evidence ?? null) : null };
    }),
  };
}

function makeController({ analysisMode = "fallback", createImpl, validateImpl } = {}) {
  const elements = new Map(selectors.map((selector) => [selector, new Element()]));
  const documentRef = {
    body: new Element(),
    activeElement: null,
    querySelector: (selector) => elements.get(selector) ?? null,
    createElement: (tagName) => {
      const element = new Element();
      element.tagName = String(tagName).toUpperCase();
      element.ownerDocument = documentRef;
      return element;
    },
  };
  documentRef.activeElement = documentRef.body;
  for (const element of elements.values()) element.ownerDocument = documentRef;
  elements.get("#request-form").querySelector = () => new Element();
  const calls = [];
  const controller = createAnalysisController({
    documentRef,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options });
      if (url === "/api/analysis-config") {
        return response(200, { model_id: MODEL_ID, system_prompt: "Analyze request.", json_schema: {} });
      }
      if (url === "/api/validate-analysis") {
        const payload = JSON.parse(options.body);
        return response(200, { ...payload.analysis, original_text: payload.request_text, analysis_mode: "ai" });
      }
      if (url === "/api/fallback-analysis") {
        const payload = JSON.parse(options.body);
        return response(200, { ...analysisResponse, original_text: payload.request_text, analysis_mode: "fallback" });
      }
      if (url === "/api/brief/create") {
        return createImpl ? createImpl(options) : response(200, makeInitialBrief(JSON.parse(options.body)));
      }
      if (url === "/api/brief/validate") {
        return validateImpl ? validateImpl(options) : response(200, normalizeBrief(JSON.parse(options.body)));
      }
      throw new Error(`Unexpected endpoint ${url}`);
    },
    getGpu: () => analysisMode === "ai" ? ({ requestAdapter: async () => ({}) }) : null,
    loadWebLLM: async () => ({ CreateMLCEngine: async () => ({
      chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({
        project_type: analysisResponse.project_type,
        confirmed: analysisResponse.confirmed,
        unclear: analysisResponse.unclear,
        missing: analysisResponse.missing,
      }) } }] }) } },
    }) }),
    sessionStorageRef: null,
  });
  return { controller, elements, calls };
}

async function startFallback(controller) {
  await controller.submit(analysisResponse.original_text);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("create receives the complete analysis and renders returned brief with analysis preserved", async () => {
  const { controller, elements, calls } = makeController();
  await startFallback(controller);
  const createCall = calls.find(({ url }) => url === "/api/brief/create");
  assert.ok(createCall);
  assert.equal(createCall.options.method, "POST");
  const createPayload = JSON.parse(createCall.options.body);
  assert.deepEqual(Object.keys(createPayload).sort(), Object.keys(analysisResponse).sort());
  assert.deepEqual(createPayload, { ...analysisResponse, analysis_mode: "fallback" });
  const brief = controller.getBriefState();
  assert.equal(brief.project_title, "Bakery website");
  assert.deepEqual(brief.original_analysis, { ...analysisResponse, analysis_mode: "fallback" });
  assert.equal(elements.get("#brief-original-analysis").textContent, JSON.stringify(brief.original_analysis, null, 2));
  assert.equal(elements.get("#brief-title").value, brief.project_title);
  assert.equal(elements.get("#brief-status").textContent, "Unsaved");
});

test("AI analysis also calls brief create with the complete F2 result", async () => {
  const { controller, calls, elements } = makeController({ analysisMode: "ai" });
  await startFallback(controller);
  assert.equal(elements.get("#analysis-mode").textContent, "AI analysis");
  const createCall = calls.find(({ url }) => url === "/api/brief/create");
  assert.ok(createCall);
  const payload = JSON.parse(createCall.options.body);
  assert.deepEqual(Object.keys(payload).sort(), Object.keys(analysisResponse).sort());
  assert.equal(payload.analysis_mode, "ai");
  assert.equal(payload.original_text, analysisResponse.original_text);
  assert.equal(controller.getBriefState().original_analysis.analysis_mode, "ai");
  assert.equal(elements.get("#brief-confirmed-list").children[0].children[1].children[0].textContent, "AI");
  elements.get("#save-brief-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.filter(({ url }) => url === "/api/brief/validate").length, 1);
  assert.equal(controller.getBriefState().requirements[0].source, "ai");
  assert.equal(elements.get("#brief-status").textContent, "Validated");
});

test("requirements support manual add, text edit, category change, delete, source labels, and evidence", async () => {
  const { controller, elements } = makeController();
  await startFallback(controller);
  const initial = controller.getBriefState();
  const firstConfirmed = elements.get("#brief-confirmed-list").children[0];
  assert.equal(firstConfirmed.children[1].children[0].textContent, "Fallback");
  assert.equal(firstConfirmed.children[3].textContent, "Original evidence: online ordering");

  firstConfirmed.children[0].value = "Online ordering and pickup";
  firstConfirmed.children[0].dispatch("input");
  assert.equal(firstConfirmed.children[1].children[0].textContent, "Edited Draft");
  assert.equal(firstConfirmed.children[3].textContent, "Original evidence: online ordering");
  assert.equal(controller.getBriefState().requirements[0].evidence, null);
  firstConfirmed.children[0].value = initial.requirements[0].requirement;
  firstConfirmed.children[0].dispatch("input");
  assert.equal(firstConfirmed.children[1].children[0].textContent, "Fallback");
  assert.equal(controller.getBriefState().requirements[0].evidence, "online ordering");

  const originalUnclear = elements.get("#brief-unclear-list").children[0];
  originalUnclear.children[2].value = "Ask about exact service region";
  originalUnclear.children[2].dispatch("input");
  assert.equal(originalUnclear.children[1].children[0].textContent, "Edited Draft");
  originalUnclear.children[2].value = initial.requirements.find((item) => item.category === "unclear").reason;
  originalUnclear.children[2].dispatch("input");
  assert.equal(originalUnclear.children[1].children[0].textContent, "Fallback");

  originalUnclear.children.at(-1).value = "confirmed";
  originalUnclear.children.at(-1).dispatch("change");
  const recategorized = elements.get("#brief-confirmed-list").children.find((row) => row.children[1].children[0].textContent === "Edited Draft");
  assert.ok(recategorized);
  recategorized.children.at(-1).value = "unclear";
  recategorized.children.at(-1).dispatch("change");
  assert.equal(elements.get("#brief-unclear-list").children[0].children[1].children[0].textContent, "Fallback");

  elements.get("#brief-title").value = "Bakery web launch";
  elements.get("#brief-title").dispatch("input");
  elements.get("#add-confirmed-item").dispatch("click");
  let edited = controller.getBriefState();
  const manual = edited.requirements.find((item) => !initial.requirements.some((old) => old.id === item.id));
  assert.ok(manual);
  assert.equal(manual.source, "manual");
  assert.equal(manual.original_requirement_id, null);
  assert.equal(manual.evidence, null);
  assert.equal(manual.reason, null);
  assert.equal(new Set(edited.requirements.map((item) => item.id)).size, edited.requirements.length);

  const manualRow = elements.get("#brief-confirmed-list").children.at(-1);
  manualRow.children[0].value = "Add pickup scheduling";
  manualRow.children[0].dispatch("input");
  manualRow.children[2].value = "Ask whether weekend pickup is needed";
  manualRow.children[2].dispatch("input");
  const categorySelect = manualRow.children.at(-1);
  categorySelect.value = "unclear";
  categorySelect.dispatch("change");
  edited = controller.getBriefState();
  const editedManual = edited.requirements.find((item) => item.id === manual.id);
  assert.equal(editedManual.requirement, "Add pickup scheduling");
  assert.equal(editedManual.reason, "Ask whether weekend pickup is needed");
  assert.equal(editedManual.category, "unclear");
  assert.equal(editedManual.evidence, null);
  assert.equal(elements.get("#brief-unclear-list").children.some((row) => row.children[1].children[0].textContent === "Manual"), true);

  const deleteRow = elements.get("#brief-confirmed-list").children[0];
  deleteRow.children[1].children[1].dispatch("click");
  assert.equal(controller.getBriefState().requirements.some((item) => item.id === initial.requirements[0].id), false);
  assert.equal(elements.get("#brief-status").textContent, "Unsaved Changes");
});

test("Save Changes sends the full brief and replaces state with normalized response", async () => {
  let submitted;
  const { controller, elements, calls } = makeController({
    validateImpl: (options) => {
      submitted = JSON.parse(options.body);
      return response(200, { ...submitted, project_title: submitted.project_title.trim(), requirements: submitted.requirements.map((item) => ({ ...item, requirement: item.requirement.trim() })) });
    },
  });
  await startFallback(controller);
  elements.get("#brief-title").value = "  Final bakery brief  ";
  elements.get("#brief-title").dispatch("input");
  elements.get("#add-missing-item").dispatch("click");
  const manual = elements.get("#brief-missing-list").children.at(-1).children[0];
  manual.value = "  Confirm launch date  ";
  manual.dispatch("input");
  const expectedSubmission = structuredClone(controller.getBriefState());
  elements.get("#save-brief-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const validateCall = calls.find(({ url }) => url === "/api/brief/validate");
  assert.ok(validateCall);
  assert.equal(validateCall.options.method, "POST");
  assert.deepEqual(Object.keys(submitted).sort(), ["original_analysis", "project_title", "requirements"]);
  assert.deepEqual(Object.keys(submitted.requirements[0]).sort(), ["category", "evidence", "id", "original_requirement_id", "reason", "requirement", "source"]);
  assert.deepEqual(submitted, expectedSubmission);
  assert.ok(submitted.original_analysis);
  assert.equal(submitted.requirements.find((item) => item.source === "manual").evidence, null);
  assert.equal(controller.getBriefState().project_title, "Final bakery brief");
  assert.equal(controller.getBriefState().requirements.find((item) => item.source === "manual").requirement, "Confirm launch date");
  assert.equal(elements.get("#brief-title").value, "Final bakery brief");
  assert.equal(elements.get("#brief-status").textContent, "Validated");
});

test("create loading and errors are shown without hiding the analysis", async () => {
  let resolveCreate;
  const createPromise = new Promise((resolve) => { resolveCreate = resolve; });
  let resolveCreateStarted;
  const createStarted = new Promise((resolve) => { resolveCreateStarted = resolve; });
  const { controller, elements } = makeController({ createImpl: () => {
    resolveCreateStarted();
    return createPromise;
  } });
  const pending = startFallback(controller);
  try {
    await createStarted;
    assert.equal(elements.get("#brief-loading").hidden, false);
    assert.match(elements.get("#brief-loading").textContent, /Creating editable brief/);
  } finally {
    resolveCreate(response(503, { error: "Brief service unavailable" }));
    await pending;
  }
  assert.equal(elements.get("#analysis").hidden, false);
  assert.equal(elements.get("#brief-error").hidden, false);
  assert.match(elements.get("#brief-error").textContent, /Brief service unavailable/);
  assert.equal(elements.get("#brief-loading").hidden, true);
});

test("validation loading and errors preserve edits, then reset restores original created brief", async () => {
  let validationCalls = 0;
  let resolveFirstValidation;
  const { controller, elements } = makeController({
    validateImpl: (options) => {
      validationCalls += 1;
      const body = JSON.parse(options.body);
      if (validationCalls === 1) return new Promise((resolve) => { resolveFirstValidation = () => resolve(response(422, { error: "Please clarify this requirement." })); });
      return response(200, { ...body, project_title: "Normalized title" });
    },
  });
  await startFallback(controller);
  const initial = controller.getBriefState();
  elements.get("#brief-title").value = "Edited title";
  elements.get("#brief-title").dispatch("input");
  elements.get("#add-missing-item").dispatch("click");
  const addedInput = elements.get("#brief-missing-list").children.at(-1).children[0];
  addedInput.value = "Client approval";
  addedInput.dispatch("input");
  elements.get("#save-brief-button").dispatch("click");
  assert.equal(elements.get("#brief-loading").hidden, false);
  assert.match(elements.get("#brief-loading").textContent, /Validating changes/);
  resolveFirstValidation();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.get("#brief-loading").hidden, true);
  assert.equal(elements.get("#brief-error").hidden, false);
  assert.equal(controller.getBriefState().project_title, "Edited title");
  assert.equal(controller.getBriefState().requirements.at(-1).requirement, "Client approval");

  elements.get("#save-brief-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.getBriefState().project_title, "Normalized title");
  elements.get("#reset-brief-button").dispatch("click");
  assert.deepEqual(controller.getBriefState(), initial);
});

test("Clear removes analysis, brief, and original analysis state", async () => {
  const { controller, elements } = makeController();
  await startFallback(controller);
  elements.get("#brief-title").value = "Edited title";
  elements.get("#brief-title").dispatch("input");
  controller.clear();
  assert.equal(elements.get("#analysis").hidden, true);
  assert.equal(elements.get("#editable-brief").hidden, true);
  assert.equal(elements.get("#brief-title").value, "");
  assert.equal(elements.get("#brief-confirmed-list").children.length, 0);
  assert.equal(elements.get("#brief-original-analysis").textContent, "");
  assert.equal(controller.getBriefState(), null);
});

test("duplicate save clicks send only one validation request", async () => {
  let resolveValidation;
  let validationCalls = 0;
  const { controller, elements } = makeController({
    validateImpl: (options) => {
      validationCalls += 1;
      return new Promise((resolve) => { resolveValidation = () => resolve(response(200, JSON.parse(options.body))); });
    },
  });
  await startFallback(controller);
  elements.get("#save-brief-button").dispatch("click");
  elements.get("#save-brief-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(validationCalls, 1);
  resolveValidation();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.get("#brief-loading").hidden, true);
});

test("reset restores the AI analysis brief without rerunning analysis", async () => {
  const { controller, elements, calls } = makeController({ analysisMode: "ai" });
  await startFallback(controller);
  const initial = controller.getBriefState();
  elements.get("#brief-title").value = "Changed title";
  elements.get("#brief-title").dispatch("input");
  elements.get("#reset-brief-button").dispatch("click");
  assert.deepEqual(controller.getBriefState(), initial);
  assert.equal(calls.filter(({ url }) => url === "/api/brief/create").length, 1);
  assert.equal(calls.filter(({ url }) => url === "/api/validate-analysis").length, 1);
});

test("stale create and validate responses cannot restore a cleared brief", async () => {
  let resolveCreate;
  let signalCreateStarted;
  const createStarted = new Promise((resolve) => { signalCreateStarted = resolve; });
  const createResult = new Promise((resolve) => { resolveCreate = resolve; });
  const creating = makeController({ createImpl: () => { signalCreateStarted(); return createResult; } });
  const createPending = startFallback(creating.controller);
  await createStarted;
  creating.controller.clear();
  resolveCreate(response(200, makeInitialBrief({ ...analysisResponse, analysis_mode: "fallback" })));
  await createPending;
  assert.equal(creating.controller.getBriefState(), null);
  assert.equal(creating.elements.get("#editable-brief").hidden, true);

  let resolveValidation;
  let signalValidationStarted;
  const validationStarted = new Promise((resolve) => { signalValidationStarted = resolve; });
  const validating = makeController({ validateImpl: () => new Promise((resolve) => {
    resolveValidation = resolve;
    signalValidationStarted();
  }) });
  await startFallback(validating.controller);
  validating.elements.get("#save-brief-button").dispatch("click");
  await validationStarted;
  validating.controller.clear();
  resolveValidation(response(200, makeInitialBrief({ ...analysisResponse, analysis_mode: "fallback" })));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(validating.controller.getBriefState(), null);
  assert.equal(validating.elements.get("#editable-brief").hidden, true);
});

test("replacement analysis wins over pending create and validate responses", async () => {
  let createCount = 0;
  let resolveFirstCreate;
  let signalFirstCreate;
  const firstCreateStarted = new Promise((resolve) => { signalFirstCreate = resolve; });
  let firstAnalysis;
  const creating = makeController({ createImpl: (options) => {
    createCount += 1;
    const analysis = JSON.parse(options.body);
    if (createCount === 1) {
      firstAnalysis = analysis;
      return new Promise((resolve) => { resolveFirstCreate = () => resolve(response(200, makeInitialBrief(analysis))); signalFirstCreate(); });
    }
    return response(200, makeInitialBrief(analysis));
  } });
  const firstAnalysisPending = startFallback(creating.controller);
  await firstCreateStarted;
  await firstAnalysisPending;
  assert.equal(creating.elements.get("#controls").disabled, false);
  await creating.controller.submit("Replacement request with a different scope.");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(creating.controller.getBriefState().original_analysis.original_text, "Replacement request with a different scope.");
  resolveFirstCreate();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(creating.controller.getBriefState().original_analysis.original_text, "Replacement request with a different scope.");

  let resolveValidation;
  let signalValidation;
  const validationStarted = new Promise((resolve) => { signalValidation = resolve; });
  const validating = makeController({ validateImpl: (options) => new Promise((resolve) => {
    resolveValidation = () => resolve(response(200, normalizeBrief(JSON.parse(options.body))));
    signalValidation();
  }) });
  await startFallback(validating.controller);
  validating.elements.get("#save-brief-button").dispatch("click");
  await validationStarted;
  await validating.controller.submit("Replacement while validation is pending.");
  await new Promise((resolve) => setTimeout(resolve, 0));
  resolveValidation();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(validating.controller.getBriefState().original_analysis.original_text, "Replacement while validation is pending.");
});

test("network failure preserves multiline edits and retry succeeds as Validated", async () => {
  let validationCalls = 0;
  let submitted;
  const { controller, elements, calls } = makeController({ validateImpl: (options) => {
    validationCalls += 1;
    submitted = JSON.parse(options.body);
    if (validationCalls === 1) throw new Error("Network connection failed.");
    return response(200, normalizeBrief(submitted));
  } });
  await startFallback(controller);
  elements.get("#add-unclear-item").dispatch("click");
  const addedRow = elements.get("#brief-unclear-list").children.at(-1);
  addedRow.children[0].value = "Confirm delivery\nservice area";
  addedRow.children[0].dispatch("input");
  addedRow.children[2].value = "Ask the client\nwhich regions are included";
  addedRow.children[2].dispatch("input");
  elements.get("#save-brief-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.get("#brief-error").hidden, false);
  assert.match(elements.get("#brief-error").textContent, /Network connection failed/);
  assert.equal(controller.getBriefState().requirements.at(-1).requirement, "Confirm delivery\nservice area");
  assert.equal(controller.getBriefState().requirements.at(-1).reason, "Ask the client\nwhich regions are included");
  assert.deepEqual(submitted.requirements.at(-1), {
    id: controller.getBriefState().requirements.at(-1).id,
    requirement: "Confirm delivery\nservice area",
    category: "unclear",
    source: "manual",
    original_requirement_id: null,
    evidence: null,
    reason: "Ask the client\nwhich regions are included",
  });

  elements.get("#save-brief-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.filter(({ url }) => url === "/api/brief/validate").length, 2);
  assert.equal(elements.get("#brief-error").hidden, true);
  assert.equal(elements.get("#brief-status").textContent, "Validated");
});

test("manual requirements stop at 200 and backend limit errors preserve edits", async () => {
  const { controller, elements } = makeController({
    validateImpl: () => response(400, { error: "project_title must be no more than 200 characters." }),
  });
  await startFallback(controller);
  for (let index = 0; index < 196; index += 1) elements.get("#add-confirmed-item").dispatch("click");
  assert.equal(controller.getBriefState().requirements.length, 200);
  elements.get("#add-confirmed-item").dispatch("click");
  assert.match(elements.get("#brief-error").textContent, /at most 200 requirements/);

  elements.get("#brief-title").value = "Edited title remains after rejection";
  elements.get("#brief-title").dispatch("input");
  elements.get("#save-brief-button").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.getBriefState().project_title, "Edited title remains after rejection");
  assert.match(elements.get("#brief-error").textContent, /200 characters/);
});
