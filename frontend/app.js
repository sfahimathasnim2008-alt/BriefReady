const WEBLLM_CDN = "https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/+esm";
const CONFIG_TIMEOUT_MS = 20_000;
const MODEL_TIMEOUT_MS = 10 * 60_000;
const GENERATION_TIMEOUT_MS = 90_000;
const VALIDATION_TIMEOUT_MS = 20_000;
const FALLBACK_TIMEOUT_MS = 20_000;

class ValidationError extends Error {}

const form = document.querySelector("#request-form");
const controls = document.querySelector("#controls");
const message = document.querySelector("#message");
const count = document.querySelector("#count");
const original = document.querySelector("#original");
const error = document.querySelector("#error");
const loading = document.querySelector("#loading");
const loadingProgress = document.querySelector("#loading-progress");
const analysis = document.querySelector("#analysis");
const clearButton = document.querySelector("#clear-button");

let configPromise;
let enginePromise;
let engine;
let requestToken = 0;
let activeTask = null;

function updateCount() {
  count.textContent = `${message.value.length.toLocaleString("en-US")} / 10,000`;
}

function clearResponse() {
  original.textContent = "";
  error.textContent = "";
  analysis.hidden = true;
}

function setLoading(text, progress = null) {
  loading.textContent = text;
  loadingProgress.hidden = progress === null;
  if (progress !== null) {
    loadingProgress.value = Math.max(0, Math.min(100, progress));
  }
}

function withTimeout(promise, milliseconds, messageText) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = window.setTimeout(() => reject(new Error(messageText)), milliseconds);
  });
  return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer));
}

async function fetchJson(url, options, task, timeoutMs, timeoutMessage) {
  const controller = new AbortController();
  let timedOut = false;
  const abortForTask = () => controller.abort();
  task.controller.signal.addEventListener("abort", abortForTask, { once: true });
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("The server returned an invalid response.");
    }
    if (!response.ok) {
      throw new Error(data?.error || `Request failed (${response.status}).`);
    }
    return data;
  } catch (failure) {
    if (task.controller.signal.aborted && !timedOut) throw failure;
    if (timedOut) throw new Error(timeoutMessage);
    throw failure;
  } finally {
    window.clearTimeout(timer);
    task.controller.signal.removeEventListener("abort", abortForTask);
  }
}

async function getAnalysisConfig(task) {
  if (!configPromise) {
    configPromise = fetchJson(
      "/api/analysis-config",
      { method: "GET" },
      task,
      CONFIG_TIMEOUT_MS,
      "Loading the analysis configuration timed out.",
    ).catch((failure) => {
      configPromise = null;
      throw failure;
    });
  }
  return configPromise;
}

function reportModelProgress(progressInfo) {
  if (!activeTask || activeTask.id !== requestToken) return;
  const progress = Number.isFinite(progressInfo?.progress)
    ? progressInfo.progress * 100
    : null;
  const text = progressInfo?.text || "Downloading and loading the local AI model...";
  setLoading(text, progress);
}

async function getEngine(modelId) {
  if (engine) return engine;
  if (!enginePromise) {
    enginePromise = (async () => {
      const adapter = await navigator.gpu?.requestAdapter();
      if (!adapter) throw new Error("WebGPU is unavailable in this browser or device.");
      const webllm = await import(WEBLLM_CDN);
      return webllm.CreateMLCEngine(modelId, {
        initProgressCallback: reportModelProgress,
      });
    })().then((initializedEngine) => {
      engine = initializedEngine;
      return initializedEngine;
    }).catch((failure) => {
      enginePromise = null;
      throw failure;
    });
  }
  return enginePromise;
}

function appendText(parent, tagName, className, text) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  element.textContent = text ?? "";
  parent.append(element);
  return element;
}

function renderRequirements(kind, requirements) {
  const entries = Array.isArray(requirements) ? requirements : [];
  const list = document.querySelector(`#${kind}-list`);
  const empty = document.querySelector(`[data-empty="${kind}"]`);
  document.querySelector(`#${kind}-count`).textContent = String(entries.length);
  document.querySelector(`#${kind}-label`).textContent = entries.length === 1 ? "item" : "items";
  list.replaceChildren();
  empty.hidden = entries.length > 0;

  for (const item of entries) {
    const row = document.createElement("li");
    row.className = "requirement-item";
    appendText(row, "p", "requirement-name", item?.requirement);
    if (item?.evidence) appendText(row, "p", "requirement-evidence", item.evidence);
    if (item?.reason) appendText(row, "p", "requirement-detail", item.reason);
    list.append(row);
  }
}

