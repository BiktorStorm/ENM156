import datetime
import http.client
import json
import os
import stat
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

import accounts
import tariff
import webGUI

FAST = 1000   # PBKDF2 iterations in tests, the real default is far slower


class AccountTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name, "accounts.json")
        self.store = accounts.accountStore(self.path, iterations=FAST)

    def test_register_and_log_in(self):
        made = self.store.register("  Demo   AB ", "correct horse")
        self.assertEqual(made.name, "Demo AB")
        self.assertIs(self.store.authenticate("demo ab", "correct horse"), made)
        self.assertIsNone(self.store.authenticate("Demo AB", "wrong password"))
        self.assertIsNone(self.store.authenticate("Nobody AB", "correct horse"))

    def test_names_are_unique_and_passwords_long_enough(self):
        self.store.register("Demo AB", "correct horse")
        with self.assertRaisesRegex(ValueError, "already a company"):
            self.store.register("DEMO AB", "another password")
        with self.assertRaisesRegex(ValueError, "at least 8"):
            self.store.register("Other AB", "short")
        with self.assertRaisesRegex(ValueError, "name"):
            self.store.register("   ", "correct horse")

    def test_the_file_keeps_hashes_not_passwords(self):
        made = self.store.register("Demo AB", "correct horse")
        content = self.path.read_text()
        self.assertNotIn("correct horse", content)
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o600)
        again = accounts.accountStore(self.path, iterations=FAST)
        self.assertEqual(again.authenticate("Demo AB", "correct horse").id, made.id)

    def test_sessions(self):
        sessions = accounts.sessionStore()
        token = sessions.create("company-1")
        self.assertEqual(sessions.companyOf(token), "company-1")
        self.assertIsNone(sessions.companyOf("made-up"))
        sessions.end(token)
        self.assertIsNone(sessions.companyOf(token))
        old = sessions.create("company-1")
        sessions.sessions[old] = ("company-1", sessions.now() - datetime.timedelta(seconds=1))
        self.assertIsNone(sessions.companyOf(old))


class BackendTests(unittest.TestCase):
    def setUp(self):
        self.backend = webGUI.Backend(accounts.accountStore(None, iterations=FAST),
                                      tariff=tariff.tariff(tariff.MOCK_SE3_TARIFF))

    def register(self, name: str) -> str:
        status, _, token = self.backend.register({"company": name, "password": "password1"})
        self.assertEqual(status, 200)
        return token

    def test_the_api_needs_a_session(self):
        status, reply = self.backend.handle(None, {"action": "addMachine"})
        self.assertEqual(status, 401)
        self.assertTrue(reply["login"])
        status, _, token = self.backend.login({"company": "Nobody", "password": "password1"})
        self.assertEqual((status, token), (401, None))

    def test_companies_only_see_their_own_schedule(self):
        first, second = self.register("First AB"), self.register("Second AB")
        status, reply = self.backend.handle(first, {"action": "addMachine",
                                                    "args": {"name": "Press", "kW": 40}})
        self.assertEqual(status, 200)
        self.assertEqual(reply["state"]["company"], "First AB")
        status, reply = self.backend.handle(second, {})
        self.assertEqual(reply["state"]["company"], "Second AB")
        self.assertEqual(reply["state"]["machines"], [])
        self.assertNotEqual(reply["state"]["companyId"],
                            self.backend.companyOf(first))

    def test_logging_out_ends_the_session(self):
        token = self.register("Demo AB")
        self.backend.logout(token)
        self.assertEqual(self.backend.handle(token, {})[0], 401)

    def test_the_state_carries_prices_and_costs(self):
        token = self.register("Demo AB")
        _, reply = self.backend.handle(token, {})
        state = reply["state"]
        self.assertTrue(state["hasPrices"])
        self.assertEqual(state["currency"], "SEK")
        self.assertGreater(state["rows"][0]["priceKWh"], state["rows"][0]["spotKWh"])
        self.assertGreater(state["summary"]["powerCost"], 0)


    def test_the_state_says_where_the_prices_come_from(self):
        token = self.register("Demo AB")
        _, reply = self.backend.handle(token, {"date": "2026-03-10"})
        state = reply["state"]
        self.assertEqual(state["date"], "2026-03-10")
        self.assertEqual(state["priceSource"],
                         {"source": "elbruk.se SE3 monthly average", "madeUp": False})
        self.assertEqual([r["madeUp"] for r in state["priceRanges"]], [False, True])
        _, reply = self.backend.handle(token, {"date": "2027-03-10"})
        self.assertTrue(reply["state"]["priceSource"]["madeUp"])

    def test_a_day_without_forecast_shows_the_nearest_one(self):
        token = self.register("Demo AB")
        _, reply = self.backend.handle(token, {"date": "2030-01-01"})
        self.assertEqual(reply["state"]["date"], reply["state"]["dates"][-1])
        _, reply = self.backend.handle(token, {"date": "1999-01-01"})
        self.assertEqual(reply["state"]["date"], reply["state"]["dates"][0])


