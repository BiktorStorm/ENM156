import datetime
import hashlib
import hmac
import json
import os
import secrets
import threading
import uuid
from pathlib import Path

# Company accounts and login sessions for the web GUI. #
#
# Every company that uses the optimiser has an account: a name, a password
# and an id. The id (a random UUID) never changes, even if the company is
# renamed, and is what everything else uses to tell companies apart. Each
# logged-in company gets its own GUIinstance in webGUI.py: its own
# machines, processes and schedule, which no other company can see.
#
# Passwords are never stored. The file keeps a random salt per account and
# a PBKDF2-HMAC-SHA256 hash of the password with many iterations, so a
# stolen file does not give the passwords away easily. Logging in compares
# hashes in constant time, and a company that does not exist costs as much
# time as a wrong password, so the answer does not tell which names exist.
#
# Accounts are saved as JSON (file mode 600, ~/.schedule_optimizer_accounts.json
# by default). Sessions live in memory: a server restart logs everyone out.
#
# Later the company instances are meant to talk to each other (for example
# to share forecast load profiles in an industrial area). This is laid out
# for that: every company is its own instance addressed by its id, with its
# own credentials, and an instance never reads another's data directly.
# What instances send each other will then go through an explicit, signed
# and encrypted channel (e.g. a key pair per account and mutual TLS)
# instead of shared memory. Nothing of that exists yet.

ACCOUNTS_PATH = Path.home() / ".schedule_optimizer_accounts.json"
HASH_NAME = "sha256"
ITERATIONS = 600_000            # OWASP's advice for PBKDF2-HMAC-SHA256
MIN_PASSWORD_LENGTH = 8
MAX_NAME_LENGTH = 60
SESSION_HOURS = 12


def hashPassword(password: str, salt: bytes, iterations: int) -> bytes:
    return hashlib.pbkdf2_hmac(HASH_NAME, password.encode("utf-8"), salt, iterations)


def cleanName(name: str) -> str:
    """The company name with spaces trimmed and runs of spaces made single."""
    return " ".join(str(name or "").split())


class account:
    def __init__(self, companyId: str, name: str, salt: str, passwordHash: str,
                 iterations: int, created: str):
        self.id = companyId
        self.name = name
        self.salt = salt
        self.passwordHash = passwordHash
        self.iterations = iterations
        self.created = created

    def checkPassword(self, password: str) -> bool:
        expected = bytes.fromhex(self.passwordHash)
        actual = hashPassword(password, bytes.fromhex(self.salt), self.iterations)
        return hmac.compare_digest(expected, actual)

    def toDict(self) -> dict:
        return {"id": self.id, "name": self.name, "salt": self.salt,
                "passwordHash": self.passwordHash, "iterations": self.iterations,
                "created": self.created}

    def publicInfo(self) -> dict:
        """What the GUI may see: never the salt or hash."""
        return {"id": self.id, "name": self.name}


class accountStore:
    def __init__(self, path: str | Path | None = ACCOUNTS_PATH,
                 iterations: int = ITERATIONS):
        """path None keeps the accounts in memory only (for tests)."""
        self.path = None if path is None else Path(path)
        self.iterations = iterations
        self.accounts: dict[str, account] = {}
        self.lock = threading.Lock()
        # Hashed when a name is unknown, so that takes as long as a wrong password
        self.dummy = account("", "", secrets.token_hex(16), "00" * 32, iterations, "")
        if self.path is not None and self.path.exists():
            self.load()

    # --------------------------- Storage ----------------------------- #

    def load(self):
        data = json.loads(self.path.read_text(encoding="utf-8"))
        for item in data.get("accounts", []):
            loaded = account(item["id"], item["name"], item["salt"], item["passwordHash"],
                             int(item["iterations"]), item.get("created", ""))
            self.accounts[loaded.id] = loaded

    def save(self):
        if self.path is None:
            return
        data = {"accounts": [a.toDict() for a in self.accounts.values()]}
        temporary = self.path.with_name(self.path.name + ".tmp")
        # Readable by the owner only, then swapped in whole
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as file:
            json.dump(data, file, indent=2)
        os.replace(temporary, self.path)

    # --------------------------- Accounts ---------------------------- #

    def findByName(self, name: str) -> account | None:
        wanted = cleanName(name).casefold()
        return next((a for a in self.accounts.values() if a.name.casefold() == wanted), None)

    def get(self, companyId: str) -> account:
        if companyId not in self.accounts:
            raise KeyError("No such company")
        return self.accounts[companyId]

    def count(self) -> int:
        return len(self.accounts)

    def register(self, name: str, password: str) -> account:
        """A new company. Names are unique, ignoring case."""
        name = cleanName(name)
        if not name:
            raise ValueError("Give the company a name")
        if len(name) > MAX_NAME_LENGTH:
            raise ValueError(f"The company name can be at most {MAX_NAME_LENGTH} characters")
        if not isinstance(password, str) or len(password) < MIN_PASSWORD_LENGTH:
            raise ValueError(f"The password must be at least {MIN_PASSWORD_LENGTH} characters")
        salt = secrets.token_bytes(16)
        passwordHash = hashPassword(password, salt, self.iterations)
        with self.lock:
            if self.findByName(name) is not None:
                raise ValueError(f"There is already a company named {name}")
            created = account(uuid.uuid4().hex, name, salt.hex(), passwordHash.hex(),
                              self.iterations,
                              datetime.datetime.now(datetime.timezone.utc).isoformat())
            self.accounts[created.id] = created
            self.save()
        return created

    def authenticate(self, name: str, password: str) -> account | None:
        """The account if name and password match, else None."""
        found = self.findByName(name)
        if not isinstance(password, str):
            password = ""
        if found is None:
            self.dummy.checkPassword(password)
            return None
        return found if found.checkPassword(password) else None


class sessionStore:
    """Random tokens for logged-in companies, kept in memory."""

    def __init__(self, hours: float = SESSION_HOURS):
        self.lifetime = datetime.timedelta(hours=hours)
        self.sessions: dict[str, tuple[str, datetime.datetime]] = {}
        self.lock = threading.Lock()

    @staticmethod
    def now() -> datetime.datetime:
        return datetime.datetime.now(datetime.timezone.utc)

    def create(self, companyId: str) -> str:
        token = secrets.token_urlsafe(32)
        with self.lock:
            self.sessions[token] = (companyId, self.now() + self.lifetime)
        return token

    def companyOf(self, token: str | None) -> str | None:
        """The company id of a valid token, None if it is unknown or old."""
        if not token:
            return None
        with self.lock:
            found = self.sessions.get(token)
            if found is None:
                return None
            if found[1] <= self.now():
                del self.sessions[token]
                return None
            return found[0]

    def end(self, token: str | None):
        with self.lock:
            self.sessions.pop(token, None)

    def maxAgeSeconds(self) -> int:
        return int(self.lifetime.total_seconds())
