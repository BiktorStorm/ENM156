"use strict";

// The web GUI: the browser version of the App class in GUI.py. #
//
// webGUI.py serves this page and holds the schedule. Every change is sent
// as an action (see call) and the server answers with the whole state for
// the date on show, which applyState draws: machines, processes, chart,
// stat tiles and the optimisation proposal. The page keeps only what the
// user is doing right now: selections, the clicked start time, the forms.
//
// Optimize day only proposes new start times: the processes that would
// move are drawn as dashed outlines and nothing changes until the proposal
// is accepted. Rejecting it (or changing the schedule) throws it away.
// Light, dark or system appearance is remembered in the browser.

const NO_DEADLINE = "No deadline";
const APPEARANCE_KEY = "scheduleOptimizer.appearance";

// Stat tiles: key, name, palette colour of the stripe
const STAT_TILES = [["peak", "Peak power", "accent"],
                    ["peakTime", "Peak at", "warning"],
                    ["own", "Own energy", "success"],
                    ["over", "Quarters over cap.", "danger"]];

const INFO = {
  afterHours: ["After hours",
    "After-hours machines must start within the working hours, but may then keep " +
    "running through lunch and after closing (until 24:00).\n\nClick the box in the " +
    "After hours column to change it for a machine that is already added."],
  newProcess: ["New process",
    "Click the chart to pick a start time.\n\nDue by is the latest time the process " +
    "may finish. The list only shows times after the chosen start and length.\n\n" +
    "A machine runs one process at a time, so overlapping processes on the same " +
    "machine are refused."],
  processes: ["Processes",
    "Select a process to edit it. Earlier / Later move it 15 minutes, or drag it in " +
    "the chart. Delete or Backspace removes the selected process.\n\nBlue rows would " +
    "be moved by the current optimisation proposal. Red rows break a rule: outside " +
    "the working hours, after their deadline or at the same time as another process " +
    "on the machine."],
  maxShift: ["Max shift",
    "How many quarters (15 min) each process may move from where it is now.\n\n" +
    "Optimize day only proposes changes: they are drawn as dashed outlines and " +
    "nothing moves until you press Accept. Pressing it again starts from the real " +
    "schedule, so the shift never adds up."],
  hours: ["Working hours",
    "Processes have to run inside the working hours and not during lunch. " +
    "After-hours machines only have to start inside them.\n\nLeave lunch empty for no lunch."],
  chart: ["Power over the day",
    "Hover to inspect a quarter. Click empty space to pick the start of a new " +
    "process, drag a process to move it and right-click it to remove it.\n\n" +
    "Dashed outlines show where an optimisation proposal would move processes. " +
    "The red dashed line is the deadline of the selected process."],
};

const $ = id => document.getElementById(id);

const app = {
  state: null,              // the last state from the server
  date: null,
  horizon: null,
  selectedMachine: null,
  selectedProcess: null,
  previewIndex: null,       // clicked quarter: start of the next process
  applied: null,            // peak reduction of the last accepted proposal
  machineColors: new Map(),
  appearance: "system",
  palette: LIGHT,
  formsFilled: false,       // the tool fields are filled once, then left to the user
  proposalHandled: false,   // the running action accepted/rejected the proposal itself
  infoButton: null,         // info badge whose popup is open
};
let chart = null;

// ----------------------------- Helpers ----------------------------- //

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.filter(child => child !== null && child !== undefined));
  return node;
}

/** 'HH:MM' -> quarter index, null if it is not a time between 00:00 and 24:00. */
function parseTime(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim());
  if (!match) return null;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  if (Number(match[2]) >= 60 || minutes > 24 * 60) return null;
  return Math.floor(minutes / 15);
}

/** The Due by list: 'No deadline' and every quarter from firstEnd (the
 *  earliest possible end) to 24:00. */
function deadlineChoices(firstEnd = 1) {
  const first = Math.min(Math.max(firstEnd, 1), QUARTERS_PER_DAY);
  const choices = [NO_DEADLINE];
  for (let q = first; q <= QUARTERS_PER_DAY; q++) choices.push(quarterToLabel(q));
  return choices;
}

function parseDeadline(choice) {
  const value = String(choice || "").trim();
  return !value || value === NO_DEADLINE ? null : value;
}

