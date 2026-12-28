const form = document.querySelector("#request-form");
const controls = document.querySelector("#controls");
const message = document.querySelector("#message");
const count = document.querySelector("#count");
const original = document.querySelector("#original");
const error = document.querySelector("#error");
const loading = document.querySelector("#loading");

function updateCount() {
  count.textContent = message.value.length.toLocaleString("en-US") + " / 10,000";
}

function clearResponse() {
  original.textContent = "";
  error.textContent = "";
}

message.addEventListener("input", updateCount);
updateCount();

form.addEventListener("reset", (event) => {
  event.preventDefault();
  message.value = "";
  updateCount();
  clearResponse();
  message.focus();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (controls.disabled) return;

  clearResponse();
  controls.disabled = true;
  loading.textContent = "Analysing request…";

  try {
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_text: message.value }),
    });
    const data = await response.json();

    if (response.status === 200 && typeof data?.original_text === "string") {
      original.textContent = data.original_text;
    } else {
      error.textContent = data?.error || "The server could not process the request.";
    }
  } catch (failure) {
    error.textContent = failure instanceof SyntaxError
      ? "The server returned an invalid response. Please try again."
      : "Could not reach the server. Check your connection and try again.";
  } finally {
    loading.textContent = "";
    controls.disabled = false;
    if (document.activeElement === document.body) {
      (error.textContent ? message : form.querySelector('button[type="submit"]')).focus();
    }
  }
});
