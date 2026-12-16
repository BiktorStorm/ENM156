import argparse
import bisect
import datetime
import json
import mimetypes
import re
import threading
import webbrowser
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import accounts
import tariff as tariffModule
import timeUtils
from InterfaceGUI import GUIinstance

# The GUI in a web browser, served on a localhost port. #
#
#     python webGUI.py                  -> http://127.0.0.1:8000
#     python webGUI.py --port 8080      -> another port
#     python webGUI.py --no-browser     -> do not open a browser tab
#
# Like GUI.py (the Tkinter version) it only talks to the backend through
# GUIinstance. The pages live in web/ (login.html, index.html, style.css,
# *.js) and are plain HTML and JavaScript, so nothing has to be installed.
#
# Companies: the first page is the login (web/login.html). A company logs
# in with its name and password, or creates a new account there (see
# accounts.py). The server then sets a session cookie, and every request
# with it works on that company's own Workspace: its own GUIinstance with
# its machines, processes and schedule. Companies never see each other's
# data. Without a valid session the API answers 401 and / sends the
# browser to the login page.
#
# The browser sends every change as POST /api/action with a JSON body
#     {"action": "addMachine", "args": {...}, "date": "...", "horizon": "..."}
# and gets back {"result": ..., "state": {...}}, or {"error": "...",
# "state": {...}} with status 400 if the backend refused it. state is
# everything the page shows for that date and horizon (see Workspace.state),
# so the page simply redraws from it. GET /api/state gives the state alone.
# POST /api/login, /api/register and /api/logout handle the session.
#
# Schedules live in memory and are gone when the server stops. Accounts are
# kept in a file (see accounts.py).

WEB_DIRECTORY = Path(__file__).resolve().parent / "web"
DEFAULT_PORT = 8000
TIME_PATTERN = re.compile(r"^\d{1,2}:\d{2}$")
SESSION_COOKIE = "so_session"


# ------------------------- Checking input ------------------------- #
# The browser checks the forms too, these give the same plain messages
# when something odd gets through.

def number(args: dict, key: str, what: str) -> float:
    try:
        return float(args[key])
    except (KeyError, TypeError, ValueError):
        raise ValueError(f"{what} must be a number") from None


def whole(args: dict, key: str, what: str) -> int:
    value = number(args, key, what)
    if value != int(value):
        raise ValueError(f"{what} must be a whole number")
    return int(value)


def optionalWhole(args: dict, key: str, what: str) -> int | None:
    """A whole number of 0 or more, None when empty."""
    value = args.get(key)
    if value is None or str(value).strip() == "":
        return None
    result = whole(args, key, what)
    if result < 0:
        raise ValueError(f"{what} must be 0 or more")
    return result


def text(args: dict, key: str, what: str) -> str:
    value = args.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Give {what}")
    return value.strip()


def time(args: dict, key: str, what: str, optional: bool = False) -> str | None:
    """'HH:MM' between 00:00 and 24:00, or None for an optional empty time."""
    value = args.get(key)
    if optional and (value is None or str(value).strip() == ""):
        return None
    value = str(value or "").strip()
    if not TIME_PATTERN.match(value):
        raise ValueError(f"{what} must be a time like 08:00")
    hours, minutes = (int(part) for part in value.split(":"))
    if minutes >= 60 or hours * 60 + minutes > 24 * 60:
        raise ValueError(f"{what} must be between 00:00 and 24:00")
    return f"{hours:02d}:{minutes:02d}"


def steps(args: dict) -> list[dict]:
    """The machine steps of a new process: [{"machine", "quarters", "after"}, ...],
    after: indices of the earlier steps it waits for."""
    value = args.get("steps")
    if not isinstance(value, list) or not value:
        raise ValueError("Add at least one machine to the process")
    result = []
    for index, step in enumerate(value):
        if not isinstance(step, dict):
            raise ValueError("Every step needs a machine and quarters")
        quarters = whole(step, "quarters", "Quarters")
        if not 1 <= quarters <= timeUtils.QUARTERS_PER_DAY:
            raise ValueError(f"Quarters must be between 1 and {timeUtils.QUARTERS_PER_DAY}")
        after = idList(step, "after")
        if any(not 0 <= j < index for j in after):
            raise ValueError(f"Machine {index + 1} can only wait for the machines before it")
        result.append({"machine": text(step, "machine", "every step a machine"),
                       "quarters": quarters, "after": after})
    return result


def idList(args: dict, key: str) -> list[int]:
    value = args.get(key) or []
    if not isinstance(value, list):
        raise ValueError(f"{key} must be a list")
    return [int(v) for v in value]