/** Text and class for the change in peak power on the Peak power tile
 *  (reduction = current peak - optimised peak). */
function peakChangeText(reductionKW, proposed) {
  const shown = Number(reductionKW.toFixed(1));
  const when = proposed ? "proposed" : "optimised";
  if (shown > 0) return [`−${shown.toFixed(1)} kW ${when}`, "gain"];
  if (shown < 0) return [`+${(-shown).toFixed(1)} kW ${when}`, "loss"];
  return ["No peak reduction", ""];
}

function idList(ids) {
  return ids.map(id => `#${id + 1}`).join(", ");
}

function plural(count, word, suffix = "es") {
  return `${count} ${word}${count === 1 ? "" : suffix}`;
}

/** Rebuilds a select's options only when they changed (keeps it calm). */
function fillSelect(select, values, selected, placeholder = null) {
  const key = JSON.stringify([values, placeholder]);
  if (select.dataset.options !== key) {
    select.replaceChildren(...(values.length || !placeholder
      ? values.map(value => el("option", { value, text: value }))
      : [el("option", { value: "", text: placeholder })]));
    select.dataset.options = key;
  }
  select.disabled = !values.length;
  if (values.includes(selected)) select.value = selected;
  else if (values.length) select.value = values[0];
}

function colorFor(machineName) {
  if (!app.machineColors.has(machineName)) {
    const index = app.machineColors.size % PROCESS_COLORS.length;
    app.machineColors.set(machineName, PROCESS_COLORS[index]);
  }
  return app.machineColors.get(machineName);
}

function blocks() {
  return app.state ? app.state.blocks : [];
}

function blockById(processId) {
  return blocks().find(b => b.id === processId) || null;
}

// --------------------------- Status line --------------------------- //

let toastTimer = 0;

function setStatus(text, isError = false) {
  const status = $("status");
  status.textContent = text;
  status.title = text;
  status.classList.toggle("error", isError);
}

function appendStatus(text) {
  setStatus($("status").textContent + text, $("status").classList.contains("error"));
}

function showError(message) {
  setStatus(`Error: ${message}`, true);
  const toast = $("toast");
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 6000);
}

// ------------------------------ Server ----------------------------- //

// Requests go out one at a time, so answers never arrive out of order
let queue = Promise.resolve();

function request(body) {
  const job = queue.then(() => send(body));
  queue = job.catch(() => {});
  return job;
}

async function send(body) {
  let response;
  try {
    response = await fetch("/api/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Cannot reach the server. Is webGUI.py still running?");
  }
  let reply;
  try {
    reply = await response.json();
  } catch {
    throw new Error(`The server answered ${response.status} ${response.statusText}`);
  }
  if (reply.state) applyState(reply.state);
  if (!response.ok) throw new Error(reply.error || `The server answered ${response.status}`);
  return reply.result;
}

/** Runs a backend action for the date on show, see Backend.actions in webGUI.py. */
function call(action, args = {}) {
  if (["previewOptimization", "acceptOptimization", "rejectOptimization"].includes(action)) {
    app.proposalHandled = true;
  }
  return request({ action, args, date: app.date, horizon: app.horizon });
}

/** Runs a GUI action and shows any error instead of failing silently. */
async function run(action) {
  const hadProposal = Boolean(app.state && app.state.proposal);
  app.proposalHandled = false;
  try {
    await action();
  } catch (error) {
    showError(error.message);
    return;
  }
  // The backend drops a proposal as soon as the schedule changes
  if (hadProposal && !app.state.proposal && !app.proposalHandled) {
    appendStatus("  ·  Optimisation proposal discarded");
  }
}

// ------------------------------- State ------------------------------ //

function applyState(state) {
  app.state = state;
  app.date = state.date;
  app.horizon = state.horizon;
  document.title = `Schedule optimizer – ${state.company}`;
  $("company").textContent = state.company;
  fillSelect($("horizon"), state.horizons, state.horizon, "No data");
  fillSelect($("date"), state.dates, state.date, "No data");
  for (const m of state.machines) colorFor(m.name);

  if (!app.formsFilled) {
    fillHours(state.hours);
    $("maxCap").value = state.maxCapacity ?? "";
    $("optimFlex").value = state.optimFlex;
    app.formsFilled = true;
  }
  if (!state.machines.some(m => m.name === app.selectedMachine)) app.selectedMachine = null;
  if (!blockById(app.selectedProcess)) app.selectedProcess = null;

  renderMachines();
  renderProcesses();
  plot();
}

