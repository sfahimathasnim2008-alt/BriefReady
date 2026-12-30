export function createResponseReview({ documentRef, repository, sessionIsCurrent, onProjectChanged }) {
  const get = name => documentRef.querySelector(`#response-review-${name}`);
  const dialog = get("dialog");
  if (!dialog || !repository.listClientResponses) return null;
  const status = get("status");
  const counts = get("counts");
  const list = get("list");
  const closeButton = get("close");
  const more = get("more");
  const reload = get("reload");
  let current = null;

  function isCurrent(entry) {
    return current === entry && sessionIsCurrent(entry.session);
  }

  function reset(restoreFocus = false) {
    const previous = current;
    current = null;
    if (dialog.open && typeof dialog.close === "function") dialog.close();
    dialog.open = false;
    dialog.hidden = true;
    status.textContent = "";
    counts.textContent = "";
    list.replaceChildren();
    more.hidden = true;
    closeButton.disabled = false;
    if (restoreFocus) previous?.trigger?.focus();
  }

  function node(tag, text = "") {
    const element = documentRef.createElement(tag);
    element.textContent = text;
    return element;
  }

  function button(label, run) {
    const element = node("button", label);
    element.type = "button";
    element.addEventListener("click", run);
    return element;
  }

  function renderAnswer(entry, response, answer) {
    const card = node("article");
    card.className = "response-review-card";
    card.append(node("h3", answer.question), node("h4", "Client answer"), node("p", answer.answer));
    card.append(node("p", `Status: ${answer.status}${answer.stale ? " · outdated" : ""}`));
    if (!answer.requirements.length) card.append(node("p", "No linked requirements."));
    const inputs = [];
    for (const requirement of answer.requirements) {
      card.append(node("h4", "Original requirement"), node("p", requirement.requirement));
      if (answer.status !== "pending") {
        const applied = answer.changes.find(item => item.requirement_id === requirement.id);
        if (applied) card.append(node("h4", "Applied change"), node("p", applied.requirement));
        continue;
      }
      const label = node("label", "Proposed change (leave blank to keep this requirement)");
      const input = node("textarea");
      input.value = entry.drafts.get(`${response.id}:${answer.question_id}:${requirement.id}`) ?? answer.answer;
      input.disabled = answer.stale;
      input.rows = 3;
      input.addEventListener("input", () => {
        entry.drafts.set(`${response.id}:${answer.question_id}:${requirement.id}`, input.value);
      });
      label.append(input);
      card.append(label);
      inputs.push({ id: requirement.id, input });
    }
    if (answer.status === "pending") {
      const actions = node("div");
      actions.className = "response-review-actions";
      const accept = button(answer.requirements.length ? "Accept and Apply" : "Accept without brief changes",
        () => { void decide(entry, response, answer, "accepted", inputs); });
      accept.disabled = answer.stale;
      actions.append(accept, button("Reject", () => { void decide(entry, response, answer, "rejected", []); }));
      card.append(actions);
    }
    return card;
  }

  function render(entry) {
    list.replaceChildren();
    for (const response of entry.items) {
      const group = node("li");
      group.append(node("p", `Submitted ${new Date(response.created_at).toLocaleString()}`));
      for (const answer of response.answers) group.append(renderAnswer(entry, response, answer));
      list.append(group);
    }
    counts.textContent = `${entry.counts.pending} pending · ${entry.counts.accepted} accepted · ${entry.counts.rejected} rejected`;
    more.hidden = !entry.cursor;
  }

  async function load(entry, append = false, notice = "") {
    if (!isCurrent(entry) || entry.busy) return;
    entry.busy = true;
    status.textContent = "Loading client responses…";
    try {
      const page = await repository.listClientResponses(entry.session, entry.projectId, append ? entry.cursor : null);
      if (!isCurrent(entry)) return;
      entry.items = append ? [...entry.items, ...page.responses] : page.responses;
      entry.counts = page.counts;
      entry.cursor = page.next_cursor;
      render(entry);
      status.textContent = notice || (entry.items.length ? "" : "No client responses yet.");
    } catch (failure) {
      if (isCurrent(entry)) status.textContent = [notice, failure.message || "Could not load client responses."].filter(Boolean).join(" ");
    } finally {
      if (isCurrent(entry)) entry.busy = false;
    }
  }

  async function decide(entry, response, answer, decision, inputs) {
    if (!isCurrent(entry) || entry.busy || (decision === "accepted" && answer.stale)) return;
    const changes = inputs.filter(({ input }) => input.value.trim())
      .map(({ id, input }) => ({ requirement_id: id, requirement: input.value }));
    if ((inputs.length && !changes.length) || changes.some(item => [...item.requirement].length > 2000)) {
      status.textContent = "Enter a proposed change of up to 2,000 characters for at least one linked requirement.";
      return;
    }
    entry.busy = true;
    closeButton.disabled = true;
    status.textContent = "Saving review…";
    let notice = "";
    try {
      const result = await repository.decideClientAnswer(entry.session, entry.projectId, response.id,
        answer.question_id, { decision, changes });
      if (!isCurrent(entry)) return;
      answer.status = result.status;
      answer.changes = changes;
      entry.counts = result.counts;
      if (decision === "accepted" && changes.length) {
        onProjectChanged(entry.projectId, result.project_updated_at);
        notice = "Answer accepted and saved to the project brief.";
      } else {
        notice = decision === "accepted" ? "Answer accepted without brief changes." : "Answer rejected.";
      }
      render(entry);
    } catch (failure) {
      if (isCurrent(entry)) status.textContent = failure.message || "Could not save the review.";
    } finally {
      if (isCurrent(entry)) {
        entry.busy = false;
        closeButton.disabled = false;
      }
    }
    if (notice && isCurrent(entry)) await load(entry, false, notice);
  }

  function dismiss() {
    if (!closeButton.disabled) reset(true);
  }

  closeButton.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
  dialog.addEventListener("click", event => { if (event.target === dialog) dismiss(); });
  reload.addEventListener("click", () => { if (current) void load(current); });
  more.addEventListener("click", () => { if (current?.cursor) void load(current, true); });

  return {
    reset,
    open(projectId, session, trigger) {
      if (current || !sessionIsCurrent(session)) return;
      current = { projectId, session, trigger, busy: false, items: [], drafts: new Map(), cursor: null };
      dialog.hidden = false;
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.open = true;
      void load(current);
    },
  };
}
