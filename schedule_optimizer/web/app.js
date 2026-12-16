"use strict";

// The web GUI: the browser version of the App class in GUI.py. #
//
// webGUI.py serves this page (after login.html) and holds the schedule of
// the logged-in company. Every change is sent as an action (see call) and
// the server answers with the whole state for the date on show, which
// applyState draws: machines, processes, chart, stat tiles, costs and the
// optimisation proposal. The page keeps only what the user is doing right
// now: selections, the new process form, a process being dragged.
//
// Processes have a name and one or more machine steps; a step may wait for
// earlier steps of the same process. They live in the process list and can
// be put into the schedule as often as needed: dragged onto the chart (the
// run starts where it is dropped, or at the first valid time after) or
// placed with + where it costs the least. Every time makes a run, with its
// own times, deadline and max shift; − takes a run out of the schedule.
//
// Optimize day only proposes new start times: the processes that would
// move are drawn as dashed outlines and nothing changes until the proposal
// is accepted. Rejecting it (or changing the schedule) throws it away.
// Light, dark or system appearance is remembered in the browser.
//
// The top bar shows today (this computer's clock), the day on show and how
// far away it is; the day is picked in a month calendar (calendar.js). The
// cost card sums what the day's energy and power use cost, and says when
// the day's prices are made up.

const APPEARANCE_KEY = "scheduleOptimizer.appearance";
const DEFAULT_QUARTERS = 4;

// Stat tiles: key, name, palette colour of the stripe. The cost card
// comes after them (see buildCostCard).
const STAT_TILES = [["peak", "Peak power", "accent"],
                    ["peakTime", "Peak at", "warning"],
                    ["own", "Own energy", "success"]];

const INFO = {
  afterHours: ["After hours",
    "After-hours machines must start within the working hours, but may then keep " +
    "running through lunch and after closing (until 24:00).\n\nClick the box in the " +
    "After hours column to change it for a machine that is already added. Edit… changes " +
    "the name and power of the selected machine."],
  newProcess: ["New process",
    "A process has a name and one or more machines, each running for a number of " +
    "quarters (15 min). The name starts as the first machine's name and a number, " +
    "type over it for your own.\n\n↳ after ▾ under a machine picks the earlier machines " +
    "it has to wait for. With none ticked it starts together with the process. A machine " +
    "still runs one thing at a time.\n\nDue by is the latest time a run may finish (HH:MM, 24:00 " +
    "for midnight). Max shift is how far Optimize day may move it, empty for the " +
    "general max shift. Both can be changed per run later."],
  processes: ["Processes",
    "Your processes: drag one onto the chart to run it from there (or the first valid " +
    "time after), or press + to run it where it costs the least. A process can be put " +
    "in the schedule as many times as you like. ✎ renames, changes the defaults or " +
    "deletes it.\n\nIn the schedule: every run of a process. Select a run to get its −, " +
    "which takes it out (so does the − on it in the chart, or Delete). − / + 15 min move the " +
    "whole run, or drag one machine in the chart.\n\nBlue rows would be moved by the " +
    "current optimisation proposal. Red rows break a rule: outside the working hours, " +
    "after their deadline or at the same time as another run on the machine."],
  maxShift: ["Max shift",
    "How many quarters (15 min) each process may move from where it is now. A process " +
    "with its own max shift uses that instead.\n\nOptimize day looks for the lowest " +
    "cost first (energy price per kWh and the power fee on the day's peak), then the " +
    "lowest peak and the flattest day. It only proposes changes: they are drawn as " +
    "dashed outlines and nothing moves until you press Accept. Pressing it again " +
    "starts from the real schedule, so the shift never adds up."],
  hours: ["Working hours",
    "Processes have to run inside the working hours and not during lunch. " +
    "After-hours machines only have to start inside them.\n\nLeave lunch empty for no lunch."],
  cost: ["Cost of energy and power use",
    "What the day's electricity use costs the whole connection: the area forecast and " +
    "your processes.\n\nEnergy: every quarter's kWh times that quarter's price per kWh " +
    "(SE3 spot price, supplier markup, energy tax and grid transfer fee).\n\nPower: the " +
    "grid's power fee on the day's highest quarter (kW). The fee is charged per month, so " +
    "each day carries its share per kW. It comes from the mock grid tariff, not the spot " +
    "price.\n\nPrices marked SE3 · elbruk.se use the real monthly average SE3 spot price " +
    "from elbruk.se; how it is spread over the day's quarters is estimated. Days with no " +
    "real prices yet get MADE-UP prices, marked so here and in the calendar.\n\nThe fixed " +
    "monthly grid fee is not in the sum. Breakdown… shows every part."],
  chart: ["Power over the day",
    "Hover to inspect a quarter. Drag a machine step to move it and right-click it " +
    "for more. Drop a process from the process list to run it there. − on the selected " +
    "run takes it out of the schedule.\n\n" +
    "The line is the price per kWh (right axis): spot price, supplier markup, energy " +
    "tax and grid transfer fee. Dashed outlines show where an optimisation proposal " +
    "would move processes. The red dashed line is the deadline of the selected process."],
};

const $ = id => document.getElementById(id);

const app = {
  state: null,              // the last state from the server
  date: null,
  horizon: null,
  selectedMachine: null,
  selectedRun: null,        // id of the selected run in the schedule
  dragging: null,           // id of the process dragged from the list
  dropped: false,           // the dragged process was let go on the chart
  applied: null,            // peak reduction and saving of the last accepted proposal
  machineColors: new Map(),
  appearance: "system",
  palette: LIGHT,
  formsFilled: false,       // the tool fields are filled once, then left to the user
  proposalHandled: false,   // the running action accepted/rejected the proposal itself
  infoButton: null,         // info badge whose popup is open
  steps: [],                // the new process form: [{machine, quarters, after}]
  nameIsDefault: true,      // the name field still holds the suggested name
  calendar: null,           // the month calendar of the top bar (calendar.js)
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

/** An optional HH:MM field: the time, null when empty. Throws if it is not a time. */
function optionalTime(value, what) {
  const text = String(value || "").trim();
  if (!text) return null;
  if (parseTime(text) === null) throw new Error(`${what} must be a time like 14:00 (00:00–24:00)`);
  return text;
}

/** An optional whole number of 0 or more: the number, null when empty. */
function optionalWhole(value, what) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const number = Number(text);
  if (!Number.isInteger(number) || number < 0) throw new Error(`${what} must be a whole number, 0 or more`);
  return number;
}