function fillHours(hours) {
  $("workStart").value = hours.start || "";
  $("workEnd").value = hours.end || "";
  $("lunchStart").value = hours.lunchStart || "";
  $("lunchEnd").value = hours.lunchEnd || "";
}

function renderMachines() {
  const rows = app.state.machines.map(m => el("tr", {
    class: m.name === app.selectedMachine ? "selected" : null,
    onclick: () => selectMachine(m.name),
  },
    el("td", { text: m.name }),
    el("td", { class: "num", text: formatG(m.kW) }),
    el("td", { class: "center" }, el("input", {
      type: "checkbox",
      checked: m.allowOutsideHours,
      "aria-label": `${m.name} may run after hours`,
      onclick: event => event.stopPropagation(),
      onchange: () => run(() => toggleOutsideHours(m.name)),
    }))));
  if (!rows.length) {
    rows.push(el("tr", { class: "empty-row" },
      el("td", { class: "empty", colspan: 3, text: "No machines yet" })));
  }
  $("machineRows").replaceChildren(...rows);

  const names = app.state.machines.map(m => m.name);
  fillSelect($("processMachine"), names, $("processMachine").value, "Add a machine first");
}

function selectMachine(name) {
  app.selectedMachine = name;
  for (const row of $("machineRows").rows) {
    row.classList.toggle("selected", row.cells[0].textContent === name);
  }
}

/** Fills the process list. While a proposal is shown, processes it would
 *  move show 'now → proposed' start and are blue. Processes that break a
 *  rule (hours, deadline, machine busy) are red. */
function renderProcesses() {
  const proposal = app.state.proposal;
  const proposedStart = new Map((proposal ? proposal.blocks : []).map(b => [b.id, b.startTime]));
  const rows = blocks().map(b => {
    let time = `${b.startTime} – ${b.endTime}`, className = "";
    if (proposedStart.has(b.id)) {
      time = `${b.startTime} → ${proposedStart.get(b.id)}`;
      className = "proposed";
    } else if (PowerChart.breaksARule(b)) {
      className = "problem";
    }
    if (b.id === app.selectedProcess) className += " selected";
    return el("tr", { class: className.trim() || null, "data-id": b.id,
                      onclick: () => selectProcess(b.id) },
      el("td", { text: `#${b.id + 1}` }),
      el("td", { text: b.machine }),
      el("td", { text: time }),
      el("td", { text: b.deadline || "–" }),
      el("td", { text: idList(b.dependsOn) || "–" }));
  });
  if (!rows.length) {
    rows.push(el("tr", { class: "empty-row" }, el("td", {
      class: "empty", colspan: 5,
      text: "No processes yet. Click the chart to pick a start time." })));
  }
  $("processRows").replaceChildren(...rows);
}

/** Selects a process in both the table and the chart. */
function selectProcess(processId, scroll = true) {
  app.selectedProcess = processId;
  for (const row of $("processRows").rows) {
    const selected = processId !== null && row.dataset.id === String(processId);
    row.classList.toggle("selected", selected);
    if (selected && scroll) row.scrollIntoView({ block: "nearest" });
  }
  chart.setSelected(processId);
}

function selectedProcessId() {
  if (app.selectedProcess === null) throw new Error("Select a process first");
  return app.selectedProcess;
}

// ------------------------------- Chart ------------------------------ //

function plot() {
  const state = app.state;
  chart.setData({
    rows: state.rows,
    blocks: state.blocks,
    maxCap: state.maxCapacity,
    preview: previewBlock(),
    colorFor,
    hours: state.hours,
    ghosts: state.proposal ? state.proposal.blocks : null,
  });
  chart.setSelected(app.selectedProcess);
  showProposalBar();
  updateStats();
}

/** The process that would be added at the clicked quarter. */
function previewBlock() {
  const machine = app.state && app.state.machines.find(m => m.name === $("processMachine").value);
  const duration = parseInt($("processDuration").value, 10);
  if (app.previewIndex === null || !machine || !(duration >= 1)) return null;
  return { name: machine.name, kW: machine.kW, startIndex: app.previewIndex,
           endIndex: app.previewIndex + duration };
}

