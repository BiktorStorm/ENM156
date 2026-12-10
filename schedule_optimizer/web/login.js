"use strict";

// The login page: log in to a company or create a new one. #
//
// Both post the company name and password as JSON to webGUI.py
// (/api/login or /api/register). The server answers with a session cookie
// and the browser goes on to the schedule (/). Passwords are only sent to
// the server, never stored in the browser.

const APPEARANCE_KEY = "scheduleOptimizer.appearance";
const MIN_PASSWORD_LENGTH = 8;
const $ = id => document.getElementById(id);

let creating = false;   // the form creates a new company instead of logging in

function applyAppearance() {
  let saved = null;
  try { saved = localStorage.getItem(APPEARANCE_KEY); } catch { /* private mode */ }
  const dark = saved === "dark" ||
    (saved !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  const palette = dark ? DARK : LIGHT;
  const root = document.documentElement;
  for (const [key, value] of Object.entries(palette)) root.style.setProperty(`--${key}`, value);
  root.style.colorScheme = dark ? "dark" : "light";
}

function setMode(create) {
  creating = create;
  $("formTitle").textContent = create ? "Create a company" : "Log in";
  $("formIntro").textContent = create
    ? "A new company starts with no machines or processes. Choose a password of at " +
      `least ${MIN_PASSWORD_LENGTH} characters.`
    : "Log in with your company to plan its machines and processes.";
  $("submit").textContent = create ? "Create company" : "Log in";
  $("switchMode").textContent = create ? "I already have a company" : "Create a new company";
  $("repeatRow").hidden = !create;
  $("password").autocomplete = create ? "new-password" : "current-password";
  showError(null);
  $("company").focus();
}

function showError(message) {
  $("error").hidden = !message;
  $("error").textContent = message || "";
}

async function submit(event) {
  event.preventDefault();
  const company = $("company").value.trim();
  const password = $("password").value;
  if (!company) return showError("Give the company name");
  if (!password) return showError("Give the password");
  if (creating) {
    if (password.length < MIN_PASSWORD_LENGTH) {
      return showError(`The password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    if (password !== $("repeat").value) return showError("The passwords are not the same");
  }
  $("submit").disabled = true;
  try {
    const response = await fetch(creating ? "/api/register" : "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ company, password }),
    });
    const reply = await response.json().catch(() => ({}));
    if (!response.ok) {
      showError(reply.error || `The server answered ${response.status}`);
      $("password").select();
      return;
    }
    window.location.replace("/");
  } catch {
    showError("Cannot reach the server. Is webGUI.py still running?");
  } finally {
    $("submit").disabled = false;
  }
}

applyAppearance();
$("loginForm").addEventListener("submit", submit);
$("switchMode").addEventListener("click", () => setMode(!creating));