/** 4 -> "1 h", 3 -> "45 min", 6 -> "1 h 30 min" */
function duration(quarters) {
  const hours = Math.floor(quarters / 4), minutes = (quarters % 4) * 15;
  return [hours ? `${hours} h` : "", minutes ? `${minutes} min` : ""].filter(Boolean).join(" ");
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

/** Like costChangeText in GUI.py: saving = current cost - optimised cost. */
function costChangeText(saving, currency, proposed) {
  const shown = Number(saving.toFixed(2));
  const when = proposed ? "proposed" : "optimised";
  if (shown > 0) return [`−${formatCost(shown, currency)} ${when}`, "gain"];
  if (shown < 0) return [`+${formatCost(-shown, currency)} ${when}`, "loss"];
  return ["No cost change", ""];
}

function money(amount) {
  return amount === null || amount === undefined ? "–" : formatCost(amount, currency());
}

function currency() {
  return app.state ? app.state.currency : "SEK";
}

/** 2140.4 -> "2 140" */
function thousands(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** True if the day on show has made-up prices. */
function madeUpPrices() {
  return Boolean(app.state && app.state.priceSource && app.state.priceSource.madeUp);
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

function processes() {
  return app.state ? app.state.processes : [];
}

function runs() {
  return app.state ? app.state.runs : [];
}

function processById(processId) {
  return processes().find(p => p.id === processId) || null;
}

function runById(runId) {
  return runs().find(r => r.id === runId) || null;
}

function machineNames() {
  return app.state ? app.state.machines.map(m => m.name) : [];
}

/** "Batch (08:00–09:30), Wash (10:00–11:00)" for run ids. */
function runList(ids) {
  return ids.map(id => {
    const r = runById(id);
    return r ? `${r.name} (${r.startTime}–${r.endTime})` : `#${id}`;
  }).join(", ");
}

/** "Press 1 h → Oven 1 h 30 min" when each machine waits for the one
 *  before, "Press 1 h + Oven …" when none waits, otherwise numbered with
 *  what each waits for: "1 Press 1 h · 2 Oven 2 h · 3 Paint 30 min (after 1, 2)". */
function stepsText(steps) {
  const text = s => `${s.machine} ${duration(s.quarters)}`;
  if (steps.every((s, i) => i === 0 ? !s.after.length : s.after.length === 1 && s.after[0] === i - 1)) {
    return steps.map(text).join(" → ");
  }
  if (steps.every(s => !s.after.length)) return steps.map(text).join(" + ");
  return steps.map((s, i) => `${i + 1} ${text(s)}` +
    (s.after.length ? ` (after ${s.after.map(j => j + 1).join(", ")})` : "")).join(" · ");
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
  if (response.status === 401) {
    // The session ended (logged out elsewhere or the server restarted)
    window.location.replace("/login.html");
    throw new Error("Log in first");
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

/** Runs a backend action for the date on show, see Workspace.actions in webGUI.py. */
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
  updateDates();
  for (const m of state.machines) colorFor(m.name);

  if (!app.formsFilled) {
    fillHours(state.hours);
    $("maxCap").value = state.maxCapacity ?? "";
    $("optimFlex").value = state.optimFlex;
    app.formsFilled = true;
  }
  if (!state.machines.some(m => m.name === app.selectedMachine)) app.selectedMachine = null;
  if (!runById(app.selectedRun)) app.selectedRun = null;

  renderMachines();
  renderNewProcess();
  renderProcesses();
  updateSummaries();
  plot();
}

// ------------------------------ Dates ------------------------------- //

/** Today, the day on show and how far away it is: in the top bar, the
 *  chart heading and the calendar. */
function updateDates() {
  const state = app.state;
  if (!state) return;
  const today = localToday();
  const day = state.date;
  $("today").textContent = shortDate(today);
  $("viewedDate").textContent = day ? shortDate(day) : "No data";
  $("untilDate").textContent = day ? untilText(day, today) : "";
  $("untilDate").hidden = !day;
  if (day) {
    const days = daysBetween(today, day);
    $("dateButton").title = `${longDate(day)}: ` +
      (days === 0 ? "today" : `${plural(Math.abs(days), "day", "s")} ${days > 0 ? "from" : "before"} today`) +
      ". Click to pick another day.";
  } else {
    $("dateButton").title = "No forecast to show";
  }
  $("dateButton").disabled = !state.dates.length;
  $("prevDay").disabled = !day || day <= state.dates[0];
  $("nextDay").disabled = !day || day >= state.dates[state.dates.length - 1];
  $("chartDate").textContent = day ? `· ${longDate(day)}` : "";
  app.calendar.setData({ dates: state.dates, selected: day, today,
                         priceRanges: state.priceRanges });
}

/** ‹ and › next to the date: the day before or after (with a forecast). */
function stepDay(step) {
  const dates = app.state ? app.state.dates : [];
  const index = dates.indexOf(app.date) + step;
  if (index >= 0 && index < dates.length) run(() => changeDay(dates[index], app.horizon));
}

function toggleCalendar() {
  closeInfo();
  closeMenu();
  app.calendar.toggle($("dateButton"));
  $("dateButton").setAttribute("aria-expanded", String(app.calendar.isOpen));
}

// --------------------------- Folding cards -------------------------- //

const FOLD_KEY = "scheduleOptimizer.folded";

/** The title of each sidebar card folds it; which cards are folded is remembered. */
function setUpFolds() {
  let folded = [];
  try { folded = JSON.parse(localStorage.getItem(FOLD_KEY)) || []; } catch { /* private mode */ }
  for (const button of document.querySelectorAll("button.fold")) {
    const key = button.getAttribute("aria-controls");
    setFolded(button, folded.includes(key));
    button.addEventListener("click", () => {
      setFolded(button, button.getAttribute("aria-expanded") === "true");
      const now = [...document.querySelectorAll("button.fold[aria-expanded=false]")]
        .map(b => b.getAttribute("aria-controls"));
      try { localStorage.setItem(FOLD_KEY, JSON.stringify(now)); } catch { /* private mode */ }
    });
  }
}

function setFolded(button, folded) {
  button.setAttribute("aria-expanded", folded ? "false" : "true");
  button.closest(".card").classList.toggle("folded", folded);
  if (folded) { closeInfo(); closeMenu(); updateSummaries(); }
}

/** The one line a folded card shows. */
function updateSummaries() {
  const state = app.state;
  if (!state) return;
  const h = state.hours;
  const short = time => time.replace(/:00$/, "");   // 06:00 → 06, 12:30 stays
  $("summary-hours").textContent = h.start && h.end
    ? `${short(h.start)}–${short(h.end)}` +
      (h.lunchStart && h.lunchEnd ? ` · lunch ${short(h.lunchStart)}–${short(h.lunchEnd)}` : "")
    : "Not set";
  const kW = state.machines.reduce((sum, m) => sum + m.kW, 0);
  $("summary-machines").textContent = state.machines.length
    ? `${state.machines.map(m => m.name).join(", ")} · ${formatG(kW)} kW` : "None yet";
  const name = $("processName").value.trim();
  const machines = app.steps.map(step => step.machine).filter(Boolean);
  const drafted = machines.length > 1 || !app.nameIsDefault;   // more than the empty form
  $("summary-newProcess").textContent = drafted && name
    ? `Draft: ${name} (${machines.join(", ")})` : "Make a reusable process";
  $("summary-processes").textContent =
    `${plural(processes().length, "process")} · ${runs().length} in the schedule`;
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
    ondblclick: () => run(() => editMachine(m.name)),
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
}

function selectMachine(name) {
  app.selectedMachine = name;
  for (const row of $("machineRows").rows) {
    row.classList.toggle("selected", row.cells[0].textContent === name);
  }
}

// ------------------------- New process form ------------------------ //

/** Keeps the steps on machines that exist and fills in the default name. */
function renderNewProcess() {
  const names = machineNames();
  if (!app.steps.length) app.steps = [{ machine: names[0] || "", quarters: DEFAULT_QUARTERS, after: [] }];
  for (const step of app.steps) {
    if (!names.includes(step.machine)) step.machine = names[0] || "";
  }
  renderStepRows();
  if (app.nameIsDefault) $("processName").value = defaultName();
  $("processFlex").placeholder = String(app.state.optimFlex);
  $("processFlexHint").textContent = `quarters, empty: general (${app.state.optimFlex})`;
}

function defaultName() {
  const first = app.steps[0] && app.steps[0].machine;
  return (first && app.state.defaultNames[first]) || "";
}

/** One row per machine: machine, quarters, remove; from the second on a
 *  line of toggles for the earlier machines it waits for. */
function renderStepRows() {
  const names = machineNames();
  const several = app.steps.length > 1;
  const rows = app.steps.map((step, index) => {
    const select = el("select", {
      "aria-label": `Machine ${index + 1}`,
      onchange: event => {
        step.machine = event.target.value;
        if (index === 0 && app.nameIsDefault) $("processName").value = defaultName();
        renderStepRows();
      },
    });
    fillSelect(select, names, step.machine, "Add a machine first");
    const quarters = el("input", {
      type: "number", min: 1, max: QUARTERS_PER_DAY, step: 1, value: step.quarters,
      "aria-label": `Quarters on machine ${index + 1}`,
      oninput: event => { step.quarters = event.target.value; },
    });
    const row = el("div", { class: "step-row" },
      several ? el("span", { class: "order", text: `${index + 1}` }) : null,
      select, quarters, el("span", { class: "unit", text: "×15 min" }),
      several ? el("button", {
        type: "button", class: "icon", text: "×", title: "Remove this machine",
        "aria-label": `Remove machine ${index + 1}`,
        onclick: () => removeStep(index),
      }) : null);
    if (index === 0) return row;
    const waits = step.after.map(j => app.steps[j].machine);
    return el("div", { class: "step" }, row, el("button", {
      type: "button", class: step.after.length ? "after-pick set" : "after-pick",
      "data-step": index, "aria-haspopup": "menu", "aria-expanded": "false",
      text: `↳ ${step.after.length ? `after ${waits.join(", ")}` : "starts at once"} ▾`,
      title: `What machine ${index + 1} waits for`,
      onclick: event => toggleAfterMenu(event.currentTarget, index),
    }));
  });
  $("stepRows").replaceChildren(...rows);
  $("addStep").disabled = !names.length;
  if (app.afterMenuFor != null && !$("menu").hidden) renderAfterMenu();
}

/** The menu under "after ▾": a tick per earlier machine that step
 *  `index` waits for. It stays open while ticking. */
function toggleAfterMenu(button, index) {
  const menu = $("menu");
  if (!menu.hidden && app.afterMenuFor === index) {
    closeMenu();
    return;
  }
  closeMenu();
  app.afterMenuFor = index;
  renderAfterMenu();
  const rect = button.getBoundingClientRect();
  menu.style.left = menu.style.top = "0px";
  menu.hidden = false;
  menu.style.left = `${Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8)}px`;
  let y = rect.bottom + 4;
  if (y + menu.offsetHeight > window.innerHeight - 8) y = rect.top - menu.offsetHeight - 4;
  menu.style.top = `${y}px`;
  button.setAttribute("aria-expanded", "true");
}

function renderAfterMenu() {
  const index = app.afterMenuFor;
  const step = app.steps[index];
  if (!step) return closeMenu();
  const items = app.steps.slice(0, index).map((earlier, j) => {
    const on = step.after.includes(j);
    return el("button", {
      type: "button", class: "check-item", role: "menuitemcheckbox",
      "aria-checked": on ? "true" : "false",
      onclick: () => {
        step.after = on ? step.after.filter(k => k !== j) : [...step.after, j].sort((a, b) => a - b);
        renderStepRows();
      },
    }, el("span", { class: "tick", text: on ? "✓" : "" }), `${j + 1}  ${earlier.machine}`);
  });
  $("menu").replaceChildren(
    el("div", { class: "menu-head", text: `${index + 1} ${step.machine} starts after` }),
    ...items,
    step.after.length ? null : el("div", { class: "menu-head", text: "Nothing ticked: starts at once" }));
  const button = document.querySelector(`button.after-pick[data-step="${index}"]`);
  if (button) button.setAttribute("aria-expanded", "true");
}

function addStep() {
  const names = machineNames();
  if (!names.length) throw new Error("Add a machine first");
  // The next machine that is not in the process yet, after the last one
  const used = new Set(app.steps.map(s => s.machine));
  const machine = names.find(name => !used.has(name)) || names[0];
  app.steps.push({ machine, quarters: DEFAULT_QUARTERS, after: [app.steps.length - 1] });
  renderStepRows();
}

function removeStep(index) {
  app.steps.splice(index, 1);
  for (const step of app.steps) {
    step.after = step.after.filter(j => j !== index).map(j => (j > index ? j - 1 : j));
  }
  renderStepRows();
  if (index === 0 && app.nameIsDefault) $("processName").value = defaultName();
}

// ----------------------------- Processes ---------------------------- //

/** Where each run would start under the current proposal, for the ones it moves. */
function proposedStarts() {
  const proposal = app.state.proposal;
  if (!proposal) return new Map();
  const moved = new Map(proposal.blocks.map(b => [b.id, b.startIndex]));
  const result = new Map();
  for (const r of runs()) {
    if (!r.steps.some(s => moved.has(s.blockId))) continue;
    result.set(r.id, Math.min(...r.steps.map(s => moved.get(s.blockId) ?? s.startIndex)));
  }
  return result;
}

/** The process list and the In the schedule table. */
function renderProcesses() {
  $("processCount").textContent = processes().length;
  $("scheduledCount").textContent = runs().length;

  const items = processes().map(p => {
    const details = [stepsText(p.steps), `${formatG(p.kWh)} kWh`];
    if (p.deadline) details.push(`due ${p.deadline}`);
    if (p.optimFlex !== null) details.push(`shift ${p.optimFlex}`);
    if (p.runs.length) details.push(`${p.runs.length}× in the schedule`);
    return el("li", {
      class: "process-item", draggable: "true", tabindex: 0, "data-id": p.id,
      style: `--item-color: ${colorFor(p.steps[0].machine)}`,
      title: "Drag onto the chart to run it there",
      ondragstart: event => startDrag(event, p),
      ondragend: event => endDrag(event),
      onkeydown: event => onListKey(event, p.id),
    },
      el("span", { class: "grip", text: "⋮⋮", "aria-hidden": "true" }),
      el("div", { class: "body" },
        el("div", { class: "title", text: p.name }),
        el("div", { class: "details", text: details.join(" · ") })),
      el("button", {
        type: "button", class: "icon quiet", text: "✎",
        title: "Edit or delete the process", "aria-label": `Edit ${p.name}`,
        onclick: event => { event.stopPropagation(); run(() => editProcess(p.id)); },
      }),
      el("button", {
        type: "button", class: "icon", text: "+",
        title: "Run it where it costs the least", "aria-label": `Run ${p.name} where it costs the least`,
        onclick: event => { event.stopPropagation(); run(() => autoPlace(p.id)); },
      }));
  });
  if (!items.length) items.push(el("li", { class: "empty", text: "Create a process: it shows up here" }));
  $("processList").replaceChildren(...items);

  const proposed = proposedStarts();
  const rows = runs().map(r => {
    let time = `${r.startTime} – ${r.endTime}`, className = "";
    if (proposed.has(r.id)) {
      time = `${r.startTime} → ${quarterToLabel(proposed.get(r.id))}`;
      className = "proposed";
    } else if (r.problem) {
      className = "problem";
    }
    if (r.id === app.selectedRun) className += " selected";
    return el("tr", { class: className.trim() || null, "data-id": r.id,
                      title: r.problem || stepsText(r.steps),
                      onclick: () => selectRun(r.id) },
      el("td", { text: r.name }),
      el("td", { text: time }),
      el("td", { class: "num", text: r.cost ? money(r.cost.total) : "–" }),
      el("td", { text: r.deadline || "–" }),
      el("td", { class: "remove" }, el("button", {
        type: "button", class: "minus", text: "−",
        title: "Take this run out of the schedule", "aria-label": `Take ${r.name} ${r.startTime} out of the schedule`,
        onclick: event => { event.stopPropagation(); run(() => removeRun(r.id)); },
      })));
  });
  if (!rows.length) {
    rows.push(el("tr", { class: "empty-row" }, el("td", {
      class: "empty", colspan: 5,
      text: "Nothing scheduled yet. Drag a process onto the chart or press +." })));
  }
  $("processRows").replaceChildren(...rows);
  updateRunButtons();
}

function updateRunButtons() {
  const selected = Boolean(runById(app.selectedRun));
  for (const id of ["earlier", "later", "editRun", "editDependencies"]) $(id).disabled = !selected;
}

/** Selects a run in the table and the chart, null for none. */
function selectRun(runId, scroll = true) {
  app.selectedRun = runId;
  for (const node of $("processRows").rows) {
    const selected = runId !== null && node.dataset.id === String(runId);
    node.classList.toggle("selected", selected);
    if (selected && scroll) node.scrollIntoView({ block: "nearest" });
  }
  chart.setSelected(runId);
  updateRunButtons();
}

function selectedRun() {
  const selected = runById(app.selectedRun);
  if (!selected) throw new Error("Select a process in the schedule first");
  return selected;
}

/** The − next to the selected run in the chart (anchor: its top right corner). */
function placeRemoveButton(anchor) {
  const button = $("chartRemove");
  const area = button.parentElement;
  if (!anchor || app.dragging !== null) {
    button.hidden = true;
    return;
  }
  const x = Math.min(Math.max(anchor.x - 9, 0), area.clientWidth - 22);
  const y = Math.min(Math.max(anchor.y - 11, 0), area.clientHeight - 22);
  button.style.transform = `translate(${x}px, ${y}px)`;
  const r = runById(app.selectedRun);
  if (r) button.title = `Take ${r.name} (${r.startTime}–${r.endTime}) out of the schedule`;
  button.hidden = false;
}

// ---------------------- Drag from the list ------------------------- //
// The browser drags a small chip with the name (not a picture of the list
// item); the chart shows the process gliding along where it would run.

function startDrag(event, process) {
  app.dragging = process.id;
  app.dropped = false;
  event.dataTransfer.setData("application/x-process", String(process.id));
  event.dataTransfer.effectAllowed = "copy";
  const chip = el("div", { class: "drag-chip", style: `--item-color: ${colorFor(process.steps[0].machine)}` },
    el("span", { class: "dot" }), process.name);
  document.body.append(chip);
  event.dataTransfer.setDragImage(chip, 12, 14);
  setTimeout(() => chip.remove(), 0);
  event.currentTarget.classList.add("dragging");
  placeRemoveButton(null);
}

function endDrag(event) {
  app.dragging = null;
  event.currentTarget.classList.remove("dragging");
  // Dropped: the preview stays until the new state replaces it
  if (!app.dropped) chart.setPreviews([]);
}

/** True if quarter q is inside the working hours (not lunch). */
function isWorking(q) {
  const h = app.state.hours;
  if (!(h.startIndex <= q && q < h.endIndex)) return false;
  return !(h.lunchStartIndex !== null && h.lunchStartIndex <= q && q < h.lunchEndIndex);
}

/** First start from `from` where a step of `quarters` on machine fits: in
 *  the working hours (after-hours machines only have to start in them)
 *  and while the machine is free. null if nothing fits. */
function firstFit(machine, quarters, from, busy) {
  const outside = (app.state.machines.find(m => m.name === machine) || {}).allowOutsideHours;
  for (let s = from; s + quarters <= QUARTERS_PER_DAY; s++) {
    const end = s + quarters;
    if (outside ? !isWorking(s) : !Array.from({ length: quarters }, (_, i) => s + i).every(isWorking)) continue;
    if (busy.some(([m, a, b]) => m === machine && a < end && s < b)) continue;
    return s;
  }
  return null;
}

/** Where the steps would go if the run started at start, by the same
 *  rules the server uses (working hours, busy machines, what each step
 *  waits for). The server still has the last word, e.g. on deadlines. */
function dropPreviews(process, start) {
  const busy = blocks().map(b => [b.machine, b.startIndex, b.endIndex]);
  const ends = [];
  const previews = [];
  for (const step of process.steps) {
    const from = Math.max(start, ...step.after.map(j => ends[j]));
    const at = firstFit(step.machine, step.quarters, from, busy);
    if (at === null) return [];
    ends.push(at + step.quarters);
    busy.push([step.machine, at, at + step.quarters]);
    previews.push({ name: step.machine, kW: step.kW, startIndex: at, endIndex: at + step.quarters });
  }
  return previews;
}

function onDropHover(quarter) {
  const process = processById(app.dragging);
  chart.setPreviews(process && quarter !== null ? dropPreviews(process, quarter) : []);
}

function onDrop(quarter) {
  const processId = app.dragging;
  app.dropped = true;
  if (processId !== null) run(() => scheduleAt(processId, quarter));
}

// ------------------------------- Chart ------------------------------ //

function plot() {
  const state = app.state;
  chart.setData({
    rows: state.rows,
    blocks: state.blocks,
    maxCap: state.maxCapacity,
    previews: [],
    colorFor,
    hours: state.hours,
    ghosts: state.proposal ? state.proposal.blocks : null,
    currency: state.currency,
  });
  chart.setSelected(app.selectedRun);
  showProposalBar();
  updateStats();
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
  } : { peak: "–", peakTime: "–", own: "–" };
  for (const [key] of STAT_TILES) $(`stat-${key}`).textContent = values[key];

  // The tiles always show the real schedule. Below them: the change the
  // proposal would give, or the one the accepted proposal gave as long as
  // the schedule is still the accepted one.
  const proposal = app.state.proposal;
  let peak = ["", ""], cost = ["", ""];
  if (proposal) {
    peak = peakChangeText(proposal.peakReductionKW, true);
    if (proposal.costSaving !== null) cost = costChangeText(proposal.costSaving, currency(), true);
  } else if (app.applied && app.applied.key === scheduleKey(blocks())) {
    peak = peakChangeText(app.applied.reductionKW, false);
    if (app.applied.costSaving !== null) {
      cost = costChangeText(app.applied.costSaving, currency(), false);
    }
  } else {
    app.applied = null;
  }
  for (const [id, [text, className]] of [["stat-change", peak], ["stat-cost-change", cost]]) {
    $(id).textContent = text;
    $(id).className = `change ${className}`.trim();
  }
  updateCostCard();
}

/** The cost card: the day's energy cost (kWh at each quarter's price) plus
 *  its power cost (the power fee on the day's peak), and where the prices
 *  come from. The fixed fee is left out, the breakdown dialog has it. */
function updateCostCard() {
  const s = app.state.summary;
  const source = app.state.priceSource;
  const priced = Boolean(s && s.energyCost !== null);
  const unit = currency();
  const kWh = s ? s.areaEnergyKWh + s.privateEnergyKWh : 0;
  $("costTotal").textContent = priced ? money(s.energyCost + s.powerCost) : "–";
  $("costEnergy").textContent = priced ? money(s.energyCost) : "–";
  $("costPower").textContent = priced ? money(s.powerCost) : "–";
  $("costEnergyDetail").textContent = !s ? "" : `${thousands(kWh)} kWh` +
    (priced && kWh > 0 ? ` · avg ${(s.energyCost / kWh).toFixed(2)} ${unit}/kWh` : "");
  $("costPowerDetail").textContent = !s ? "" : `peak ${s.peakTotalKW.toFixed(1)} kW` +
    (priced ? ` · ${s.powerPricePerKW.toFixed(2)} ${unit}/kW` : "");
  $("costNote").textContent = !s ? "" : priced
    ? `Own processes ${money(s.privateCost)} · fixed grid fee ${money(s.fixedCost)}/day not included`
    : "No prices for this day, so nothing can be priced";
  $("costBreakdown").disabled = !priced;

  const badge = $("priceBadge");
  if (!source) {
    badge.textContent = "No prices";
    badge.className = "price-badge none";
    badge.title = "There are no spot prices for this day";
  } else if (source.madeUp) {
    badge.textContent = "⚠ MADE-UP prices";
    badge.className = "price-badge made-up";
    badge.title = "There are no real SE3 prices for this day yet. These are made up, so " +
                  "the costs are only an example.";
  } else if (/elbruk/i.test(source.source)) {
    badge.textContent = "SE3 · elbruk.se";
    badge.className = "price-badge";
    badge.title = `${source.source}: the month's SE3 spot price level is real, ` +
                  "how it is spread over the day's quarters is estimated.";
  } else {
    badge.textContent = source.source;
    badge.className = "price-badge";
    badge.title = `Spot prices from ${source.source}`;
  }
}

function showProposalBar() {
  const proposal = app.state.proposal;
  $("proposalBar").hidden = !proposal;
  if (!proposal) return;
  let text = `Proposal: ${plural(movedProcesses(proposal), "process")} would move (dashed ` +
             `outlines), peak ${proposal.before.peakTotalKW.toFixed(1)} → ` +
             `${proposal.after.peakTotalKW.toFixed(1)} kW`;
  if (proposal.costSaving !== null) {
    text += `, cost ${money(proposal.before.totalCost)} → ${money(proposal.after.totalCost)}`;
  }
  $("proposalText").textContent = text;
}

function movedProcesses(proposal) {
  return new Set(proposal.blocks.map(b => b.groupId ?? `block${b.id}`)).size;
}

function onChartHover(row) {
  if (row === null) {
    $("cursorText").textContent = "Hover the chart to inspect a quarter";
    return;
  }
  let text = `${quarterToLabel(row.index)}–${quarterToLabel(row.index + 1)}    ` +
             `Area ${row.areaKW.toFixed(1)} kW    Own ${formatG(row.privateKW)} kW    ` +
             `Total ${row.totalKW.toFixed(1)} kW`;
  if (row.priceKWh !== null) {
    text += `    Price ${row.priceKWh.toFixed(2)} ${currency()}/kWh (spot ${row.spotKWh.toFixed(2)}` +
            (madeUpPrices() ? ", made-up prices)" : ")");
  }
  $("cursorText").textContent = text;
}

function onChartClick() {
  selectRun(null);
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
  $("machineName").focus();
  if (app.steps.length === 1 && !app.steps[0].machine) {
    app.steps[0].machine = name;
    renderNewProcess();
  }
  setStatus(`Added machine ${name}` + (allowOutside ? " (may run after hours)" : ""));
}

async function editMachine(name = app.selectedMachine) {
  if (!name) throw new Error("Select a machine first");
  const machine = app.state.machines.find(m => m.name === name);
  const changes = await machineDialog(machine);
  if (!changes) return;
  await call("editMachine", { name, ...changes });
  if (changes.newName !== name) {
    // Keep the machine's colour and its place in the new process form
    if (app.machineColors.has(name)) {
      app.machineColors.set(changes.newName, app.machineColors.get(name));
      app.machineColors.delete(name);
    }
    for (const step of app.steps) if (step.machine === name) step.machine = changes.newName;
    renderNewProcess();
    plot();
  }
  selectMachine(changes.newName);
  setStatus(`Saved ${changes.newName}: ${formatG(changes.kW)} kW` +
            (changes.allowOutsideHours ? ", may run after hours" : ""));
}

async function toggleOutsideHours(name) {
  const machine = app.state.machines.find(m => m.name === name);
  const allowed = !machine.allowOutsideHours;
  const outside = await call("setMachineAllowOutsideHours", { name, allowed });
  selectMachine(name);
  let text = allowed
    ? `${name} may now run through lunch and after closing (it still has to start within the working hours)`
    : `${name} now has to stay within the working hours`;
  if (outside.length) text += `  ·  ${plural(outside.length, "step")} now outside the hours (move them or press Optimize day)`;
  setStatus(text);
}

async function removeMachine() {
  const name = app.selectedMachine;
  if (!name) throw new Error("Select a machine first");
  await call("removeMachine", { name });
  setStatus(`Removed machine ${name}`);
}

async function createProcess() {
  if (!machineNames().length) throw new Error("Add a machine first");
  const steps = app.steps.map((step, index) => {
    const quarters = Number(step.quarters);
    if (!Number.isInteger(quarters) || quarters < 1 || quarters > QUARTERS_PER_DAY) {
      throw new Error(`Quarters of machine ${index + 1} must be a whole number from 1 to ${QUARTERS_PER_DAY}`);
    }
    return { machine: step.machine, quarters, after: step.after };
  });
  const deadline = optionalTime($("processDeadline").value, "Due by");
  const optimFlex = optionalWhole($("processFlex").value, "Max shift");
  const made = await call("createProcess", {
    name: $("processName").value.trim(), steps, deadline, optimFlex });
  // Ready for the next one: same first machine, a fresh default name
  app.steps = [{ machine: steps[0].machine, quarters: DEFAULT_QUARTERS, after: [] }];
  $("processDeadline").value = "";
  $("processFlex").value = "";
  app.nameIsDefault = true;
  renderNewProcess();
  const item = $("processList").querySelector(`[data-id="${made.id}"]`);
  if (item) item.scrollIntoView({ block: "nearest" });
  setStatus(`Created ${made.name}. Drag it onto the chart, or press + to run it where it costs the least.`);
}

/** A process from the list dropped on the chart at quarter start. */
async function scheduleAt(processId, start) {
  const made = await call("scheduleProcessAt", { id: processId, startIndex: start });
  selectRun(made.id);
  const info = runById(made.id);
  let text = `${made.name} runs ${made.startTime}–${made.endTime}`;
  if (made.startIndex !== start) text += ` (first valid time from ${quarterToLabel(start)})`;
  if (info && info.cost) text += `, costs ${money(info.cost.total)}`;
  setStatus(text);
}

/** The + button: where the process costs the least. */
async function autoPlace(processId) {
  setStatus("Looking for the cheapest time…");
  document.body.classList.add("busy");
  let result;
  try {
    result = await call("autoScheduleProcess", { id: processId });
  } finally {
    document.body.classList.remove("busy");
  }
  const made = result.run;
  selectRun(made.id);
  let text = `${made.name} runs ${made.startTime}–${made.endTime}`;
  if (result.cost) {
    text += ` for ${money(result.cost.total)}`;
    // What the whole day costs less than with the earliest start
    const saving = result.saving;
    if (saving >= 0.005) {
      text += `, the day costs ${money(saving)} less than starting as early as possible ` +
              `(${result.earliest.startTime})`;
    } else {
      text += ", as cheap as starting as early as possible";
    }
  } else {
    text += " (no prices for this day: placed for the lowest peak)";
  }
  setStatus(text);
}

async function moveStep(blockId, newStartIndex) {
  const block = await call("moveProcess", { id: blockId, startIndex: newStartIndex });
  selectRun(block.groupId);
  setStatus(`Moved ${block.processName} (${block.machine}) to ${block.startTime}–${block.endTime}`);
}

async function shiftSelected(quarters) {
  const moved = await call("shiftRun", { id: selectedRun().id, quarters });
  setStatus(`Moved ${moved.name} to ${moved.startTime}–${moved.endTime}`);
}

async function removeRun(runId = selectedRun().id) {
  const r = runById(runId);
  await call("removeRun", { id: runId });
  if (app.selectedRun === runId) selectRun(null);
  setStatus(`Took ${r.name} (${r.startTime}–${r.endTime}) out of the schedule`);
}

/** ✎ on a process in the list: rename, change the defaults, or delete it. */
async function editProcess(processId) {
  const process = processById(processId);
  const changes = await processDialog(process);
  if (!changes) return;
  if (changes === "delete") {
    await deleteProcess(process);
    return;
  }
  const saved = await call("editProcess", { id: process.id, ...changes });
  let text = `Saved ${saved.name}`;
  text += saved.deadline ? `, new runs due by ${saved.deadline}` : ", no deadline for new runs";
  text += saved.optimFlex === null ? ", general max shift" : `, max shift ${saved.optimFlex}`;
  setStatus(text);
}

async function deleteProcess(process) {
  if (process.runs.length) {
    const ok = await showDialog(`Delete ${process.name}?`, [el("p", { class: "muted",
      text: `It is in the schedule ${process.runs.length === 1 ? "once" : `${process.runs.length} times`}. ` +
            `Deleting it takes ${process.runs.length === 1 ? "that run" : "those runs"} out of the schedule too.` })], "Delete");
    if (!ok) return;
  }
  await call("deleteProcess", { id: process.id });
  setStatus(`Deleted ${process.name}`);
}

/** Edit… under the table: deadline and max shift of the selected run. */
async function editRun() {
  const selected = selectedRun();
  const changes = await runDialog(selected);
  if (!changes) return;
  const saved = await call("editRun", { id: selected.id, ...changes });
  let text = `${saved.name} ${saved.startTime}–${saved.endTime}`;
  text += saved.deadline ? `: due by ${saved.deadline}` : ": no deadline";
  text += saved.optimFlex === null ? ", general max shift" : `, max shift ${saved.optimFlex}`;
  if (saved.problem) text += `  ·  ${saved.problem}`;
  setStatus(text);
}

async function editDependencies(runId = selectedRun().id) {
  const selected = runById(runId);
  const chosen = await waitsForDialog(selected);
  if (chosen === null) return;
  const label = `${selected.name} (${selected.startTime}–${selected.endTime})`;
  const names = runList(chosen);
  const moved = await call("setRunWaitsFor", { id: selected.id, waitsFor: chosen });
  selectRun(selected.id);
  let text = chosen.length ? `${label} waits for ${names}` : `${label} waits for nothing`;
  if (moved.length) text += `. Pushed later: ${runList(moved)}`;
  setStatus(text);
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
  if (outside.length) text += `  ·  ${plural(outside.length, "step")} now outside the hours (move them or press Optimize day)`;
  setStatus(text);
}

async function logout() {
  try {
    await fetch("/api/logout", { method: "POST", headers: { "Content-Type": "application/json" },
                                 body: "{}" });
  } finally {
    window.location.replace("/login.html");
  }
}

// ---------------------- Optimisation proposal ---------------------- //
// Optimize day -> a proposal (ghosts in the chart, nothing moves)
//   Accept -> the processes move to the proposal
//   Reject (or Esc) -> the proposal is thrown away
// Every proposal is made from the real schedule, so pressing Optimize day
// again never moves a process further than its max shift.

function proposalSummary(proposal) {
  const { before, after } = proposal;
  let text = `${plural(movedProcesses(proposal), "process")} moved, peak ` +
             `${before.peakTotalKW.toFixed(1)} kW at ${before.peakTime} → ` +
             `${after.peakTotalKW.toFixed(1)} kW at ${after.peakTime}`;
  if (proposal.costSaving !== null) {
    text += proposal.costSaving >= 0.005
      ? `, saves ${money(proposal.costSaving)}`
      : `, cost ${money(before.totalCost)} → ${money(after.totalCost)}`;
  }
  return text;
}

async function optimizeDay() {
  if (!app.date) throw new Error("Pick a date first");
  if (!blocks().length) throw new Error("Put a process in the schedule first");
  const flex = Number($("optimFlex").value);
  if (!Number.isInteger(flex) || flex < 0) throw new Error("Max shift must be a whole number, 0 or more");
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
    setStatus(`No cheaper or flatter schedule for ${app.date} within the max shift, nothing would move`);
    return;
  }
  setStatus(`${proposalSummary(proposal)}. Accept to apply it, Reject to keep the schedule as it is.`);
}

async function acceptOptimization() {
  const result = await call("acceptOptimization");
  app.applied = { key: scheduleKey(blocks()), reductionKW: result.peakReductionKW,
                  costSaving: result.costSaving };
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
  await call("rejectOptimization");
  setStatus(`Showing ${shortDate(app.date)}` +
            (!app.state.hasPrices ? ", no prices for this day"
              : madeUpPrices() ? ", made-up prices" : ""));
}

// ------------------------------ Dialogs ----------------------------- //

/** A modal dialog. Resolves true for OK, false for Cancel or Esc.
 *  check(), if given, runs before OK closes it: throw to keep it open.
 *  extra: [text, value] of a red button on the left that closes the
 *  dialog and resolves value instead. */
function showDialog(title, body, okText = null, check = null, extra = null) {
  return new Promise(resolve => {
    const dialog = $("dialog");
    const error = el("p", { class: "form-error", hidden: true });
    const buttons = okText
      ? [el("button", { type: "button", onclick: () => dialog.close("cancel"), text: "Cancel" }),
         el("button", { type: "submit", class: "accent", value: "ok", text: okText })]
      : [el("button", { type: "submit", class: "accent", value: "ok", text: "Close" })];
    if (extra) {
      buttons.unshift(el("button", { type: "button", class: "danger", text: extra[0],
                                     onclick: () => dialog.close(extra[1]) }),
                      el("span", { class: "spacer" }));
    }
    const form = el("form", { method: "dialog" },
      el("h3", { text: title }), ...body, error, el("div", { class: "buttons" }, ...buttons));
    form.addEventListener("submit", event => {
      if (!check) return;
      try {
        check();
      } catch (problem) {
        event.preventDefault();
        error.textContent = problem.message;
        error.hidden = false;
      }
    });
    dialog.replaceChildren(form);
    dialog.returnValue = "";
    dialog.addEventListener("close", () => {
      const value = dialog.returnValue;
      resolve(value === "ok" || (extra && value === extra[1] ? value : false));
    }, { once: true });
    dialog.showModal();
  });
}

function field(label, input) {
  return el("label", { class: "field" }, el("span", { text: label }), input);
}

/** Name, power and after hours of a machine: the changes, or null if cancelled. */
async function machineDialog(machine) {
  const name = el("input", { value: machine.name });
  const kW = el("input", { type: "number", step: "any", min: 0, value: machine.kW,
                           inputmode: "decimal" });
  const outside = el("input", { type: "checkbox", checked: machine.allowOutsideHours });
  let changes = null;
  const ok = await showDialog(`Edit ${machine.name}`, [
    el("p", { class: "muted", text: "Processes on the machine keep their times and use the new power." }),
    field("Name", name),
    field("Power (kW)", kW),
    el("div", { class: "field" }, el("span"),
       el("label", { class: "check" }, outside, "May run after hours")),
  ], "Save", () => {
    if (!name.value.trim()) throw new Error("Give the machine a name");
    const power = Number(kW.value);
    if (kW.value.trim() === "" || !Number.isFinite(power) || power <= 0) {
      throw new Error("Power (kW) must be a number above 0");
    }
    changes = { newName: name.value.trim(), kW: power, allowOutsideHours: outside.checked };
  });
  return ok ? changes : null;
}

/** Name and defaults of a process in the list: the changes, "delete", or
 *  null if cancelled. */
async function processDialog(process) {
  const name = el("input", { value: process.name });
  const deadline = el("input", { class: "time", placeholder: "HH:MM", value: process.deadline || "" });
  const flex = el("input", { class: "tiny", type: "number", min: 0, max: 96, step: 1,
                             value: process.optimFlex ?? "", placeholder: String(app.state.optimFlex) });
  let changes = null;
  const result = await showDialog(`Edit ${process.name}`, [
    el("p", { class: "muted", text: stepsText(process.steps) }),
    field("Name", name),
    el("label", { class: "field" }, el("span", { text: "Due by" }), deadline,
       el("span", { class: "hint", text: "empty for no deadline" })),
    el("label", { class: "field" }, el("span", { text: "Max shift" }), flex,
       el("span", { class: "hint", text: `quarters, empty: general (${app.state.optimFlex})` })),
    el("p", { class: "note", text: "Due by and max shift are what new runs start with. " +
      "Runs already in the schedule keep theirs (Edit… under the table); they do take the new name." }),
  ], "Save", () => {
    if (!name.value.trim()) throw new Error("Give the process a name");
    changes = { name: name.value.trim(),
                deadline: optionalTime(deadline.value, "Due by"),
                optimFlex: optionalWhole(flex.value, "Max shift") };
  }, ["Delete process", "delete"]);
  if (result === "delete") return "delete";
  return result ? changes : null;
}

/** Deadline and max shift of one run: the changes, or null if cancelled. */
async function runDialog(selected) {
  const deadline = el("input", { class: "time", placeholder: "HH:MM", value: selected.deadline || "" });
  const flex = el("input", { class: "tiny", type: "number", min: 0, max: 96, step: 1,
                             value: selected.optimFlex ?? "", placeholder: String(app.state.optimFlex) });
  let changes = null;
  const ok = await showDialog(`${selected.name} ${selected.startTime}–${selected.endTime}`, [
    el("p", { class: "muted", text: stepsText(selected.steps) }),
    el("label", { class: "field" }, el("span", { text: "Due by" }), deadline,
       el("span", { class: "hint", text: "empty for no deadline" })),
    el("label", { class: "field" }, el("span", { text: "Max shift" }), flex,
       el("span", { class: "hint", text: `quarters, empty: general (${app.state.optimFlex})` })),
    el("p", { class: "note",
              text: "Only this run changes. A deadline it already misses is shown in red until it is moved earlier." }),
  ], "Save", () => {
    changes = { deadline: optionalTime(deadline.value, "Due by"),
                optimFlex: optionalWhole(flex.value, "Max shift") };
  });
  return ok ? changes : null;
}

/** True if run startId (directly or not) waits for targetId. */
function waitsFor(byId, startId, targetId) {
  const stack = [...byId.get(startId).waitsFor];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (current === targetId) return true;
    if (!seen.has(current)) {
      seen.add(current);
      stack.push(...byId.get(current).waitsFor);
    }
  }
  return false;
}

/** Pick the runs the given run has to wait for: ids, or null if cancelled. */
async function waitsForDialog(selected) {
  const byId = new Map(runs().map(r => [r.id, r]));
  const others = runs().filter(r => r.id !== selected.id);
  const boxes = new Map();
  const choices = others.map(r => {
    // r cannot be waited for if r already waits for this run
    const cycle = waitsFor(byId, r.id, selected.id);
    const box = el("input", { type: "checkbox", checked: selected.waitsFor.includes(r.id),
                              disabled: cycle });
    boxes.set(r.id, box);
    return el("label", { class: cycle ? "check disabled" : "check" }, box,
      `${r.name}  (${r.startTime}–${r.endTime})` + (cycle ? "  waits for this one" : ""));
  });
  const label = `${selected.name} (${selected.startTime}–${selected.endTime})`;
  const ok = await showDialog(`${selected.name} waits for`, [
    el("p", { class: "muted", text: `${label} may only start after these are finished:` }),
    el("div", { class: "choices" },
      ...(choices.length ? choices : [el("span", { class: "muted", text: "Nothing else is in the schedule." })])),
    el("p", { class: "note", text: "Runs that would start too early are moved later." }),
  ], "Save");
  if (!ok) return null;
  return [...boxes].filter(([, box]) => box.checked).map(([id]) => id);
}

/** What the day costs, per component, for the whole connection and for
 *  the company's own processes. */
function costDialog() {
  const s = app.state.summary;
  if (!s || s.totalCost === null) {
    showDialog("Electricity cost", [el("p", { class: "muted",
      text: "There are no spot prices for this day, so nothing can be priced." })]);
    return;
  }
  const row = (name, total, own, className = null) => el("tr", { class: className },
    el("td", { text: name }), el("td", { class: "num", text: money(total) }),
    el("td", { class: "num", text: money(own) }));
  const lines = s.costBreakdown.map(c => row(c.name, c.total, c.private));
  lines.push(row("Total", s.totalCost, s.privateCost, "sum"));
  const proposal = app.state.proposal;
  const tariff = app.state.tariff;
  const source = app.state.priceSource;
  showDialog(`Electricity cost ${shortDate(s.date)}`, [
    el("p", { class: "muted", text:
      `Whole connection: area forecast and processes. Processes: what the company's own ` +
      `processes add (their energy, and how much they raise the day's peak).` }),
    source && source.madeUp ? el("p", { class: "made-up-note", text:
      "⚠ MADE-UP prices: there are no real SE3 prices for this day yet, so these costs " +
      "are only an example." }) : null,
    el("table", { class: "costs" },
      el("thead", {}, el("tr", {}, el("th", { text: "Part" }),
        el("th", { class: "num", text: "Whole connection" }),
        el("th", { class: "num", text: "Processes" }))),
      el("tbody", {}, ...lines)),
    proposal && proposal.costSaving !== null ? el("p", { class: "note",
      text: `The optimisation proposal would make it ${money(proposal.after.totalCost)} ` +
            `(${costChangeText(proposal.costSaving, currency(), true)[0]}).` }) : null,
    el("p", { class: "note", text:
      `${tariff.name}. The power fee is charged on the month's highest 15-minute power, ` +
      `so each day carries its share: ${money(s.powerPricePerKW)} per kW of its own peak ` +
      `(${s.peakTotalKW.toFixed(1)} kW at ${s.peakTime}).` }),
    tariff.description.length ? el("ul", { class: "tariff" },
      ...tariff.description.map(line => el("li", { text: line }))) : null,
    source && !source.madeUp ? el("p", { class: "note", text: `Spot prices: ${source.source}` +
      (/elbruk/i.test(source.source)
        ? " (the month's level is real, the shape over the day is estimated)." : ".") }) : null,
  ]);
}

function settingsDialog() {
  const options = APPEARANCES.map(([value, label]) => el("label", { class: "check" },
    el("input", { type: "radio", name: "appearance", value, checked: value === app.appearance,
                  onchange: () => setAppearance(value) }), label));
  showDialog("Settings", [
    el("p", { class: "muted", text: "Appearance: light or dark mode, or follow the system setting." }),
    el("div", { class: "choices" }, ...options),
    el("p", { class: "note", text: `Logged in as ${app.state ? app.state.company : "…"}. ` +
                                   "Log out in the top bar to switch company." }),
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
  $("stripe-cost").style.background = app.palette.price;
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
  chart.handleLeave();   // no tooltip over the menu
  const menu = $("menu");
  const item = (text, action, danger = false) => el("button", {
    type: "button", text, class: danger ? "danger-item" : null,
    onclick: () => { closeMenu(); run(action); },
  });
  menu.replaceChildren(
    item("Due by and max shift…", () => editRun()),
    item("Waits for…", () => editDependencies(block.groupId)),
    item(`Take ${block.processName} out of the schedule`, () => removeRun(block.groupId), true));
  menu.style.left = menu.style.top = "0px";   // measure at full width
  menu.hidden = false;
  menu.style.left = `${Math.min(x, window.innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - menu.offsetHeight - 8)}px`;
}

function closeMenu() {
  $("menu").hidden = true;
  app.afterMenuFor = null;
  for (const button of document.querySelectorAll("button.after-pick[aria-expanded=true]")) {
    button.setAttribute("aria-expanded", "false");
  }
}

// ------------------------------ Set-up ----------------------------- //

/** The cost card on the left, the other tiles stacked beside it (one
 *  line each: name, and any change under it, then the value). */
function buildStatTiles() {
  const tiles = STAT_TILES.map(([key, name]) => el("div", { class: "stat compact" },
    el("span", { class: "stripe", id: `stripe-${key}` }),
    el("div", { class: "label" },
      el("div", { class: "name", text: name }),
      key === "peak" ? el("div", { class: "change", id: "stat-change" }) : null),
    el("div", { class: "value", id: `stat-${key}`, text: "–" })));
  $("stats").replaceChildren(buildCostCard(), ...tiles);
}

/** The sum in large type, energy and power under it, the price source in
 *  a badge. A click anywhere but its buttons opens the breakdown. */
function buildCostCard() {
  const part = (key, name) => el("div", { class: "cost-part" },
    el("div", { class: "name", text: name }),
    el("div", { class: "part-value", id: `cost${key}`, text: "–" }),
    el("div", { class: "detail", id: `cost${key}Detail` }));
  return el("div", {
    class: "stat cost-card clickable", id: "costCard",
    title: "Click to see what the day costs, part by part",
    onclick: event => { if (!event.target.closest("button")) costDialog(); },
  },
    el("span", { class: "stripe", id: "stripe-cost" }),
    el("div", { class: "cost-body" },
      el("div", { class: "cost-head" },
        el("span", { class: "name", text: "Cost of energy and power use" }),
        el("span", { class: "price-badge", id: "priceBadge" }),
        el("span", { class: "spacer" }),
        el("button", { type: "button", class: "info", "data-info": "cost",
                       "aria-label": "About the cost", text: "i" })),
      el("div", { class: "cost-main" },
        el("span", { class: "hero", id: "costTotal", text: "–" }),
        el("span", { class: "change", id: "stat-cost-change" })),
      el("div", { class: "cost-parts" }, part("Energy", "Energy (kWh)"), part("Power", "Power (kW)")),
      el("div", { class: "cost-foot" },
        el("span", { class: "cost-note", id: "costNote" }),
        el("button", { type: "button", class: "small", id: "costBreakdown", text: "Breakdown…",
                       onclick: costDialog }))));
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
  $("dateButton").addEventListener("click", toggleCalendar);
  $("prevDay").addEventListener("click", () => stepDay(-1));
  $("nextDay").addEventListener("click", () => stepDay(1));
  $("settingsButton").addEventListener("click", settingsDialog);
  $("logoutButton").addEventListener("click", logout);

  $("setHours").addEventListener("click", () => run(setWorkingHours));
  onEnter(["workStart", "workEnd", "lunchStart", "lunchEnd"], setWorkingHours);

  $("machineForm").addEventListener("submit", e => { e.preventDefault(); run(addMachine); });
  $("editMachine").addEventListener("click", () => run(() => editMachine()));
  $("removeMachine").addEventListener("click", () => run(removeMachine));

  $("processForm").addEventListener("submit", e => { e.preventDefault(); run(createProcess); });
  $("addStep").addEventListener("click", () => run(addStep));
  $("processName").addEventListener("input", () => {
    // Typing makes it the user's own name, clearing it brings the default back later
    app.nameIsDefault = $("processName").value.trim() === "";
  });

  $("earlier").addEventListener("click", () => run(() => shiftSelected(-1)));
  $("later").addEventListener("click", () => run(() => shiftSelected(1)));
  $("editRun").addEventListener("click", () => run(editRun));
  $("editDependencies").addEventListener("click", () => run(() => editDependencies()));
  $("chartRemove").addEventListener("click", () => run(() => removeRun()));
  $("processTable").addEventListener("keydown", onProcessTableKey);

  $("setMaxCap").addEventListener("click", () => run(setMaxCapacity));
  onEnter(["maxCap"], setMaxCapacity);
  $("optimize").addEventListener("click", () => run(optimizeDay));
  $("accept").addEventListener("click", () => run(acceptOptimization));
  $("reject").addEventListener("click", () => run(rejectOptimization));

  for (const button of document.querySelectorAll("button.info")) {
    button.addEventListener("click", () => toggleInfo(button));
  }
  // A click anywhere closes an info box or the menu
  document.addEventListener("mousedown", event => {
    if (!event.target.closest("button.info")) closeInfo();
    if (!event.target.closest("#menu, button.after-pick")) closeMenu();
    if (!event.target.closest("#calendar, #dateButton")) app.calendar.close();
  });
  window.addEventListener("resize", () => { closeInfo(); closeMenu(); app.calendar.close(); });
  // Keep "Today" right when the page stays open past midnight
  setInterval(updateDates, 60 * 1000);
  $("sidebar").addEventListener("scroll", closeInfo);
  document.addEventListener("keydown", onKey);
  darkQuery.addEventListener("change", () => {
    if (app.appearance === "system") applyAppearance();
  });
}

/** Up/Down pick a run, Delete or Backspace takes it out of the schedule. */
function onProcessTableKey(event) {
  const list = runs();
  if (!list.length) return;
  if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    if (app.selectedRun !== null) run(() => removeRun());
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const index = list.findIndex(r => r.id === app.selectedRun);
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next = index === -1 ? 0 : Math.min(Math.max(index + step, 0), list.length - 1);
    selectRun(list[next].id);
  }
}

/** In the process list: Enter or + runs it where it costs the least. */
function onListKey(event, processId) {
  if (event.key === "Enter" || event.key === "+") {
    event.preventDefault();
    run(() => autoPlace(processId));
  }
}

/** Delete or Backspace with a run selected (and no field in use) takes it out. */
function isTyping(target) {
  return target.closest("input, select, textarea, dialog, [contenteditable]") !== null;
}

function onKey(event) {
  if ((event.key === "Delete" || event.key === "Backspace") && app.selectedRun !== null &&
      !$("dialog").open && !isTyping(event.target) && !event.target.closest("#processTable, .process-item")) {
    event.preventDefault();
    run(() => removeRun());
    return;
  }
  if (event.key !== "Escape" || $("dialog").open) return;
  if (app.calendar.isOpen) app.calendar.close(true);
  else if (!$("menu").hidden) closeMenu();
  else if (app.infoButton) closeInfo();
  else if (app.state && app.state.proposal) run(rejectOptimization);
}

function init() {
  app.calendar = new MonthCalendar($("calendar"), {
    onPick: day => run(() => changeDay(day, app.horizon)),
    onClose: () => $("dateButton").setAttribute("aria-expanded", "false"),
  });
  chart = new PowerChart($("chart"), {
    onClick: onChartClick,
    onHover: onChartHover,
    onSelect: groupId => selectRun(groupId),
    onDrawn: placeRemoveButton,
    onMove: (blockId, start) => run(() => moveStep(blockId, start)),
    onMenu: showMenu,
    onDropHover,
    onDrop,
  });
  buildStatTiles();
  app.appearance = loadAppearance();
  applyAppearance();
  bindControls();
  setUpFolds();

  run(async () => {
    // Today, or the day with a forecast nearest to it
    await request({ date: localToday() });
    if (app.state.loadError) showError(app.state.loadError);
    else if (!app.date) setStatus("No area forecast to show");
    else {
      setStatus(`Logged in as ${app.state.company}. Showing ${shortDate(app.date)}` +
                (!app.state.hasPrices ? ", no prices for this day"
                  : madeUpPrices() ? ", made-up prices" : ""));
    }
  });
}

init();