function scheduleKey(list) {
  return JSON.stringify([app.date, app.horizon,
    [...list].sort((a, b) => a.id - b.id)
             .map(b => [b.id, b.machine, b.kW, b.startIndex, b.endIndex])]);
}

function updateStats() {
  const s = app.state.summary;
  const values = s ? {
    peak: `${s.peakTotalKW.toFixed(1)} kW`,
    peakTime: s.peakTime,
    own: `${s.privateEnergyKWh.toFixed(0)} kWh`,
    over: String(s.violationCount),
  } : { peak: "–", peakTime: "–", own: "–", over: "–" };
  for (const [key] of STAT_TILES) $(`stat-${key}`).textContent = values[key];

  // The tile always shows the real peak. Below it: the reduction the
  // proposal would give, or the one the accepted proposal gave as long as
  // the schedule is still the accepted one.
  let text = "", className = "";
  if (app.state.proposal) {
    [text, className] = peakChangeText(app.state.proposal.peakReductionKW, true);
  } else if (app.applied && app.applied.key === scheduleKey(blocks())) {
    [text, className] = peakChangeText(app.applied.reductionKW, false);
  } else {
    app.applied = null;
  }
  const change = $("stat-change");
  change.textContent = text;
  change.className = `change ${className}`.trim();
}

function showProposalBar() {
  const proposal = app.state.proposal;
  $("proposalBar").hidden = !proposal;
  if (!proposal) return;
  const moved = proposal.blocks.length;
  $("proposalText").textContent =
    `Proposal: ${plural(moved, "process")} would move (dashed outlines), peak ` +
    `${proposal.before.peakTotalKW.toFixed(1)} → ${proposal.after.peakTotalKW.toFixed(1)} kW`;
}

function onChartHover(row) {
  $("cursorText").textContent = row === null
    ? "Hover the chart to inspect a quarter"
    : `${quarterToLabel(row.index)}–${quarterToLabel(row.index + 1)}    ` +
      `Area ${row.areaKW.toFixed(1)} kW    Own ${formatG(row.privateKW)} kW    ` +
      `Total ${row.totalKW.toFixed(1)} kW`;
}

/** Click a quarter to use it as the start time of the next process. */
function onChartClick(quarter) {
  selectProcess(null);
  app.previewIndex = quarter;
  $("processStart").value = quarterToLabel(quarter);
  updateDeadlineChoices();
  plot();
}

// ------------------------------ Actions ----------------------------- //

async function addMachine() {
  const name = $("machineName").value.trim();
  if (!name) throw new Error("Give the machine a name");
  const kW = $("machineKW").value.trim();
  if (kW === "" || !Number.isFinite(Number(kW))) throw new Error("Power (kW) must be a number");
  const allowOutside = $("machineOutsideHours").checked;
  await call("addMachine", { name, kW: Number(kW), allowOutsideHours: allowOutside });
  $("machineName").value = "";
  $("machineKW").value = "";
  $("machineOutsideHours").checked = false;
  if (!$("processMachine").value) $("processMachine").value = name;
  setStatus(`Added machine ${name}` + (allowOutside ? " (may run after hours)" : ""));
  plot();
}

async function toggleOutsideHours(name) {
  const machine = app.state.machines.find(m => m.name === name);
  const allowed = !machine.allowOutsideHours;
  const outside = await call("setMachineAllowOutsideHours", { name, allowed });
  selectMachine(name);
  let text = allowed
    ? `${name} may now run through lunch and after closing (it still has to start within the working hours)`
    : `${name} now has to stay within the working hours`;
  if (outside.length) text += `  ·  Outside the hours: ${idList(outside)} (move them or press Optimize day)`;
  setStatus(text);
}

async function removeMachine() {
  const name = app.selectedMachine;
  if (!name) throw new Error("Select a machine first");
  await call("removeMachine", { name });
  setStatus(`Removed machine ${name}`);
}