def nearestDate(dates: list[str], target: str | None) -> str | None:
    """The date in dates (sorted 'YYYY-MM-DD') closest to target, today
    when target is not a date. The earlier one on a tie, None without dates."""
    if not dates:
        return None
    try:
        wanted = datetime.date.fromisoformat(str(target))
    except ValueError:
        wanted = datetime.date.today()
    index = bisect.bisect_left(dates, wanted.isoformat())
    candidates = dates[max(0, index - 1):index + 1]
    return min(candidates,
               key=lambda d: abs((datetime.date.fromisoformat(d) - wanted).days))


def errorMessage(error: Exception) -> str:
    # str(KeyError("x")) is "'x'", the message itself reads better
    if isinstance(error, KeyError) and error.args:
        return str(error.args[0])
    return str(error) or type(error).__name__


# ---------------------------- Workspace --------------------------- #

class Workspace:
    """One company's GUIinstance and the actions the page may call on it.
    A lock lets one request at a time touch it; other companies' requests
    run on their own workspaces at the same time."""

    def __init__(self, gui: GUIinstance):
        self.gui = gui
        self.lock = threading.Lock()
        # The day of the request being handled, see pickDay
        self.date: str | None = None
        self.horizon: str | None = None
        self.horizons: list[str] = []
        self.dates: list[str] = []
        self.loadError: str | None = None
        self.priceDays = 0
        try:
            gui.loadAreaData()
        except Exception as error:
            self.loadError = f"Could not load the area forecast: {errorMessage(error)}"
        try:
            self.priceDays = gui.loadPriceData()
        except Exception as error:
            self.loadError = self.loadError or f"Could not load the prices: {errorMessage(error)}"

        self.actions = {
            "addMachine": self.addMachine,
            "editMachine": self.editMachine,
            "removeMachine": lambda a: self.gui.removeMachine(text(a, "name", "a machine")),
            "setMachineAllowOutsideHours": lambda a: self.gui.setMachineAllowOutsideHours(
                text(a, "name", "a machine"), bool(a.get("allowed"))),
            "createProcess": self.createProcess,
            "editProcess": self.editProcess,
            "deleteProcess": lambda a: self.gui.deleteProcess(whole(a, "id", "Process")),
            "scheduleProcessAt": lambda a: self.gui.scheduleProcessAt(
                whole(a, "id", "Process"), whole(a, "startIndex", "Start")),
            "autoScheduleProcess": self.autoScheduleProcess,
            "removeRun": lambda a: self.gui.removeRun(whole(a, "id", "Run")),
            "shiftRun": lambda a: self.gui.shiftRun(
                whole(a, "id", "Run"), whole(a, "quarters", "Quarters")),
            "editRun": self.editRun,
            "setRunWaitsFor": lambda a: self.gui.setRunWaitsFor(
                whole(a, "id", "Run"), idList(a, "waitsFor")),
            "moveProcess": lambda a: self.gui.moveProcess(
                whole(a, "id", "Process"), whole(a, "startIndex", "Start")),
            "setMaxCapacity": self.setMaxCapacity,
            "setWorkingHours": self.setWorkingHours,
            "previewOptimization": self.previewOptimization,
            "acceptOptimization": lambda a: self.gui.acceptOptimization(),
            "rejectOptimization": lambda a: self.gui.rejectOptimization(),
        }

    # ---------------------------- Actions ---------------------------- #
    # Every action gets the request's args. self.date and self.horizon are
    # the day the page shows (set by handle before the action runs).

    def addMachine(self, args: dict) -> dict:
        kW = number(args, "kW", "Power (kW)")
        return self.gui.addMachine(text(args, "name", "the machine a name"), kW,
                                   bool(args.get("allowOutsideHours")))

    def editMachine(self, args: dict) -> dict:
        return self.gui.editMachine(text(args, "name", "a machine"),
                                    text(args, "newName", "the machine a name"),
                                    number(args, "kW", "Power (kW)"),
                                    bool(args.get("allowOutsideHours")))

    def createProcess(self, args: dict) -> dict:
        return self.gui.createProcess(
            str(args.get("name") or "").strip(), steps(args), False,
            time(args, "deadline", "Due by", optional=True),
            optionalWhole(args, "optimFlex", "Max shift"))

    def editProcess(self, args: dict) -> dict:
        return self.gui.editProcess(
            whole(args, "id", "Process"), name=text(args, "name", "the process a name"),
            deadline=time(args, "deadline", "Due by", optional=True),
            optimFlex=optionalWhole(args, "optimFlex", "Max shift"))

    def editRun(self, args: dict) -> dict:
        return self.gui.editRun(
            whole(args, "id", "Run"),
            deadline=time(args, "deadline", "Due by", optional=True),
            optimFlex=optionalWhole(args, "optimFlex", "Max shift"))

    def autoScheduleProcess(self, args: dict) -> dict:
        if not self.date:
            raise ValueError("Pick a date first")
        return self.gui.autoScheduleProcess(whole(args, "id", "Process"),
                                            self.date, self.horizon)

    def setMaxCapacity(self, args: dict):
        value = args.get("maxKW")
        if value is None or str(value).strip() == "":
            self.gui.setMaxCapacity(None)
            return
        maxKW = number(args, "maxKW", "Max capacity")
        if maxKW <= 0:
            raise ValueError("Max capacity must be above 0 kW")
        self.gui.setMaxCapacity(maxKW)

    def setWorkingHours(self, args: dict) -> list[int]:
        return self.gui.setWorkingHours(
            time(args, "start", "Working hours start"),
            time(args, "end", "Working hours end"),
            time(args, "lunchStart", "Lunch start", optional=True),
            time(args, "lunchEnd", "Lunch end", optional=True))

    def previewOptimization(self, args: dict) -> dict:
        """Like GUI.proposeOptimization: an empty proposal is dropped at
        once, and so is an older one if the optimiser fails."""
        if not self.date:
            raise ValueError("Pick a date first")
        if not self.gui.getProcessBlocks():
            raise ValueError("Put a process in the schedule first")
        flex = whole(args, "flex", "Max shift")
        self.gui.setOptimFlex(flex)
        try:
            proposal = self.gui.previewOptimization(self.date, self.horizon)
        except Exception:
            self.gui.rejectOptimization()
            raise
        if not proposal["blocks"]:
            self.gui.rejectOptimization()
        return proposal

    # ----------------------------- State ----------------------------- #

    def pickDay(self, date: str | None, horizon: str | None):
        """The asked horizon, or the first one there is, and the asked date,
        or the one with a forecast nearest to it (to today without one)."""
        horizons = [] if self.loadError else self.gui.getAvailableHorizons()
        if horizon not in horizons:
            horizon = horizons[0] if horizons else None
        dates = self.gui.getAvailableDates(horizon) if horizon else []
        if date not in dates:
            date = nearestDate(dates, date)
        return date, horizon, horizons, dates

    def state(self) -> dict:
        gui, date, horizon = self.gui, self.date, self.horizon
        machines = gui.getMachines()
        state = {
            "company": gui.getCompanyName(),
            "companyId": gui.companyId,
            "loadError": self.loadError,
            "horizons": self.horizons,
            "horizon": horizon,
            "dates": self.dates,
            "date": date,
            "machines": machines,
            "defaultNames": {m["name"]: gui.defaultProcessName(m["name"]) for m in machines},
            "blocks": gui.getProcessBlocks(date, horizon),
            "processes": gui.getProcesses(),
            "runs": gui.getRuns(date, horizon),
            "hours": gui.getWorkingHours(),
            "maxCapacity": gui.getMaxCapacity(),
            "optimFlex": gui.getOptimFlex(),
            "currency": gui.getCurrency(),
            "tariff": gui.getTariff(),
            "hasPrices": bool(date) and gui.hasPrices(date),
            # Where the day's prices come from, and which days have made-up ones
            "priceSource": gui.getPriceSource(date) if date else None,
            "priceRanges": gui.getPriceSourceRanges(),
            "rows": [],
            "summary": None,
            "proposal": None,
        }
        if date:
            state["rows"] = gui.getCombinedProfile(date, horizon)
            state["summary"] = gui.getDaySummary(date, horizon)
            state["proposal"] = gui.getOptimizationPreview(date, horizon)
        return state

    def handle(self, request: dict) -> tuple[int, dict]:
        """Runs one action (or none, for GET /api/state) and returns the
        HTTP status and the reply."""
        name = request.get("action")
        args = request.get("args") or {}
        if name is not None and name not in self.actions:
            return HTTPStatus.NOT_FOUND, {"error": f"Unknown action '{name}'"}
        if not isinstance(args, dict):
            return HTTPStatus.BAD_REQUEST, {"error": "args must be an object"}

        with self.lock:
            status, reply = HTTPStatus.OK, {}
            try:
                (self.date, self.horizon,
                 self.horizons, self.dates) = self.pickDay(request.get("date"),
                                                           request.get("horizon"))
                if name is not None:
                    reply["result"] = self.actions[name](args)
            except Exception as error:
                status, reply = HTTPStatus.BAD_REQUEST, {"error": errorMessage(error)}
            try:
                reply["state"] = self.state()
            except Exception as error:
                status = HTTPStatus.INTERNAL_SERVER_ERROR
                reply["error"] = reply.get("error") or errorMessage(error)
        return status, reply


