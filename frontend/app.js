export const WEBLLM_CDN = "https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/+esm";
export const MODEL_ID = "Qwen2.5-3B-Instruct-q4f16_1-MLC";
export const SAFE_MODEL_INPUT_TOKENS = 4096;
const DEFAULT_TIMEOUTS = {
  config: 20_000,
  model: 10 * 60_000,
  generation: 90_000,
  validation: 20_000,
  fallback: 20_000,
};

class TimeoutError extends Error {}
class MalformedOutputError extends Error {}
class ValidationRejectionError extends Error {}
class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function estimateInputTokens(text) {
  // Two characters per token is intentionally conservative for mixed-language input.
  return Math.ceil(text.length / 2);
}

function isPlainAnalysisObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  const requiredKeys = ["confirmed", "missing", "project_type", "unclear"];
  const actualKeys = Object.keys(value).sort();
  return actualKeys.length === requiredKeys.length
    && requiredKeys.every((key, index) => actualKeys[index] === key)
    && typeof value.project_type === "string"
    && value.project_type.trim().length > 0
    && Array.isArray(value.confirmed)
    && Array.isArray(value.unclear)
    && Array.isArray(value.missing);
}

export function createAnalysisController({
  documentRef,
  fetchImpl = (...args) => fetch(...args),
  getGpu = () => globalThis.navigator?.gpu,
  loadWebLLM = () => import(WEBLLM_CDN),
  timers = globalThis,
  timeoutOverrides = {},
  safeInputTokens = SAFE_MODEL_INPUT_TOKENS,
}) {
  const timeout = { ...DEFAULT_TIMEOUTS, ...timeoutOverrides };
  const get = (selector) => documentRef.querySelector(selector);
  const form = get("#request-form");
  const controls = get("#controls");
  const message = get("#message");
  const count = get("#count");
  const original = get("#original");
  const error = get("#error");
  const loading = get("#loading");
  const loadingProgress = get("#loading-progress");
  const analysis = get("#analysis");
  const clearButton = get("#clear-button");

  let configPromise = null;
  let enginePromise = null;
  let engine = null;
  let requestToken = 0;
  let activeTask = null;

  function updateCount() {
    count.textContent = `${message.value.length.toLocaleString("en-US")} / 10,000`;
  }

  function clearResponse() {
    original.textContent = "";
    error.textContent = "";
    analysis.hidden = true;
    const note = get("#analysis-note");
    if (note) {
      note.textContent = "";
      note.hidden = true;
    }
  }

  function setLoading(text, progress = null) {
    loading.textContent = text;
    loadingProgress.hidden = progress === null;
    if (progress !== null) loadingProgress.value = Math.max(0, Math.min(100, progress));
  }

  function withTimeout(promise, milliseconds, messageText, onTimeout) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = timers.setTimeout(() => {
        try {
          onTimeout?.();
        } finally {
          reject(new TimeoutError(messageText));
        }
      }, milliseconds);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => timers.clearTimeout(timer));
  }

  async function fetchJson(url, options, task, timeoutMs, timeoutMessage) {
    const controller = new AbortController();
    let timedOut = false;
    const abortForTask = () => controller.abort();
    task.controller.signal.addEventListener("abort", abortForTask, { once: true });
    const timer = timers.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetchImpl(url, { ...options, signal: controller.signal });
      let data;
      try {
        data = await response.json();
      } catch {
        throw new ApiError(response.status, "The server returned an invalid response.");
      }
      if (!response.ok) throw new ApiError(response.status, data?.error || `Request failed (${response.status}).`);
      return data;
    } catch (failure) {
      if (task.controller.signal.aborted && !timedOut) throw failure;
      if (timedOut) throw new TimeoutError(timeoutMessage);
      throw failure;
    } finally {
      timers.clearTimeout(timer);
      task.controller.signal.removeEventListener("abort", abortForTask);
    }
  }

  async function getAnalysisConfig(task) {
    if (!configPromise) {
      const pending = fetchJson(
        "/api/analysis-config",
        { method: "GET" },
        task,
        timeout.config,
        "Loading the analysis configuration timed out.",
      );
      const wrapped = pending.catch((failure) => {
        if (configPromise === wrapped) configPromise = null;
        throw failure;
      });
      configPromise = wrapped;
    }
    return configPromise;
  }

  async function getEngine(modelId, task) {
    if (engine) return engine;
    if (!enginePromise) {
      const record = { promise: null };
      const rawInitialization = Promise.resolve().then(async () => {
        const adapter = await getGpu()?.requestAdapter();
        if (!adapter) throw new Error("WebGPU is unavailable in this browser or device.");
        const webllm = await loadWebLLM();
        return webllm.CreateMLCEngine(modelId, {
          initProgressCallback: (progressInfo) => {
            if (enginePromise !== record || !isCurrent(task)) return;
            const progress = Number.isFinite(progressInfo?.progress) ? progressInfo.progress * 100 : null;
            setLoading(progressInfo?.text || "Downloading and loading the local AI model...", progress);
          },
        });
      });
      record.promise = rawInitialization.then((initializedEngine) => {
        if (enginePromise !== record) {
          try { initializedEngine?.unload?.(); } catch {}
          throw new Error("Model initialization was cancelled.");
        }
        engine = initializedEngine;
        return initializedEngine;
      });
      enginePromise = record;
    }

    const record = enginePromise;
    try {
      return await withTimeout(
        record.promise,
        timeout.model,
        "Loading the local AI model timed out.",
        () => { if (enginePromise === record) enginePromise = null; },
      );
    } catch (failure) {
      if (enginePromise === record) enginePromise = null;
      throw failure;
    }
  }

  function appendText(parent, tagName, className, text) {
    const element = documentRef.createElement(tagName);
    if (className) element.className = className;
    element.textContent = text ?? "";
    parent.append(element);
    return element;
  }

  function renderRequirements(kind, requirements) {
    const entries = Array.isArray(requirements) ? requirements : [];
    const list = get(`#${kind}-list`);
    const empty = get(`[data-empty="${kind}"]`);
    get(`#${kind}-count`).textContent = String(entries.length);
    get(`#${kind}-label`).textContent = entries.length === 1 ? "item" : "items";
    list.replaceChildren();
    empty.hidden = entries.length > 0;

    for (const item of entries) {
      const row = documentRef.createElement("li");
      row.className = "requirement-item";
      appendText(row, "p", "requirement-name", item?.requirement);
      if (item?.evidence) appendText(row, "p", "requirement-evidence", item.evidence);
      if (item?.reason) appendText(row, "p", "requirement-detail", item.reason);
      list.append(row);
    }
  }

  function renderAnalysis(data, note = "") {
    original.textContent = data?.original_text ?? "";
    const isFallback = data?.analysis_mode === "fallback";
    analysis.dataset.mode = isFallback ? "fallback" : "ai";
    get("#analysis-mode").textContent = isFallback ? "Rule-based fallback analysis" : "AI analysis";
    get("#project-type").textContent = data?.project_type ?? "Not specified";
    renderRequirements("confirmed", data?.confirmed);
    renderRequirements("unclear", data?.unclear);
    renderRequirements("missing", data?.missing);
    const noteElement = get("#analysis-note");
    if (noteElement) {
      noteElement.textContent = note;
      noteElement.hidden = !note;
    }
    analysis.hidden = false;
  }

  function isCurrent(task) {
    return activeTask === task && task.id === requestToken;
  }

  function interruptEngine() {
    try { engine?.interruptGenerate?.(); } catch {}
  }

  function validateRawAnalysis(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (failure) {
      throw new MalformedOutputError(`Invalid JSON: ${failure.message}`);
    }
    if (!isPlainAnalysisObject(parsed)) {
      throw new MalformedOutputError("Expected a plain object with exactly project_type, confirmed, unclear, and missing; project_type must be non-empty and the other values must be arrays.");
    }
    return parsed;
  }

  async function validateGeneratedAnalysis(requestText, rawText, task) {
    const parsed = validateRawAnalysis(rawText);
    try {
      return await fetchJson(
        "/api/validate-analysis",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ request_text: requestText, analysis: parsed }),
        },
        task,
        timeout.validation,
        "Analysis validation timed out.",
      );
    } catch (failure) {
      if (failure instanceof ApiError && [400, 422].includes(failure.status)) {
        throw new ValidationRejectionError(`Validation rejected the analysis: ${failure.message}`);
      }
      throw failure;
    }
  }

  async function getFallbackAnalysis(requestText, task, note) {
    setLoading(note || "Using rule-based fallback analysis...");
    return fetchJson(
      "/api/fallback-analysis",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request_text: requestText }),
      },
      task,
      timeout.fallback,
      "The fallback analysis request timed out.",
    );
  }

  async function generateAndValidate(requestText, config, model, task) {
    const baseMessages = [
      { role: "system", content: config.system_prompt },
      { role: "user", content: requestText },
    ];
    let correction = null;
    let previousRaw = "";

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!isCurrent(task)) return null;
      const messages = correction
        ? [
          ...baseMessages,
          { role: "assistant", content: previousRaw },
          { role: "user", content: `Correct the JSON response. ${correction} Return only a valid JSON object with exactly project_type, confirmed, unclear, and missing.` },
        ]
        : baseMessages;

      let completion;
      try {
        setLoading(attempt === 0 ? "Analysing the request with local AI..." : "Correcting the AI response...");
        completion = await withTimeout(
          model.chat.completions.create({
            messages,
            temperature: 0,
            max_tokens: 1024,
            response_format: { type: "json_object", schema: JSON.stringify(config.json_schema) },
          }),
          timeout.generation,
          "Local AI generation timed out.",
          interruptEngine,
        );
      } catch (failure) {
        if (failure instanceof TimeoutError) interruptEngine();
        throw failure;
      }
      if (!isCurrent(task)) return null;

      previousRaw = completion?.choices?.[0]?.message?.content;
      if (typeof previousRaw !== "string") throw new MalformedOutputError("The model returned no JSON text.");
      try {
        return await validateGeneratedAnalysis(requestText, previousRaw, task);
      } catch (failure) {
        if (failure instanceof MalformedOutputError || failure instanceof ValidationRejectionError) {
          if (attempt === 0) {
            correction = failure.message;
            continue;
          }
        }
        throw failure;
      }
    }
    throw new Error("The AI response could not be validated.");
  }

  async function runAnalysis(requestText, task) {
    let fallbackNote = "Local AI analysis was unavailable; showing rule-based fallback results.";
    try {
      setLoading("Preparing local AI analysis...");
      const config = await getAnalysisConfig(task);
      if (!isCurrent(task)) return;
      if (config.model_id !== MODEL_ID) throw new Error("The configured local model is unavailable.");

      const estimatedTokens = estimateInputTokens(config.system_prompt) + estimateInputTokens(requestText) + 512;
      if (estimatedTokens > safeInputTokens) {
        fallbackNote = "This request is too large for the safe local AI input budget, so rule-based fallback was used.";
        throw new Error(fallbackNote);
      }

      setLoading("Checking WebGPU and preparing the local model...");
      let model;
      try {
        model = await getEngine(config.model_id, task);
      } catch (failure) {
        fallbackNote = failure.message || fallbackNote;
        throw failure;
      }
      if (!isCurrent(task)) return;

      const validated = await generateAndValidate(requestText, config, model, task);
      if (!isCurrent(task)) return;
      if (validated) renderAnalysis(validated);
    } catch (failure) {
      if (!isCurrent(task)) return;
      if (failure instanceof TimeoutError) fallbackNote = failure.message;
      else if (failure instanceof ValidationRejectionError || failure instanceof MalformedOutputError) fallbackNote = failure.message;
      else if (failure?.message && fallbackNote === "Local AI analysis was unavailable; showing rule-based fallback results.") {
        fallbackNote = `${failure.message} Rule-based fallback was used.`;
      }
      try {
        const fallback = await getFallbackAnalysis(requestText, task, fallbackNote);
        if (isCurrent(task)) renderAnalysis(fallback, fallbackNote);
      } catch (fallbackFailure) {
        if (!isCurrent(task)) return;
        error.textContent = `Analysis failed: ${fallbackFailure.message || "Please try again."}`;
      }
    }
  }

  function clear() {
    requestToken += 1;
    const staleTask = activeTask;
    activeTask = null;
    if (staleTask) {
      staleTask.controller.abort();
      interruptEngine();
      enginePromise = null;
      configPromise = null;
    }
    message.value = "";
    updateCount();
    clearResponse();
    setLoading("");
    controls.disabled = false;
    clearButton.disabled = false;
    loadingProgress.hidden = true;
    message.focus();
  }

  async function submit(requestText = message.value) {
    if (activeTask) return;
    clearResponse();
    if (!requestText.trim()) {
      error.textContent = "Enter the client request before analysing it.";
      message.focus();
      return;
    }
    message.value = requestText;
    updateCount();
    const task = { id: ++requestToken, controller: new AbortController() };
    activeTask = task;
    controls.disabled = true;
    clearButton.disabled = false;
    setLoading("Preparing local AI analysis...");
    try {
      await runAnalysis(requestText, task);
    } finally {
      if (activeTask === task && isCurrent(task)) {
        activeTask = null;
        controls.disabled = false;
        setLoading("");
        if (documentRef.activeElement === documentRef.body) {
          (error.textContent ? message : form.querySelector('button[type="submit"]')).focus();
        }
      }
    }
  }

  message.addEventListener("input", updateCount);
  form.addEventListener("reset", (event) => {
    event.preventDefault();
    clear();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });
  updateCount();

  return { clear, submit, renderAnalysis, getEngineState: () => ({ engine, enginePromise }) };
}

if (typeof document !== "undefined") {
  createAnalysisController({ documentRef: document });
}