async function addProcess() {
  const machine = $("processMachine").value;
  if (!machine) throw new Error("Add a machine first");
  const start = $("processStart").value.trim();
  if (parseTime(start) === null) throw new Error("Start must be a time like 08:00");
  const duration = Number($("processDuration").value);
  if (!Number.isInteger(duration) || duration < 1 || duration > QUARTERS_PER_DAY) {
    throw new Error(`Quarters must be a whole number from 1 to ${QUARTERS_PER_DAY}`);
  }
  const deadline = parseDeadline($("processDeadline").value);
  await call("addProcess", { machine, durationQuarters: duration, start, deadline });
  app.previewIndex = null;
  plot();
  let text = `Added process on ${machine} at ${quarterToLabel(parseTime(start))}`;
  if (deadline) text += `, due by ${deadline}`;
  setStatus(text);
}

async function moveProcess(processId, newStartIndex) {
  const block = await call("moveProcess", { id: processId, startIndex: newStartIndex });
  selectProcess(block.id);
  setStatus(`Moved ${block.machine} to ${block.startTime}–${block.endTime}`);
}

async function nudgeSelectedProcess(quarters) {
  const block = blockById(selectedProcessId());
  await moveProcess(block.id, block.startIndex + quarters);
}

async function removeProcess(processId) {
  const block = blockById(processId);
  await call("removeProcess", { id: processId });
  // Ids are positions in the schedule and shift after a remove
  selectProcess(null);
  setStatus(`Removed ${block.machine} (${block.startTime}–${block.endTime})`);
}

async function editDependencies() {
  const processId = selectedProcessId();
  const chosen = await dependencyDialog(processId);
  if (chosen === null) return;
  const moved = await call("setProcessDependencies", { id: processId, dependsOn: chosen });
  selectProcess(processId);
  let text = chosen.length ? `#${processId + 1} waits for ${idList(chosen)}`
                           : `#${processId + 1} is independent`;
  if (moved.length) text += `. Pushed later: ${idList(moved)}`;
  setStatus(text);
}

async function editDeadline() {
  const processId = selectedProcessId();
  const choice = await deadlineDialog(processId);
  if (choice === undefined) return;
  const block = await call("setProcessDeadline", { id: processId, deadline: choice });
  selectProcess(processId);
  if (block.deadline === null) setStatus(`#${processId + 1} has no deadline`);
  else if (block.lateForDeadline) {
    setStatus(`#${processId + 1} is due by ${block.deadline} but ends at ${block.endTime}: ` +
              "move it earlier or press Optimize day");
  } else setStatus(`#${processId + 1} is due by ${block.deadline}`);
}

async function setMaxCapacity() {
  const text = $("maxCap").value.trim();
  await call("setMaxCapacity", { maxKW: text === "" ? null : Number(text) });
  setStatus(text === "" ? "Max capacity removed" : "Max capacity set");
}

async function setWorkingHours() {
  const value = id => $(id).value.trim() || null;
  const start = value("workStart"), end = value("workEnd");
  if (start === null || end === null) throw new Error("Give both a start and an end time");
  const outside = await call("setWorkingHours", {
    start, end, lunchStart: value("lunchStart"), lunchEnd: value("lunchEnd") });
  const hours = app.state.hours;
  fillHours(hours);
  let text = `Working hours ${hours.start}–${hours.end}`;
  if (hours.lunchStart) text += `, lunch ${hours.lunchStart}–${hours.lunchEnd}`;
  if (outside.length) text += `  ·  Outside the hours: ${idList(outside)} (move them or press Optimize day)`;
  setStatus(text);
}

// ---------------------- Optimisation proposal ---------------------- //
// Optimize day -> a proposal (ghosts in the chart, nothing moves)
//   Accept -> the processes move to the proposal
//   Reject (or Esc) -> the proposal is thrown away
// Every proposal is made from the real schedule, so pressing Optimize day
// again never moves a process further than the max shift.

function proposalSummary(proposal) {
  const { before, after } = proposal;
  return `${plural(proposal.blocks.length, "process")} moved, peak ` +
         `${before.peakTotalKW.toFixed(1)} kW at ${before.peakTime} → ` +
         `${after.peakTotalKW.toFixed(1)} kW at ${after.peakTime}`;
}

