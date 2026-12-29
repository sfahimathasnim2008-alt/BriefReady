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
  querySelectorAll(selector) {
    const matches = [];
    for (const child of this.children) {
      if (selector === "textarea" && child.tagName === "TEXTAREA") matches.push(child);
      if (selector === "input[type=checkbox]" && child.tagName === "INPUT" && child.type === "checkbox") matches.push(child);
      matches.push(...(child.querySelectorAll?.(selector) ?? []));
    }
    return matches;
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

function makeController({ generateQuestionsImpl, createImpl, validateImpl } = {}) {
  const elements = new Map(selectors.map((selector) => [selector, new Element()]));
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
      if (url === "/api/brief/validate") return validateImpl ? validateImpl(options) : response(200, JSON.parse(options.body));
      throw new Error(`Unexpected endpoint ${url}`);
    },
    getGpu: () => null,
    loadWebLLM: async () => ({}),
    generateQuestionsImpl,
    sessionStorageRef: null,
  });
  return { controller, elements, calls };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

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
}

test("questions generate from validated unclear and missing requirements with source and counts", async () => {
  const { controller, elements } = makeController();
  assert.equal(elements.get("#generate-questions-button").disabled, true);
  assert.match(elements.get("#questions-hint").textContent, /validate the current brief/);
  await validate({ controller, elements });
  assert.equal(elements.get("#generate-questions-button").disabled, false);
  elements.get("#generate-questions-button").dispatch("click");
  await tick();

  const questions = controller.getClarificationQuestions();
  assert.equal(questions.length, 2);
  assert.equal(questions[0].question, "What is your expected project budget range?");
  assert.equal(questions[0].requirement_label, "Affordable budget");
  assert.equal(questions[0].source, "fallback");
  assert.equal(elements.get("#questions-total-count").textContent, "2");
  assert.equal(elements.get("#questions-selected-count").textContent, "2");
  assert.equal(findClass(elements.get("#questions-list"), "question-source").textContent, "Fallback");

  const firstCard = elements.get("#questions-list").children[0];
  const checkbox = firstCard.querySelector("input");
  checkbox.checked = false;
  checkbox.dispatch("change");
  assert.equal(elements.get("#questions-selected-count").textContent, "1");
  const questionInput = firstCard.querySelector("textarea");
  questionInput.value = "What budget range\nshould we plan for?";
  questionInput.dispatch("input");
  assert.equal(findClass(firstCard, "question-source").textContent, "Edited Draft");
  assert.equal(controller.getClarificationQuestions()[0].question, "What budget range\nshould we plan for?");

  elements.get("#add-question-button").dispatch("click");
  const manual = controller.getClarificationQuestions().at(-1);
  assert.equal(manual.source, "manual");
  assert.equal(findClass(elements.get("#questions-list").lastElementChild, "question-source").textContent, "Manual");
  const manualCard = elements.get("#questions-list").lastElementChild;
  const selector = manualCard.querySelector("select");
  assert.ok(selector);
  selector.value = questions[1].requirement_id;
  selector.dispatch("change");
  assert.equal(controller.getClarificationQuestions().at(-1).requirement_label, "Launch date");
  manualCard.querySelector("textarea").value = "When should\nwe launch?";
  manualCard.querySelector("textarea").dispatch("input");
  assert.equal(controller.getClarificationQuestions().at(-1).question, "When should\nwe launch?");
  manualCard.querySelector("button").dispatch("click");
  assert.equal(elements.get("#questions-total-count").textContent, "2");
});

test("AI requirements get AI question labels and no-candidate briefs show a clear empty state", async () => {
  const aiData = { ...analysis, analysis_mode: "ai" };
  const ai = makeController();
  await validate(ai, aiData);
  ai.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  assert.equal(findClass(ai.elements.get("#questions-list"), "question-source").textContent, "AI");

  const noItemsData = { ...analysis, confirmed: [], unclear: [], missing: [] };
  const noItems = makeController();
  await validate(noItems, noItemsData);
  noItems.elements.get("#generate-questions-button").dispatch("click");
  await tick();
  assert.match(noItems.elements.get("#questions-empty").textContent, /no unclear or missing requirements/);
  assert.equal(noItems.elements.get("#questions-total-count").textContent, "0");
});

test("duplicate generation is prevented and stale generation is discarded on Clear", async () => {
  let generationCalls = 0;
  let resolveGeneration;
  const { controller, elements } = makeController({ generateQuestionsImpl: () => {
    generationCalls += 1;
    return new Promise((resolve) => { resolveGeneration = resolve; });
  } });
  await validate({ controller, elements });
  elements.get("#generate-questions-button").dispatch("click");
  elements.get("#generate-questions-button").dispatch("click");
  assert.equal(generationCalls, 1);
  assert.equal(elements.get("#questions-loading").hidden, false);
  controller.clear();
  resolveGeneration([{ question: "Stale question", requirement_id: "req-2", source: "fallback" }]);
  await tick();
  assert.deepEqual(controller.getClarificationQuestions(), []);
  assert.equal(elements.get("#questions-outdated").hidden, true);
  assert.equal(elements.get("#questions-loading").hidden, true);
  assert.equal(elements.get("#generate-questions-button").disabled, true);
});

test("pending questions are discarded when a replacement analysis starts", async () => {
  let resolveGeneration;
  let generationCalls = 0;
  const { controller, elements } = makeController({ generateQuestionsImpl: (requirements) => {
    generationCalls += 1;
    if (generationCalls > 1) return requirements.map((item) => ({
      requirement_id: item.id,
      requirement_label: item.requirement,
      source: item.source,
      question: `Could you clarify ${item.requirement}?`,
    }));
    return new Promise((resolve) => { resolveGeneration = resolve; });
  } });
  await validate({ controller, elements });
  elements.get("#generate-questions-button").dispatch("click");
  await controller.submit("A replacement bakery brief with a budget and launch date.");
  await tick();
  assert.deepEqual(controller.getClarificationQuestions(), []);
  resolveGeneration([{ requirement_id: "req-2", question: "Old question", source: "fallback" }]);
  await tick();
  assert.deepEqual(controller.getClarificationQuestions(), []);
  assert.equal(elements.get("#questions-outdated").hidden, true);
  assert.equal(elements.get("#generate-questions-button").disabled, true);
});

test("questions become outdated after brief edits and replacement analysis clears them", async () => {
  const { controller, elements } = makeController();
  await validate({ controller, elements });
  elements.get("#generate-questions-button").dispatch("click");
  await tick();
  assert.equal(elements.get("#questions-outdated").hidden, true);

  elements.get("#brief-title").value = "Updated bakery title";
  elements.get("#brief-title").dispatch("input");
  assert.equal(elements.get("#questions-outdated").hidden, false);
  assert.equal(elements.get("#generate-questions-button").disabled, true);

  await controller.submit("Replacement request. Budget is undecided. Launch date is open.");
  await tick();
  assert.deepEqual(controller.getClarificationQuestions(), []);
  assert.equal(elements.get("#questions-outdated").hidden, true);
  assert.equal(elements.get("#questions-total-count").textContent, "0");
});