class NearestDateTests(unittest.TestCase):
    DATES = ["2026-01-01", "2026-01-05", "2026-12-14", "2027-12-31"]

    def test_the_closest_date_wins_and_the_earlier_on_a_tie(self):
        self.assertEqual(webGUI.nearestDate(self.DATES, "2026-01-02"), "2026-01-01")
        self.assertEqual(webGUI.nearestDate(self.DATES, "2026-01-03"), "2026-01-01")
        self.assertEqual(webGUI.nearestDate(self.DATES, "2026-01-04"), "2026-01-05")
        self.assertEqual(webGUI.nearestDate(self.DATES, "2026-12-14"), "2026-12-14")

    def test_outside_the_dates_the_first_or_last(self):
        self.assertEqual(webGUI.nearestDate(self.DATES, "2020-05-01"), "2026-01-01")
        self.assertEqual(webGUI.nearestDate(self.DATES, "2031-05-01"), "2027-12-31")

    def test_no_date_means_today(self):
        today = datetime.date.today().isoformat()
        self.assertEqual(webGUI.nearestDate([today], None), today)
        self.assertEqual(webGUI.nearestDate([today], "not a date"), today)
        self.assertIsNone(webGUI.nearestDate([], "2026-01-01"))


class HttpTests(unittest.TestCase):
    """The real server on a free port."""

    def setUp(self):
        backend = webGUI.Backend(accounts.accountStore(None, iterations=FAST))
        webGUI.RequestHandler.backend = backend
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), webGUI.RequestHandler)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, method, path, body=None, cookie=None, contentType="application/json"):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1])
        headers = {}
        if body is not None:
            headers["Content-Type"] = contentType
        if cookie:
            headers["Cookie"] = cookie
        connection.request(method, path, body=None if body is None else json.dumps(body),
                           headers=headers)
        response = connection.getresponse()
        data = response.read()
        connection.close()
        return response, data

    def test_login_page_first_then_the_schedule(self):
        response, _ = self.request("GET", "/")
        self.assertEqual(response.status, 303)
        self.assertEqual(response.getheader("Location"), "/login.html")
        response, _ = self.request("GET", "/login.html")
        self.assertEqual(response.status, 200)

        response, _ = self.request("POST", "/api/register",
                                   {"company": "Demo AB", "password": "password1"})
        self.assertEqual(response.status, 200)
        setCookie = response.getheader("Set-Cookie")
        self.assertIn("HttpOnly", setCookie)
        self.assertIn("SameSite=Strict", setCookie)
        cookie = setCookie.split(";")[0]

        response, data = self.request("GET", "/", cookie=cookie)
        self.assertEqual(response.status, 200)
        self.assertIn(b"Schedule optimizer", data)
        response, data = self.request("GET", "/api/state", cookie=cookie)
        self.assertEqual(json.loads(data)["state"]["company"], "Demo AB")

        response, _ = self.request("POST", "/api/logout", {}, cookie=cookie)
        self.assertIn("Max-Age=0", response.getheader("Set-Cookie"))
        response, _ = self.request("GET", "/api/state", cookie=cookie)
        self.assertEqual(response.status, 401)

    def test_only_json_is_accepted(self):
        response, _ = self.request("POST", "/api/login", {"company": "x"},
                                   contentType="text/plain")
        self.assertEqual(response.status, 415)


class TariffTests(unittest.TestCase):
    def setUp(self):
        self.tariff = tariff.tariff(tariff.MOCK_SE3_TARIFF)

    def test_high_load_time(self):
        self.assertTrue(self.tariff.isHighLoad("2026-01-05", 24))     # Monday 06:00
        self.assertFalse(self.tariff.isHighLoad("2026-01-05", 88))    # Monday 22:00
        self.assertFalse(self.tariff.isHighLoad("2026-01-10", 40))    # Saturday
        self.assertFalse(self.tariff.isHighLoad("2026-06-08", 40))    # June

    def test_a_day_costs_energy_power_and_its_share_of_the_fixed_fee(self):
        spot = [1.0] * 96
        load = [10.0] * 96
        load[40] = 50.0
        cost = self.tariff.dayCost("2026-01-05", spot, load)
        energyKWh = sum(load) / 4
        self.assertAlmostEqual(cost["spot"], energyKWh)
        self.assertAlmostEqual(cost["power"], 65.0 / 31 * 50)
        self.assertAlmostEqual(cost["fixed"], 1000.0 / 31)
        self.assertAlmostEqual(cost["total"], cost["energy"] + cost["power"] + cost["fixed"])

    def test_without_values_only_the_spot_price_counts(self):
        plain = tariff.tariff()
        cost = plain.dayCost("2026-01-05", [2.0] * 96, [4.0] * 96)
        self.assertAlmostEqual(cost["total"], 2.0 * 4.0 * 24)


if __name__ == "__main__":
    unittest.main()