async function optimizeDay() {
  if (!app.date) throw new Error("Pick a date first");
  if (!blocks().length) throw new Error("Add a process first");
  const flex = Number($("optimFlex").value);
  if (!Number.isInteger(flex) || flex < 0) throw new Error("Max shift must be a whole number, 0 or more");
  app.previewIndex = null;
  // Solving takes up to a second: show that something is happening
  setStatus(`Optimizing ${app.date}…`);
  document.body.classList.add("busy");
  let proposal;
  try {
    proposal = await call("previewOptimization", { flex });
  } finally {
    document.body.classList.remove("busy");
  }
  if (!proposal.blocks.length) {
    setStatus(`No better schedule for ${app.date} within a shift of ${flex} quarters, nothing would move`);
    return;
  }
  setStatus(`${proposalSummary(proposal)}. Accept to apply it, Reject to keep the schedule as it is.`);
}

async function acceptOptimization() {
  const result = await call("acceptOptimization");
  app.applied = { key: scheduleKey(blocks()), reductionKW: result.peakReductionKW };
  updateStats();
  setStatus(`Applied: ${proposalSummary(result)}`);
}

async function rejectOptimization() {
  await call("rejectOptimization");
  setStatus("Proposal rejected, the schedule is unchanged");
}

/** A proposal is made for one day, a new date or horizon drops it. */
async function changeDay(date, horizon) {
  app.date = date;
  app.horizon = horizon;
  app.previewIndex = null;
  await call("rejectOptimization");
  setStatus(`Showing ${app.date} (${app.horizon})`);
}

// ------------------------- Forms and choices ----------------------- //

/** Due by only offers times after the end of the process in the form. */
function updateDeadlineChoices() {
  const select = $("processDeadline");
  const start = parseTime($("processStart").value);
  const duration = parseInt($("processDuration").value, 10);
  const end = start !== null && duration >= 1 ? start + duration : 1;
  const choices = deadlineChoices(end);
  const current = select.value || NO_DEADLINE;
  fillSelect(select, choices, current);
  if (!choices.includes(current)) {
    setStatus(`Due by cleared: ${current} is before the process can end`);
  }
}

// ------------------------------ Dialogs ----------------------------- //

/** A modal dialog. Resolves true for OK, false for Cancel or Esc. */
function showDialog(title, body, okText = null) {
  return new Promise(resolve => {
    const dialog = $("dialog");
    const buttons = okText
      ? [el("button", { type: "button", onclick: () => dialog.close("cancel"), text: "Cancel" }),
         el("button", { type: "submit", class: "accent", value: "ok", text: okText })]
      : [el("button", { type: "submit", class: "accent", value: "ok", text: "Close" })];
    dialog.replaceChildren(el("form", { method: "dialog" },
      el("h3", { text: title }), ...body, el("div", { class: "buttons" }, ...buttons)));
    dialog.returnValue = "";
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true });
    dialog.showModal();
  });
}

function blockTitle(block) {
  return `#${block.id + 1} ${block.machine} (${block.startTime}–${block.endTime})`;
}

/** True if process startId (directly or not) waits for targetId. */
function waitsFor(byId, startId, targetId) {
  const stack = [...byId.get(startId).dependsOn];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (current === targetId) return true;
    if (!seen.has(current)) {
      seen.add(current);
      stack.push(...byId.get(current).dependsOn);
    }
  }
  return false;
}

/** Pick the processes the given one has to wait for: ids, or null if cancelled. */
async function dependencyDialog(processId) {
  const byId = new Map(blocks().map(b => [b.id, b]));
  const current = byId.get(processId);
  const others = blocks().filter(b => b.id !== processId).sort((a, b) => a.id - b.id);
  const boxes = new Map();
  const choices = others.map(b => {
    // b cannot be a dependency if b already waits for this process
    const cycle = waitsFor(byId, b.id, processId);
    const box = el("input", { type: "checkbox", checked: current.dependsOn.includes(b.id),
                              disabled: cycle });
    boxes.set(b.id, box);
    return el("label", { class: cycle ? "check disabled" : "check" }, box,
      `#${b.id + 1}  ${b.machine}  ${b.startTime}–${b.endTime}` +
      (cycle ? "  (waits for this one)" : ""));
  });
  const ok = await showDialog(`Dependencies of #${processId + 1}`, [
    el("p", { class: "muted", text: `${blockTitle(current)} may only start after these are finished:` }),
    el("div", { class: "choices" },
      ...(choices.length ? choices : [el("span", { class: "muted", text: "There are no other processes." })])),
    el("p", { class: "note", text: "Processes that would start too early are moved later." }),
  ], "Save");
  if (!ok) return null;
  return [...boxes].filter(([, box]) => box.checked).map(([id]) => id);
}

