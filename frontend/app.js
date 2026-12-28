// Sample response fixture. Replace this constant with the API response later.
const SAMPLE_ANALYSIS = {
  original_text: "I need a bakery website. It should be affordable.",
  analysis_mode: "ai",
  project_type: "Bakery website",
  confirmed: [
    {
      requirement: "Bakery website",
      evidence: "I need a bakery website.",
    },
  ],
  unclear: [
    {
      requirement: "Budget",
      evidence: "affordable",
      reason: "Exact budget is not specified.",
    },
  ],
  missing: [
    {
      requirement: "Online ordering",
      reason: "Ordering functionality is not specified.",
    },
    {
      requirement: "Project deadline",
      reason: "No completion date is provided.",
    },
  ],
};

const form = document.querySelector("#request-form");
const controls = document.querySelector("#controls");
const message = document.querySelector("#message");
const count = document.querySelector("#count");
const original = document.querySelector("#original");
const error = document.querySelector("#error");
const loading = document.querySelector("#loading");
const analysis = document.querySelector("#analysis");

function updateCount() {
  count.textContent = message.value.length.toLocaleString("en-US") + " / 10,000";
}

function clearResponse() {
  original.textContent = "";
  error.textContent = "";
  analysis.hidden = true;
}

function appendText(parent, tagName, className, text) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  element.textContent = text ?? "";
  parent.append(element);
  return element;
}

function renderRequirements(kind, requirements) {
  const safeRequirements = Array.isArray(requirements) ? requirements : [];
  const list = document.querySelector(`#${kind}-list`);
  const empty = document.querySelector(`[data-empty="${kind}"]`);
  document.querySelector(`#${kind}-count`).textContent = String(safeRequirements.length);
  list.replaceChildren();
  empty.hidden = safeRequirements.length > 0;

  for (const item of safeRequirements) {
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
  document.querySelector("#analysis-mode").textContent = "Sample data · not live AI";
  document.querySelector("#project-type").textContent = data?.project_type ?? "Not specified";
  renderRequirements("confirmed", data?.confirmed);
  renderRequirements("unclear", data?.unclear);
  renderRequirements("missing", data?.missing);
  analysis.hidden = false;
}

message.addEventListener("input", updateCount);
updateCount();

form.addEventListener("reset", (event) => {
  event.preventDefault();
  message.value = "";
  updateCount();
  clearResponse();
  loading.textContent = "";
  message.focus();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (controls.disabled) return;

  clearResponse();
  if (!message.value.trim()) {
    error.textContent = "Enter the client request before analysing it.";
    message.focus();
    return;
  }

  controls.disabled = true;
  loading.textContent = "Loading sample analysis...";

  try {
    // Preserve the user's submitted text while using the sample requirement data.
    const data = { ...SAMPLE_ANALYSIS, original_text: message.value };
    await new Promise((resolve) => window.setTimeout(resolve, 250));
    if (typeof data.original_text !== "string") {
      throw new TypeError("Invalid sample response");
    }
    renderAnalysis(data);
  } catch (failure) {
    clearResponse();
    error.textContent = "The analysis could not be displayed. Please try again.";
  } finally {
    loading.textContent = "";
    controls.disabled = false;
    if (document.activeElement === document.body) {
      (error.textContent ? message : form.querySelector('button[type="submit"]')).focus();
    }
  }
});