# ----------------------------- Backend ---------------------------- #

class Backend:
    """The company accounts, their sessions and one Workspace per company
    that has logged in since the server started."""

    def __init__(self, accountStore: accounts.accountStore,
                 dataDirectory: str | Path | None = None,
                 tariff: tariffModule.tariff | None = None):
        self.accounts = accountStore
        self.sessions = accounts.sessionStore()
        self.dataDirectory = dataDirectory
        self.tariff = tariff
        self.workspaces: dict[str, Workspace] = {}
        self.lock = threading.Lock()

    def workspaceFor(self, companyId: str) -> Workspace:
        with self.lock:
            if companyId not in self.workspaces:
                company = self.accounts.get(companyId)
                self.workspaces[companyId] = Workspace(GUIinstance(
                    company.name, self.dataDirectory, self.tariff, companyId=company.id))
            return self.workspaces[companyId]

    def companyOf(self, token: str | None) -> str | None:
        companyId = self.sessions.companyOf(token)
        if companyId is not None and companyId not in self.accounts.accounts:
            return None
        return companyId

    # Each returns (status, reply, new session token or None). The token is
    # "" to clear the cookie.

    def login(self, request: dict) -> tuple[int, dict, str | None]:
        found = self.accounts.authenticate(str(request.get("company") or ""),
                                           request.get("password"))
        if found is None:
            return (HTTPStatus.UNAUTHORIZED,
                    {"error": "Wrong company name or password"}, None)
        return HTTPStatus.OK, {"company": found.publicInfo()}, self.sessions.create(found.id)

    def register(self, request: dict) -> tuple[int, dict, str | None]:
        try:
            created = self.accounts.register(str(request.get("company") or ""),
                                             request.get("password"))
        except ValueError as error:
            return HTTPStatus.BAD_REQUEST, {"error": errorMessage(error)}, None
        return HTTPStatus.OK, {"company": created.publicInfo()}, self.sessions.create(created.id)

    def logout(self, token: str | None) -> tuple[int, dict, str | None]:
        self.sessions.end(token)
        return HTTPStatus.OK, {}, ""

    def handle(self, token: str | None, request: dict) -> tuple[int, dict]:
        companyId = self.companyOf(token)
        if companyId is None:
            return HTTPStatus.UNAUTHORIZED, {"error": "Log in first", "login": True}
        return self.workspaceFor(companyId).handle(request)