/** Pick the deadline of a process: 'HH:MM', null for none, undefined if cancelled. */
async function deadlineDialog(processId) {
  const block = blockById(processId);
  const select = el("select");
  fillSelect(select, deadlineChoices(block.endIndex - block.startIndex), block.deadline || NO_DEADLINE);
  const ok = await showDialog(`Deadline of #${processId + 1}`, [
    el("p", { class: "muted", text: `${blockTitle(block)} has to be finished by:` }),
    select,
    el("p", { class: "note",
              text: "A deadline the process already misses is shown in red until it is moved earlier." }),
  ], "Save");
  return ok ? parseDeadline(select.value) : undefined;
}

function settingsDialog() {
  const options = APPEARANCES.map(([value, label]) => el("label", { class: "check" },
    el("input", { type: "radio", name: "appearance", value, checked: value === app.appearance,
                  onchange: () => setAppearance(value) }), label));
  showDialog("Settings", [
    el("p", { class: "muted", text: "Appearance: light or dark mode, or follow the system setting." }),
    el("div", { class: "choices" }, ...options),
  ]);
}

// --------------------------- Appearance ---------------------------- //

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function applyAppearance() {
  const dark = app.appearance === "dark" || (app.appearance === "system" && darkQuery.matches);
  app.palette = dark ? DARK : LIGHT;
  const root = document.documentElement;
  for (const [key, value] of Object.entries(app.palette)) root.style.setProperty(`--${key}`, value);
  root.style.colorScheme = dark ? "dark" : "light";
  for (const [key, , colorKey] of STAT_TILES) {
    $(`stripe-${key}`).style.background = app.palette[colorKey];
  }
  chart.setTheme(app.palette);
}

function setAppearance(appearance) {
  app.appearance = appearance;
  try { localStorage.setItem(APPEARANCE_KEY, appearance); } catch { /* private mode */ }
  applyAppearance();
  setStatus(`Appearance: ${Object.fromEntries(APPEARANCES)[appearance]}`);
}

function loadAppearance() {
  let saved = null;
  try { saved = localStorage.getItem(APPEARANCE_KEY); } catch { /* private mode */ }
  return APPEARANCES.some(([value]) => value === saved) ? saved : "system";
}

// ------------------------- Popups and menus ------------------------ //

function toggleInfo(button) {
  const same = app.infoButton === button;
  closeInfo();
  if (same) return;
  const [title, text] = INFO[button.dataset.info];
  const popup = $("infoPopup");
  popup.replaceChildren(el("strong", { text: title }), el("div", { text }));
  popup.style.left = popup.style.top = "0px";   // measure at full width
  popup.hidden = false;
  const rect = button.getBoundingClientRect();
  const width = popup.offsetWidth, height = popup.offsetHeight;
  let x = rect.left + rect.width / 2 - 24;
  x = Math.max(8, Math.min(x, window.innerWidth - width - 8));
  let y = rect.bottom + 6;
  if (y + height > window.innerHeight - 8) y = rect.top - height - 6;
  popup.style.left = `${x}px`;
  popup.style.top = `${y}px`;
  app.infoButton = button;
}

function closeInfo() {
  $("infoPopup").hidden = true;
  app.infoButton = null;
}

function showMenu(block, x, y) {
  const menu = $("menu");
  menu.replaceChildren(el("button", {
    type: "button",
    text: `Remove ${block.machine} (${block.startTime}–${block.endTime})`,
    onclick: () => {
      closeMenu();
      run(() => removeProcess(block.id));
    },
  }));
  menu.style.left = menu.style.top = "0px";   // measure at full width
  menu.hidden = false;
  menu.style.left = `${Math.min(x, window.innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - menu.offsetHeight - 8)}px`;
}

function closeMenu() {
  $("menu").hidden = true;
}

// ------------------------------ Set-up ----------------------------- //

function buildStatTiles() {
  $("stats").replaceChildren(...STAT_TILES.map(([key, name]) => el("div", { class: "stat" },
    el("span", { class: "stripe", id: `stripe-${key}` }),
    el("div", {},
      el("div", { class: "name", text: name }),
      el("div", { class: "value", id: `stat-${key}`, text: "–" }),
      key === "peak" ? el("div", { class: "change", id: "stat-change" }) : null))));
}

