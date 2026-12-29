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
    if (selector === "input") return this.children.find((child) => child.type === "text") ?? null;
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
  "#brief-title", "#brief-project-type", "#brief-summary", "#brief-confirmed-list",
  "#brief-unclear-list", "#brief-missing-list", "#add-confirmed-item", "#add-unclear-item",
  "#add-missing-item", "#reset-brief-button",
];

function makeController({ analysisMode = "fallback" } = {}) {
  const elements = new Map(selectors.map((selector) => [selector, new Element()]));
  const documentRef = {
    body: new Element(),
    activeElement: null,
    querySelector: (selector) => elements.get(selector) ?? null,
    createElement: () => {
      const element = new Element();
      element.ownerDocument = documentRef;
      return element;
    },
  };
  documentRef.activeElement = documentRef.body;
  for (const element of elements.values()) element.ownerDocument = documentRef;
  elements.get("#request-form").querySelector = () => new Element();
  const fallback = {
    original_text: "Build a bakery website with online ordering.",
    analysis_mode: "fallback",
    project_type: "Bakery website",
    confirmed: [{ requirement: "Online ordering" }, { requirement: "Product gallery" }],
    unclear: [{ requirement: "Delivery area" }],
    missing: [{ requirement: "Launch date" }],
  };
  const controller = createAnalysisController({
    documentRef,
    fetchImpl: async (url, options = {}) => {
      if (url === "/api/analysis-config") return { ok: true, status: 200, json: async () => ({ model_id: MODEL_ID, system_prompt: "Analyze request.", json_schema: {} }) };
      if (url === "/api/validate-analysis") {
        const request = JSON.parse(options.body);
        return { ok: true, status: 200, json: async () => ({ ...JSON.parse(JSON.stringify(fallback)), ...request.analysis, original_text: request.request_text, analysis_mode: "ai" }) };
      }
      if (url === "/api/fallback-analysis") return { ok: true, status: 200, json: async () => fallback };
      throw new Error(`Unexpected endpoint ${url}`);
    },
    getGpu: () => analysisMode === "ai" ? ({ requestAdapter: async () => ({}) }) : null,
    loadWebLLM: async () => ({ CreateMLCEngine: async () => ({
      chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({
        project_type: fallback.project_type,
        confirmed: fallback.confirmed,
        unclear: fallback.unclear,
        missing: fallback.missing,
      }) } }] }) } },
    }) }),
    sessionStorageRef: null,
  });
  return { controller, elements, fallback };
}

test("analysis populates a separate editable brief from fallback output", async () => {
  const { controller, elements, fallback } = makeController();
  await controller.submit("Client input");
  assert.equal(elements.get("#analysis").hidden, false);
  assert.equal(elements.get("#analysis-mode").textContent, "Rule-based fallback analysis");
  assert.equal(elements.get("#editable-brief").hidden, false);
  assert.deepEqual(controller.getBriefState(), {
    title: "Bakery website Project Brief",
    project_type: "Bakery website",
    summary: fallback.original_text,
    confirmed: ["Online ordering", "Product gallery"],
    unclear: ["Delivery area"],
    missing: ["Launch date"],
  });
  assert.equal(elements.get("#brief-status").textContent, "From analysis");
});

test("AI analysis also populates the editable brief", async () => {
  const { controller, elements } = makeController({ analysisMode: "ai" });
  await controller.submit("Client input");
  assert.equal(elements.get("#analysis-mode").textContent, "AI analysis");
  assert.equal(elements.get("#editable-brief").hidden, false);
  assert.equal(controller.getBriefState().confirmed[0], "Online ordering");
  assert.equal(elements.get("#brief-status").textContent, "From analysis");
});

test("brief fields and item text are editable, and items can be added and removed", async () => {
  const { controller, elements } = makeController();
  await controller.submit("Client input");
  const title = elements.get("#brief-title");
  title.value = "Updated bakery brief";
  title.dispatch("input");
  const firstItem = elements.get("#brief-confirmed-list").children[0].children[0];
  firstItem.value = "Online ordering and pickup";
  firstItem.dispatch("input");
  elements.get("#add-confirmed-item").dispatch("click");
  assert.equal(controller.getBriefState().confirmed.length, 3);
  assert.equal(elements.get("#brief-status").textContent, "Edited");

  const confirmedRows = elements.get("#brief-confirmed-list").children;
  confirmedRows[1].children[1].dispatch("click");
  assert.deepEqual(controller.getBriefState().confirmed, ["Online ordering and pickup", ""]);
  assert.equal(controller.getBriefState().title, "Updated bakery brief");
});

test("Reset to Analysis restores the original generated brief", async () => {
  const { controller, elements, fallback } = makeController();
  await controller.submit("Client input");
  elements.get("#brief-summary").value = "Edited summary";
  elements.get("#brief-summary").dispatch("input");
  elements.get("#add-missing-item").dispatch("click");
  elements.get("#reset-brief-button").dispatch("click");
  assert.equal(controller.getBriefState().summary, fallback.original_text);
  assert.deepEqual(controller.getBriefState().missing, ["Launch date"]);
  assert.equal(elements.get("#brief-status").textContent, "From analysis");
});

test("Clear removes the analysis and editable brief state", async () => {
  const { controller, elements } = makeController();
  await controller.submit("Client input");
  elements.get("#brief-title").value = "Edited title";
  elements.get("#brief-title").dispatch("input");
  controller.clear();
  assert.equal(elements.get("#analysis").hidden, true);
  assert.equal(elements.get("#editable-brief").hidden, true);
  assert.equal(elements.get("#brief-title").value, "");
  assert.equal(elements.get("#brief-confirmed-list").children.length, 0);
  assert.equal(controller.getBriefState(), null);
});