# ------------------------------ HTTP ------------------------------ #

class RequestHandler(BaseHTTPRequestHandler):
    backend: Backend          # set by serve()
    verbose = False
    server_version = "ScheduleOptimizer"

    def sessionToken(self) -> str | None:
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie") or "")
        except Exception:
            return None
        morsel = cookie.get(SESSION_COOKIE)
        return morsel.value if morsel else None

    def loggedIn(self) -> bool:
        return self.backend.companyOf(self.sessionToken()) is not None

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/state":
            query = parse_qs(url.query)
            status, reply = self.backend.handle(self.sessionToken(), {
                "date": query.get("date", [None])[0],
                "horizon": query.get("horizon", [None])[0]})
            self.sendJson(status, reply)
        elif url.path in ("/", "/index.html"):
            if self.loggedIn():
                self.sendFile("/index.html")
            else:
                self.redirect("/login.html")
        elif url.path == "/login.html" and self.loggedIn():
            self.redirect("/")
        else:
            self.sendFile(url.path)

    def do_POST(self):
        path = urlparse(self.path).path
        if path not in ("/api/action", "/api/login", "/api/register", "/api/logout"):
            self.sendJson(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return
        # Only JSON: another web site can then not post to the server from
        # a visitor's browser (a cross-site JSON request needs CORS, which
        # this server never allows). The session cookie is SameSite=Strict
        # as well.
        if self.headers.get_content_type() != "application/json":
            self.sendJson(HTTPStatus.UNSUPPORTED_MEDIA_TYPE,
                          {"error": "Send the request as application/json"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            request = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(request, dict):
                raise ValueError
        except ValueError:
            self.sendJson(HTTPStatus.BAD_REQUEST, {"error": "The request is not valid JSON"})
            return
        if path == "/api/action":
            self.sendJson(*self.backend.handle(self.sessionToken(), request))
            return
        if path == "/api/login":
            status, reply, token = self.backend.login(request)
        elif path == "/api/register":
            status, reply, token = self.backend.register(request)
        else:
            status, reply, token = self.backend.logout(self.sessionToken())
        self.sendJson(status, reply, token)

    def sessionCookie(self, token: str) -> str:
        maxAge = self.backend.sessions.maxAgeSeconds() if token else 0
        return (f"{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; "
                f"Max-Age={maxAge}")

    def sendJson(self, status: int, reply: dict, token: str | None = None):
        body = json.dumps(reply, default=str).encode("utf-8")
        headers = {} if token is None else {"Set-Cookie": self.sessionCookie(token)}
        self.sendBody(status, body, "application/json; charset=utf-8", headers)

    def redirect(self, location: str):
        self.sendBody(HTTPStatus.SEE_OTHER, b"", "text/plain; charset=utf-8",
                      {"Location": location})

    def sendFile(self, path: str):
        """Files straight inside web/, nothing above or below it."""
        name = path.lstrip("/") or "index.html"
        filePath = (WEB_DIRECTORY / name).resolve()
        if filePath.parent != WEB_DIRECTORY or not filePath.is_file():
            self.sendBody(HTTPStatus.NOT_FOUND, b"Not found", "text/plain; charset=utf-8")
            return
        contentType = mimetypes.guess_type(filePath.name)[0] or "application/octet-stream"
        if contentType.startswith("text/") or contentType.endswith("javascript"):
            contentType += "; charset=utf-8"
        self.sendBody(HTTPStatus.OK, filePath.read_bytes(), contentType)

    def sendBody(self, status: int, body: bytes, contentType: str,
                 headers: dict | None = None):
        self.send_response(status)
        self.send_header("Content-Type", contentType)
        self.send_header("Content-Length", str(len(body)))
        # Always fetch the newest page and data
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        if self.verbose:
            super().log_message(format, *args)


def serve(backend: Backend, host: str = "127.0.0.1", port: int = DEFAULT_PORT,
          openBrowser: bool = True, verbose: bool = False):
    RequestHandler.backend = backend
    RequestHandler.verbose = verbose
    try:
        server = ThreadingHTTPServer((host, port), RequestHandler)
    except OSError as error:
        raise SystemExit(f"Could not start the server on {host}:{port} ({error.strerror}). "
                         "Is the port already in use? Try another one with --port.")

    shownHost = "127.0.0.1" if host in ("", "0.0.0.0") else host
    url = f"http://{shownHost}:{server.server_address[1]}/"
    print(f"Schedule optimizer running at {url}")
    if host in ("", "0.0.0.0"):
        print("Listening on every network interface: others on the network can open it too.")
    store = backend.accounts
    where = store.path if store.path is not None else "memory only"
    print(f"{store.count()} compan{'y' if store.count() == 1 else 'ies'} "
          f"(accounts: {where})"
          + ("" if store.count() else ", create one on the login page"))
    print("Press Ctrl+C to stop.")
    if openBrowser:
        threading.Timer(0.5, webbrowser.open, args=(url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()


def main():
    parser = argparse.ArgumentParser(description="Run the schedule optimizer GUI in a "
                                                 "web browser on a localhost port.")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT,
                        help=f"port to listen on (default {DEFAULT_PORT})")
    parser.add_argument("--host", default="127.0.0.1",
                        help="address to listen on (default 127.0.0.1, only this "
                             "computer; 0.0.0.0 opens it to the network)")
    parser.add_argument("--data", type=Path, default=None,
                        help="folder with the area forecast JSON files and spot price "
                             "CSV files (default ../testDataForOptim)")
    parser.add_argument("--accounts", type=Path, default=accounts.ACCOUNTS_PATH,
                        help=f"file with the company accounts (default {accounts.ACCOUNTS_PATH})")
    parser.add_argument("--tariff", type=Path, default=None,
                        help="JSON file with the grid fees and taxes, the same keys as "
                             "tariff.MOCK_SE3_TARIFF (default: that mock tariff)")
    parser.add_argument("--no-browser", action="store_true",
                        help="do not open the page in a browser")
    parser.add_argument("--verbose", action="store_true", help="log every request")
    args = parser.parse_args()
    values = (json.loads(args.tariff.read_text(encoding="utf-8")) if args.tariff
              else tariffModule.MOCK_SE3_TARIFF)
    backend = Backend(accounts.accountStore(args.accounts), args.data,
                      tariffModule.tariff(values))
    serve(backend, args.host, args.port, openBrowser=not args.no_browser,
          verbose=args.verbose)


if __name__ == "__main__":
    main()