function onEnter(ids, action) {
  for (const id of ids) {
    $(id).addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault();
        run(action);
      }
    });
  }
}

function bindControls() {
  $("horizon").addEventListener("change", e => run(() => changeDay(app.date, e.target.value)));
  $("date").addEventListener("change", e => run(() => changeDay(e.target.value, app.horizon)));
  $("settingsButton").addEventListener("click", settingsDialog);

  $("machineForm").addEventListener("submit", e => { e.preventDefault(); run(addMachine); });
  $("removeMachine").addEventListener("click", () => run(removeMachine));

  $("processForm").addEventListener("submit", e => { e.preventDefault(); run(addProcess); });
  $("processMachine").addEventListener("change", plot);
  $("processDuration").addEventListener("input", () => { updateDeadlineChoices(); plot(); });
  $("processStart").addEventListener("input", () => {
    // Keep the preview block in step with a start typed by hand
    const index = parseTime($("processStart").value);
    if (app.previewIndex !== null && index !== null && index < QUARTERS_PER_DAY) {
      app.previewIndex = index;
      plot();
    }
    updateDeadlineChoices();
  });

  $("earlier").addEventListener("click", () => run(() => nudgeSelectedProcess(-1)));
  $("later").addEventListener("click", () => run(() => nudgeSelectedProcess(1)));
  $("removeProcess").addEventListener("click", () => run(() => removeProcess(selectedProcessId())));
  $("editDependencies").addEventListener("click", () => run(editDependencies));
  $("editDeadline").addEventListener("click", () => run(editDeadline));
  $("processTable").addEventListener("keydown", onProcessTableKey);

  $("setMaxCap").addEventListener("click", () => run(setMaxCapacity));
  onEnter(["maxCap"], setMaxCapacity);
  $("setHours").addEventListener("click", () => run(setWorkingHours));
  onEnter(["workStart", "workEnd", "lunchStart", "lunchEnd"], setWorkingHours);
  $("optimize").addEventListener("click", () => run(optimizeDay));
  $("accept").addEventListener("click", () => run(acceptOptimization));
  $("reject").addEventListener("click", () => run(rejectOptimization));

  for (const button of document.querySelectorAll("button.info")) {
    button.addEventListener("click", () => toggleInfo(button));
  }
  // A click anywhere closes an info box or the menu
  document.addEventListener("mousedown", event => {
    if (!event.target.closest("button.info")) closeInfo();
    if (!event.target.closest("#menu")) closeMenu();
  });
  window.addEventListener("resize", () => { closeInfo(); closeMenu(); });
  $("sidebar").addEventListener("scroll", closeInfo);
  document.addEventListener("keydown", onKey);
  darkQuery.addEventListener("change", () => {
    if (app.appearance === "system") applyAppearance();
  });
}

/** Up/Down pick a process, Delete or Backspace removes it. */
function onProcessTableKey(event) {
  const list = blocks();
  if (!list.length) return;
  if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    run(() => removeProcess(selectedProcessId()));
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const index = list.findIndex(b => b.id === app.selectedProcess);
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next = index === -1 ? 0 : Math.min(Math.max(index + step, 0), list.length - 1);
    selectProcess(list[next].id);
  }
}

function onKey(event) {
  if (event.key !== "Escape" || $("dialog").open) return;
  if (!$("menu").hidden) closeMenu();
  else if (app.infoButton) closeInfo();
  else if (app.state && app.state.proposal) run(rejectOptimization);
}

function init() {
  chart = new PowerChart($("chart"), {
    onClick: onChartClick,
    onHover: onChartHover,
    onSelect: id => selectProcess(id),
    onMove: (id, start) => run(() => moveProcess(id, start)),
    onMenu: showMenu,
  });
  buildStatTiles();
  app.appearance = loadAppearance();
  applyAppearance();
  bindControls();
  updateDeadlineChoices();

  run(async () => {
    await request({});
    if (app.state.loadError) showError(app.state.loadError);
    else setStatus(app.date ? `Showing ${app.date} (${app.horizon})` : "No area forecast to show");
  });
}

init();
