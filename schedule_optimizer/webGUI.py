import argparse
import json
import mimetypes
import re
import threading
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import timeUtils
from InterfaceGUI import GUIinstance

# The GUI in a web browser, served on a localhost port. #
#
#     python webGUI.py                  -> http://127.0.0.1:8000
#     python webGUI.py --port 8080      -> another port
#     python webGUI.py --no-browser     -> do not open a browser tab
#
# Like GUI.py (the Tkinter version) it only talks to the backend through
# GUIinstance. The page itself lives in web/ (index.html, style.css, app.js)
# and is plain HTML and JavaScript, so nothing has to be installed.
#
# The browser sends every change as POST /api/action with a JSON body
#     {"action": "addMachine", "args": {...}, "date": "...", "horizon": "..."}
# and gets back {"result": ..., "state": {...}}, or {"error": "...",
# "state": {...}} with status 400 if the backend refused it. state is
# everything the page shows for that date and horizon (see Backend.state),
# so the page simply redraws from it. GET /api/state gives the state alone.
#
# There is one schedule per server, shared by every open tab. It lives in
# memory and is gone when the server stops.

WEB_DIRECTORY = Path(__file__).resolve().parent / "web"
DEFAULT_PORT = 8000
DEFAULT_COMPANY = "Företag AB"
TIME_PATTERN = re.compile(r"^\d{1,2}:\d{2}$")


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


def errorMessage(error: Exception) -> str:
    # str(KeyError("x")) is "'x'", the message itself reads better
    if isinstance(error, KeyError) and error.args:
        return str(error.args[0])
    return str(error) or type(error).__name__


# ----------------------------- Backend ---------------------------- #

class Backend:
    """The one GUIinstance of the server and the actions the page may call
    on it. A lock lets one request at a time touch it."""

    def __init__(self, gui: GUIinstance):
        self.gui = gui
        self.lock = threading.Lock()
        # The day of the request being handled, see pickDay
        self.date: str | None = None
        self.horizon: str | None = None
        self.horizons: list[str] = []
        self.dates: list[str] = []
        self.loadError: str | None = None
        try:
            gui.loadAreaData()
        except Exception as error:
            self.loadError = f"Could not load the area forecast: {errorMessage(error)}"

        self.actions = {
            "addMachine": self.addMachine,
            "removeMachine": lambda a: self.gui.removeMachine(text(a, "name", "a machine")),
            "setMachineAllowOutsideHours": lambda a: self.gui.setMachineAllowOutsideHours(
                text(a, "name", "a machine"), bool(a.get("allowed"))),
            "addProcess": self.addProcess,
            "removeProcess": lambda a: self.gui.removeProcess(whole(a, "id", "Process")),
            "moveProcess": lambda a: self.gui.moveProcess(
                whole(a, "id", "Process"), whole(a, "startIndex", "Start")),
            "setProcessDependencies": lambda a: self.gui.setProcessDependencies(
                whole(a, "id", "Process"),
                [int(d) for d in a.get("dependsOn") or []]),
            "setProcessDeadline": lambda a: self.gui.setProcessDeadline(
                whole(a, "id", "Process"), time(a, "deadline", "Due by", optional=True)),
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

    def addProcess(self, args: dict):
        machineName = text(args, "machine", "a machine (add one first)")
        duration = whole(args, "durationQuarters", "Quarters")
        if not 1 <= duration <= timeUtils.QUARTERS_PER_DAY:
            raise ValueError(f"Quarters must be between 1 and {timeUtils.QUARTERS_PER_DAY}")
        start = self.gui.timeToIndex(time(args, "start", "Start"))
        deadline = time(args, "deadline", "Due by", optional=True)
        self.gui.addProcess(machineName, duration, start,
                            None if deadline is None else self.gui.timeToIndex(deadline))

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
            raise ValueError("Add a process first")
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
        """The asked date and horizon, or the first ones there are."""
        horizons = [] if self.loadError else self.gui.getAvailableHorizons()
        if horizon not in horizons:
            horizon = horizons[0] if horizons else None
        dates = self.gui.getAvailableDates(horizon) if horizon else []
        if date not in dates:
            date = dates[0] if dates else None
        return date, horizon, horizons, dates

    def state(self) -> dict:
        gui, date, horizon = self.gui, self.date, self.horizon
        state = {
            "company": gui.getCompanyName(),
            "loadError": self.loadError,
            "horizons": self.horizons,
            "horizon": horizon,
            "dates": self.dates,
            "date": date,
            "machines": gui.getMachines(),
            "blocks": gui.getProcessBlocks(),
            "hours": gui.getWorkingHours(),
            "maxCapacity": gui.getMaxCapacity(),
            "optimFlex": gui.getOptimFlex(),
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


# ------------------------------ HTTP ------------------------------ #

class RequestHandler(BaseHTTPRequestHandler):
    backend: Backend          # set by serve()
    verbose = False
    server_version = "ScheduleOptimizer"

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/state":
            query = parse_qs(url.query)
            status, reply = self.backend.handle({
                "date": query.get("date", [None])[0],
                "horizon": query.get("horizon", [None])[0]})
            self.sendJson(status, reply)
        else:
            self.sendFile(url.path)

    def do_POST(self):
        if urlparse(self.path).path != "/api/action":
            self.sendJson(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return
        # Only JSON: another web site can then not post to the server from
        # a visitor's browser (a cross-site JSON request needs CORS, which
        # this server never allows)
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
        self.sendJson(*self.backend.handle(request))

    def sendJson(self, status: int, reply: dict):
        body = json.dumps(reply, default=str).encode("utf-8")
        self.sendBody(status, body, "application/json; charset=utf-8")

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

    def sendBody(self, status: int, body: bytes, contentType: str):
        self.send_response(status)
        self.send_header("Content-Type", contentType)
        self.send_header("Content-Length", str(len(body)))
        # Always fetch the newest page and data
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        if self.verbose:
            super().log_message(format, *args)


def serve(gui: GUIinstance, host: str = "127.0.0.1", port: int = DEFAULT_PORT,
          openBrowser: bool = True, verbose: bool = False):
    RequestHandler.backend = Backend(gui)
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
    if RequestHandler.backend.loadError:
        print(RequestHandler.backend.loadError)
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
    parser.add_argument("--company", default=DEFAULT_COMPANY, help="company name")
    parser.add_argument("--data", type=Path, default=None,
                        help="folder with the area forecast JSON files "
                             "(default ../testDataForOptim)")
    parser.add_argument("--no-browser", action="store_true",
                        help="do not open the page in a browser")
    parser.add_argument("--verbose", action="store_true", help="log every request")
    args = parser.parse_args()
    serve(GUIinstance(args.company, args.data), args.host, args.port,
          openBrowser=not args.no_browser, verbose=args.verbose)


if __name__ == "__main__":
    main()