function renderAnalysis(data) {
  original.textContent = data?.original_text ?? "";
  const isFallback = data?.analysis_mode === "fallback";
  analysis.dataset.mode = isFallback ? "fallback" : "ai";
  document.querySelector("#analysis-mode").textContent = isFallback
    ? "Rule-based fallback analysis"
    : "AI analysis";
  document.querySelector("#project-type").textContent = data?.project_type ?? "Not specified";
  renderRequirements("confirmed", data?.confirmed);
  renderRequirements("unclear", data?.unclear);
  renderRequirements("missing", data?.missing);
  analysis.hidden = false;
}

function isCurrent(task) {
  return task.id === requestToken && activeTask === task;
}

async function validateGeneratedAnalysis(requestText, generated, task) {
  const parsed = JSON.parse(generated);
  const analysisPayload = {
    project_type: parsed.project_type,
    confirmed: parsed.confirmed,
    unclear: parsed.unclear,
    missing: parsed.missing,
  };
  try {
    return await fetchJson(
      "/api/validate-analysis",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request_text: requestText, analysis: analysisPayload }),
      },
      task,
      VALIDATION_TIMEOUT_MS,
      "Analysis validation timed out.",
    );
  } catch (failure) {
    if (failure.message.includes("Analysis validation timed out")) throw failure;
    throw new ValidationError(failure.message);
  }
}

async function getFallbackAnalysis(requestText, task) {
  setLoading("Using rule-based fallback analysis...");
  return fetchJson(
    "/api/fallback-analysis",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_text: requestText }),
    },
    task,
    FALLBACK_TIMEOUT_MS,
    "The fallback analysis request timed out.",
  );
}

async function runAnalysis(requestText, task) {
  let config;
  try {
    setLoading("Preparing local AI analysis...");
    config = await getAnalysisConfig(task);
    if (!isCurrent(task)) return;
    if (config.model_id !== "Qwen2.5-3B-Instruct-q4f16_1-MLC") {
      throw new Error("The configured local model is not available for this task.");
    }

    setLoading("Checking WebGPU and preparing the local model...");
    const model = await withTimeout(
      getEngine(config.model_id),
      MODEL_TIMEOUT_MS,
      "Loading the local AI model timed out.",
    );
    if (!isCurrent(task)) return;

    let validationFailure;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!isCurrent(task)) return;
      try {
        setLoading(attempt === 0 ? "Analysing the request with local AI..." : "Retrying AI analysis...");
        const completion = await withTimeout(
          model.chat.completions.create({
            messages: [
              { role: "system", content: config.system_prompt },
              { role: "user", content: requestText },
            ],
            temperature: 0,
            response_format: {
              type: "json_object",
              schema: JSON.stringify(config.json_schema),
            },
          }),
          GENERATION_TIMEOUT_MS,
          "Local AI generation timed out.",
        );
        if (!isCurrent(task)) return;
        const generated = completion?.choices?.[0]?.message?.content;
        if (typeof generated !== "string") throw new Error("The model returned no JSON text.");
        const validated = await validateGeneratedAnalysis(requestText, generated, task);
        if (!isCurrent(task)) return;
        renderAnalysis(validated);
        return;
      } catch (failure) {
        if (!isCurrent(task)) return;
        validationFailure = failure;
        if ((failure instanceof SyntaxError || failure instanceof ValidationError) && attempt === 0) continue;
        break;
      }
    }
    if (validationFailure) throw validationFailure;
    throw new Error("The AI response could not be validated.");
  } catch (failure) {
    if (!isCurrent(task)) return;
    try {
      const fallback = await getFallbackAnalysis(requestText, task);
      if (isCurrent(task)) renderAnalysis(fallback);
    } catch (fallbackFailure) {
      if (!isCurrent(task)) return;
      error.textContent = `Analysis failed: ${fallbackFailure.message || failure.message || "Please try again."}`;
    }
  }
}

message.addEventListener("input", updateCount);
updateCount();

form.addEventListener("reset", (event) => {
  event.preventDefault();
  requestToken += 1;
  if (activeTask) activeTask.controller.abort();
  message.value = "";
  updateCount();
  clearResponse();
  setLoading(activeTask ? "Request cleared. Waiting for the current model operation to stop..." : "");
  clearButton.focus();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (activeTask) return;

  clearResponse();
  const requestText = message.value;
  if (!requestText.trim()) {
    error.textContent = "Enter the client request before analysing it.";
    message.focus();
    return;
  }

  const task = {
    id: ++requestToken,
    controller: new AbortController(),
  };
  activeTask = task;
  controls.disabled = true;
  clearButton.disabled = false;
  setLoading("Preparing local AI analysis...");

  try {
    await runAnalysis(requestText, task);
  } finally {
    if (activeTask === task) {
      activeTask = null;
      controls.disabled = false;
      setLoading("");
      if (document.activeElement === document.body) {
        (error.textContent ? message : form.querySelector('button[type="submit"]')).focus();
      }
    }
  }
});
