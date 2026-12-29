export const WEBLLM_CDN = "https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/+esm";
export const MODEL_ID = "Qwen2.5-3B-Instruct-q4f16_1-MLC";
export const SAFE_MODEL_INPUT_TOKENS = 4096;
export const MAX_OUTPUT_TOKENS = 1024;
const PROMPT_SAFETY_TOKENS = 512;
const DEFAULT_TIMEOUTS = {
  config: 20_000,
  model: 10 * 60_000,
  generation: 90_000,
  validation: 20_000,
  fallback: 20_000,
  engineWait: 2_000,
  cleanup: 250,
};

class TimeoutError extends Error {}
class MalformedOutputError extends Error {}
class ValidationRejectionError extends Error {}
class OversizedPromptError extends Error {}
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
  windowRef = globalThis.window,
  sessionStorageRef = globalThis.sessionStorage,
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
  const briefSection = get("#editable-brief");
  const briefStatus = get("#brief-status");
  const briefFields = {
    title: get("#brief-title"),
    project_type: get("#brief-project-type"),
    summary: get("#brief-summary"),
  };
  const clearButton = get("#clear-button");
  const unresponsiveNotice = get("#unresponsive-notice");
  const restartButton = get("#restart-ai-button");
  const pendingRequestKey = "briefready_pending_request";

  let configPromise = null;
  let engineInitialization = null;
  let engine = null;
  let activeGenerationPromise = null;
  let requestToken = 0;
  let activeTask = null;
  let engineUnresponsive = false;
  let briefState = null;
  let analysisBriefState = null;

  function markEngineUnresponsive() {
    engineUnresponsive = true;
    if (unresponsiveNotice) unresponsiveNotice.hidden = false;
  }

  if (sessionStorageRef) {
    const pendingRequest = sessionStorageRef.getItem(pendingRequestKey);
    if (pendingRequest !== null) {
      message.value = pendingRequest;
      sessionStorageRef.removeItem(pendingRequestKey);
      updateCount();
    }
  }
  restartButton?.addEventListener("click", () => {
    if (sessionStorageRef) sessionStorageRef.setItem(pendingRequestKey, message.value);
    windowRef?.location?.reload();
  });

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
    resetBriefState();
  }

  function copyBriefState(state) {
    return state ? {
      title: state.title,
      project_type: state.project_type,
      summary: state.summary,
      confirmed: [...state.confirmed],
      unclear: [...state.unclear],
      missing: [...state.missing],
    } : null;
  }

  function updateBriefStatus() {
    if (!briefState || !briefStatus) return;
    const edited = JSON.stringify(briefState) !== JSON.stringify(analysisBriefState);
    briefStatus.textContent = edited ? "Edited" : "From analysis";
    briefStatus.dataset.edited = String(edited);
  }

  function renderBriefItems(kind) {
    const list = get(`#brief-${kind}-list`);
    if (!list || !briefState) return;
    list.replaceChildren();
    briefState[kind].forEach((text, index) => {
      const row = documentRef.createElement("li");
      row.className = "brief-item-row";
      const input = documentRef.createElement("input");
      input.className = "brief-item-input";
      input.type = "text";
      input.value = text;
      input.setAttribute("aria-label", `${kind} item ${index + 1}`);
      input.addEventListener("input", () => {
        briefState[kind][index] = input.value;
        updateBriefStatus();
      });
      const remove = documentRef.createElement("button");
      remove.className = "brief-remove";
      remove.type = "button";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${kind} item ${index + 1}`);
      remove.addEventListener("click", () => {
        briefState[kind].splice(index, 1);
        renderBriefItems(kind);
        updateBriefStatus();
      });
      row.append(input, remove);
      list.append(row);
    });
  }

  function renderBrief() {
    if (!briefState || !briefSection) return;
    briefSection.hidden = false;
    for (const field of Object.keys(briefFields)) {
      if (briefFields[field]) briefFields[field].value = briefState[field];
    }
    for (const kind of ["confirmed", "unclear", "missing"]) renderBriefItems(kind);
    updateBriefStatus();
  }

  function populateBrief(data) {
    const projectType = typeof data?.project_type === "string" ? data.project_type : "Project";
    const state = {
      title: `${projectType} Project Brief`,
      project_type: projectType,
      summary: data?.original_text ?? "",
      confirmed: (Array.isArray(data?.confirmed) ? data.confirmed : []).map((item) => typeof item === "string" ? item : item?.requirement ?? ""),
      unclear: (Array.isArray(data?.unclear) ? data.unclear : []).map((item) => typeof item === "string" ? item : item?.requirement ?? ""),
      missing: (Array.isArray(data?.missing) ? data.missing : []).map((item) => typeof item === "string" ? item : item?.requirement ?? ""),
    };
    analysisBriefState = copyBriefState(state);
    briefState = copyBriefState(state);
    renderBrief();
  }

  function resetBriefState() {
    briefState = null;
    analysisBriefState = null;
    if (briefSection) briefSection.hidden = true;
    for (const field of Object.values(briefFields)) if (field) field.value = "";
    for (const kind of ["confirmed", "unclear", "missing"]) {
      const list = get(`#brief-${kind}-list`);
      if (list) list.replaceChildren();
    }
    if (briefStatus) {
      briefStatus.textContent = "From analysis";
      briefStatus.dataset.edited = "false";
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
        reject(new TimeoutError(messageText));
        try { Promise.resolve(onTimeout?.()).catch(() => {}); } catch {}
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

  async function safelyInterrupt(targetEngine = engine) {
    if (typeof targetEngine?.interruptGenerate !== "function") return;
    let interruptWork;
    try { interruptWork = Promise.resolve(targetEngine.interruptGenerate()); } catch { return; }
    try {
      await withTimeout(interruptWork, timeout.cleanup, "Engine interruption timed out.");
    } catch {}
  }

  async function safelyUnload(targetEngine) {
    if (typeof targetEngine?.unload !== "function") return;
    let unloadWork;
    try { unloadWork = Promise.resolve(targetEngine.unload()); } catch { return; }
    try {
      await withTimeout(unloadWork, timeout.cleanup, "Engine unload timed out.");
    } catch {}
  }

  async function getEngine(modelId, task) {
    if (engine) return engine;
    while (engineInitialization) {
      const previous = engineInitialization;
      try {
        await withTimeout(previous.done, timeout.engineWait, "A previous model initialization is still settling.");
      } catch (failure) {
        if (failure instanceof TimeoutError) markEngineUnresponsive();
        throw failure;
      }
      if (!isCurrent(task)) return null;
      if (engine) return engine;
    }

    let resolveDone;
    const record = {
      owner: task,
      cancelled: false,
      done: new Promise((resolve) => { resolveDone = resolve; }),
    };
    engineInitialization = record;
    const initialization = Promise.resolve().then(async () => {
      const adapter = await getGpu()?.requestAdapter();
      if (record.cancelled || !isCurrent(task)) throw new Error("Model initialization was cancelled.");
      if (!adapter) throw new Error("WebGPU is unavailable in this browser or device.");
      const webllm = await loadWebLLM();
      if (record.cancelled || !isCurrent(task)) throw new Error("Model initialization was cancelled.");
      return webllm.CreateMLCEngine(modelId, {
        initProgressCallback: (progressInfo) => {
          if (engineInitialization !== record || record.cancelled || !isCurrent(task)) return;
          const progress = Number.isFinite(progressInfo?.progress) ? progressInfo.progress * 100 : null;
          setLoading(progressInfo?.text || "Downloading and loading the local AI model...", progress);
        },
      });
    });
    record.promise = initialization.then(async (initializedEngine) => {
      if (engineInitialization !== record || record.cancelled || !isCurrent(task)) {
        await safelyUnload(initializedEngine);
        throw new Error("Model initialization was cancelled.");
      }
      engine = initializedEngine;
      return initializedEngine;
    }).finally(() => {
      if (engineInitialization === record) engineInitialization = null;
      resolveDone();
    });

    try {
      return await withTimeout(
        record.promise,
        timeout.model,
        "Loading the local AI model timed out.",
        () => { record.cancelled = true; },
      );
    } catch (failure) {
      record.cancelled = true;
      if (failure instanceof TimeoutError) markEngineUnresponsive();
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
    populateBrief(data);
  }

  function isCurrent(task) {
    return activeTask === task && task.id === requestToken;
  }

  function validateSchemaValue(value, schema, path = "analysis") {
    if (!schema || typeof schema !== "object") return;
    if (schema.type === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
        throw new MalformedOutputError(`${path} must be a plain object.`);
      }
      for (const key of schema.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) throw new MalformedOutputError(`${path}.${key} is required.`);
      }
      for (const [key, fieldValue] of Object.entries(value)) {
        const fieldSchema = schema.properties?.[key];
        if (!fieldSchema && schema.additionalProperties === false) {
          throw new MalformedOutputError(`${path}.${key} is not allowed.`);
        }
        if (fieldSchema) validateSchemaValue(fieldValue, fieldSchema, `${path}.${key}`);
      }
    } else if (schema.type === "array") {
      if (!Array.isArray(value)) throw new MalformedOutputError(`${path} must be an array.`);
      if (schema.items) value.forEach((item, index) => validateSchemaValue(item, schema.items, `${path}[${index}]`));
    } else if (schema.type === "string") {
      if (typeof value !== "string") throw new MalformedOutputError(`${path} must be a string.`);
      if (schema.minLength && value.length < schema.minLength) {
        throw new MalformedOutputError(`${path} must contain at least ${schema.minLength} character(s).`);
      }
    } else if (schema.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new MalformedOutputError(`${path} must be a finite number.`);
    } else if (schema.type === "integer" && !Number.isInteger(value)) {
      throw new MalformedOutputError(`${path} must be an integer.`);
    } else if (schema.type === "boolean" && typeof value !== "boolean") {
      throw new MalformedOutputError(`${path} must be a boolean.`);
    }
  }

  function validateRawAnalysis(rawText, jsonSchema) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (failure) {
      throw new MalformedOutputError(`Invalid JSON: ${failure.message}`);
    }
    if (!isPlainAnalysisObject(parsed)) {
      throw new MalformedOutputError("Expected a plain object with exactly project_type, confirmed, unclear, and missing; project_type must be non-empty and the other values must be arrays.");
    }
    validateSchemaValue(parsed, jsonSchema);
    return parsed;
  }

  async function validateGeneratedAnalysis(requestText, rawText, jsonSchema, task) {
    const parsed = validateRawAnalysis(rawText, jsonSchema);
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

  function assertPromptBudget(messages) {
    const promptTokens = messages.reduce((total, entry) => total + estimateInputTokens(entry.content || ""), 0);
    const totalTokens = promptTokens + PROMPT_SAFETY_TOKENS + MAX_OUTPUT_TOKENS;
    if (totalTokens > safeInputTokens) {
      throw new OversizedPromptError(`The local AI prompt needs about ${totalTokens} tokens including its output reserve; the safe budget is ${safeInputTokens}.`);
    }
  }

  async function waitForEngineIdle(task) {
    const previous = activeGenerationPromise;
    if (!previous) return;
    try {
      await withTimeout(previous.done, timeout.engineWait, "The local AI engine is still finishing an earlier request.");
    } catch (failure) {
      if (!isCurrent(task)) return;
      if (failure instanceof TimeoutError) markEngineUnresponsive();
      throw failure;
    }
  }

  function startGeneration(model, messages, jsonSchema) {
    let resolveDone;
    const record = { done: new Promise((resolve) => { resolveDone = resolve; }) };
    const operation = Promise.resolve().then(() => model.chat.completions.create({
      messages,
      temperature: 0,
      max_tokens: MAX_OUTPUT_TOKENS,
      response_format: { type: "json_object", schema: JSON.stringify(jsonSchema) },
    }));
    record.operation = operation;
    activeGenerationPromise = record;
    const finish = () => {
      if (activeGenerationPromise === record) activeGenerationPromise = null;
      resolveDone();
    };
    operation.then(finish, finish);
    return operation;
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

      assertPromptBudget(messages);
      await waitForEngineIdle(task);
      if (!isCurrent(task)) return null;

      let completion;
      try {
        setLoading(attempt === 0 ? "Analysing the request with local AI..." : "Correcting the AI response...");
        completion = await withTimeout(
          startGeneration(model, messages, config.json_schema),
          timeout.generation,
          "Local AI generation timed out.",
          () => safelyInterrupt(engine),
        );
      } catch (failure) {
        if (failure instanceof TimeoutError) markEngineUnresponsive();
        throw failure;
      }
      if (!isCurrent(task)) return null;

      try {
        const choice = completion?.choices?.[0];
        previousRaw = choice?.message?.content;
        if (choice?.finish_reason === "length") {
          throw new MalformedOutputError("The model output was truncated at the output token limit.");
        }
        if (typeof previousRaw !== "string") throw new MalformedOutputError("The model returned no JSON text.");
        return await validateGeneratedAnalysis(requestText, previousRaw, config.json_schema, task);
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
    let fallbackNote = engineUnresponsive
      ? "The AI engine became unresponsive. Rule-based fallback results are being used."
      : "Local AI analysis was unavailable; showing rule-based fallback results.";
    try {
      if (engineUnresponsive) throw new Error(fallbackNote);
      setLoading("Preparing local AI analysis...");
      const config = await getAnalysisConfig(task);
      if (!isCurrent(task)) return;
      if (config.model_id !== MODEL_ID) throw new Error("The configured local model is unavailable.");

      const initialMessages = [
        { role: "system", content: config.system_prompt },
        { role: "user", content: requestText },
      ];
      try {
        assertPromptBudget(initialMessages);
      } catch (failure) {
        if (!(failure instanceof OversizedPromptError)) throw failure;
        fallbackNote = "This request is too large for the safe local AI input budget, so rule-based fallback was used.";
        throw failure;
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
      if (engineUnresponsive) fallbackNote = "The AI engine became unresponsive. Rule-based fallback results are being used.";
      else if (failure instanceof TimeoutError) fallbackNote = failure.message;
      else if (failure instanceof ValidationRejectionError || failure instanceof MalformedOutputError) fallbackNote = failure.message;
      else if (failure instanceof OversizedPromptError) fallbackNote = `This request is too large for the safe local AI input budget. ${failure.message} Rule-based fallback was used.`;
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
      void safelyInterrupt(engine);
      if (engineInitialization) engineInitialization.cancelled = true;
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
  for (const field of Object.keys(briefFields)) {
    briefFields[field]?.addEventListener("input", () => {
      if (!briefState) return;
      briefState[field] = briefFields[field].value;
      updateBriefStatus();
    });
  }
  for (const kind of ["confirmed", "unclear", "missing"]) {
    get(`#add-${kind}-item`)?.addEventListener("click", () => {
      if (!briefState) return;
      briefState[kind].push("");
      renderBriefItems(kind);
      updateBriefStatus();
      const list = get(`#brief-${kind}-list`);
      const lastRow = list?.children?.[list.children.length - 1];
      lastRow?.querySelector("input")?.focus();
    });
  }
  get("#reset-brief-button")?.addEventListener("click", () => {
    if (!analysisBriefState) return;
    briefState = copyBriefState(analysisBriefState);
    renderBrief();
  });
  form.addEventListener("reset", (event) => {
    event.preventDefault();
    clear();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });
  updateCount();

  return {
    clear,
    submit,
    renderAnalysis,
    getBriefState: () => copyBriefState(briefState),
    getEngineState: () => ({ engine, engineInitialization, activeGenerationPromise }),
  };
}

if (typeof document !== "undefined") {
  createAnalysisController({ documentRef: document });
}
