import json
import tempfile
import unittest
from pathlib import Path

import accounts
import areaPlans
import areaSchedule
from webGUI import Backend

DAY = "2023-01-01"


def stamps(day=DAY):
    return [f"{day}T{q // 4:02d}:{q % 4 * 15:02d}:00" for q in range(96)]


def factoryFile(folder: Path, curves: dict[str, list[float]], day=DAY):
    """A per-factory forecast file, curves in kW (written as kWh per 15 min)."""
    data = {f: {t: kW / 4 for t, kW in zip(stamps(day), curve)} for f, curve in curves.items()}
    (folder / "factories.json").write_text(json.dumps(data), encoding="utf-8")


# A: 100 kW at night, 300 kW from 08:00 to 16:00. B: a flat 50 kW.
A = [300.0 if 32 <= q < 64 else 100.0 for q in range(96)]
B = [50.0] * 96


class AreaScheduleFactoryTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp())
        factoryFile(self.folder, {"A": A, "B": B})
        self.area = areaSchedule.schedule(self.folder)
        self.area.importJsonFiles()

    def test_reads_factories_in_kW(self):
        self.assertEqual(self.area.getFactories(), ["A", "B"])
        self.assertEqual(self.area.getFactoryDay("A", DAY), A)

    def test_total_is_the_sum_of_the_factories(self):
        self.assertEqual(self.area.getHorizons(), ["48h"])
        self.assertEqual(self.area.getDates("48h"), [DAY])
        self.assertEqual(self.area.getDay(DAY, "48h"), [a + b for a, b in zip(A, B)])

    def test_factories_win_over_an_area_total(self):
        total = {"48h": {t: 1.0 for t in stamps()}}
        (self.folder / "total.json").write_text(json.dumps(total), encoding="utf-8")
        area = areaSchedule.schedule(self.folder)
        area.importJsonFiles()
        self.assertEqual(area.getDay(DAY, "48h")[40], 350.0)


class AreaViewTests(unittest.TestCase):
    def setUp(self):
        folder = Path(tempfile.mkdtemp())
        factoryFile(folder, {"A": A, "B": B})
        self.area = areaSchedule.schedule(folder)
        self.area.importJsonFiles()
        self.board = areaPlans.planBoard()

    def view(self, own):
        return areaPlans.areaView(self.area, self.board, lambda: own)

    def test_base_load_is_the_forecast_capped_at_night(self):
        self.assertEqual(areaPlans.estimateBaseLoad(A), [100.0] * 96)

    def test_without_plans_others_are_forecast_and_own_is_base(self):
        # B's view: A as forecast, B (its own) as base load only
        self.assertEqual(self.view("B").getDay(DAY)[40], 300 + 50)
        # A's view: its own processes come from the app, so only its base
        self.assertEqual(self.view("A").getDay(DAY)[40], 100 + 50)
        self.assertEqual([s["source"] for s in self.view("B").sources(DAY)],
                         ["forecast", "own"])

    def test_a_shared_plan_replaces_the_estimate(self):
        plan = [0.0] * 96
        plan[80] = 120.0        # A will run one thing at 20:00, nothing at 10:00
        self.board.publish("company-a", "A", DAY, plan)
        seen = self.view("B").getDay(DAY)
        self.assertEqual(seen[40], 100 + 50)      # the estimated 200 kW is gone
        self.assertEqual(seen[80], 100 + 120 + 50)
        self.assertEqual([s["source"] for s in self.view("B").sources(DAY)], ["plan", "own"])

    def test_a_plan_for_another_day_does_not_count(self):
        self.board.publish("company-a", "A", "2023-01-02", [0.0] * 96)
        self.assertEqual(self.view("B").getDay(DAY)[40], 350)

    def test_withdrawn_plan_brings_the_forecast_back(self):
        self.board.publish("company-a", "A", DAY, [0.0] * 96)
        self.board.withdraw("company-a")
        self.assertEqual(self.view("B").getDay(DAY)[40], 350)

    def test_bad_plans_are_refused(self):
        with self.assertRaises(ValueError):
            self.board.publish("c", "A", DAY, [0.0] * 95)
        with self.assertRaises(ValueError):
            self.board.publish("c", "A", DAY, [-1.0] * 96)


class SharingThroughTheServerTests(unittest.TestCase):
    """Two companies on one server: one shares, the other sees it."""

    def setUp(self):
        folder = Path(tempfile.mkdtemp())
        factoryFile(folder, {"A": A, "B": B})
        self.backend = Backend(accounts.accountStore(None, iterations=1000), folder)
        self.alfa = self.backend.accounts.register("Alfa", "password-1").id
        self.beta = self.backend.accounts.register("Beta", "password-2").id

    def act(self, company, action=None, **args):
        status, reply = self.backend.workspaceFor(company).handle(
            {"action": action, "args": args, "date": DAY, "horizon": "48h"})
        self.assertEqual(status, 200, reply.get("error"))
        return reply

    def areaAt(self, company, quarter):
        return self.act(company)["state"]["rows"][quarter]["areaKW"]

    def test_share_swaps_the_estimate_for_the_plan(self):
        self.act(self.alfa, "setFactory", factory="A")
        self.act(self.beta, "setFactory", factory="B")
        self.assertEqual(self.areaAt(self.beta, 40), 350)       # A's forecast

        self.act(self.alfa, "addMachine", name="Oven", kW=80)
        self.act(self.alfa, "createProcess",
                 name="Bake", steps=[{"machine": "Oven", "quarters": 4}])
        alfa = self.backend.workspaceFor(self.alfa).gui
        alfa.scheduleProcessAt(alfa.getProcesses()[0]["id"], 80)      # 20:00
        self.act(self.alfa, "shareSchedule")

        self.assertEqual(self.areaAt(self.beta, 40), 150)       # A's base + B's base
        self.assertEqual(self.areaAt(self.beta, 80), 100 + 80 + 50)
        area = self.act(self.beta)["state"]["area"]
        self.assertEqual(area["sources"], [{"factory": "A", "source": "plan"},
                                           {"factory": "B", "source": "own"}])
        self.assertEqual(area["taken"], ["A"])

        # Alfa's own status: shared and up to date until it changes its plan
        self.assertTrue(self.act(self.alfa)["state"]["area"]["shared"]["upToDate"])
        alfa.shiftRun(alfa.getRuns(DAY)[0]["id"], 1)
        self.assertFalse(self.act(self.alfa)["state"]["area"]["shared"]["upToDate"])

        self.act(self.alfa, "unshareSchedule")
        self.assertEqual(self.areaAt(self.beta, 40), 350)

    def test_one_company_per_factory(self):
        self.act(self.alfa, "setFactory", factory="A")
        status, reply = self.backend.workspaceFor(self.beta).handle(
            {"action": "setFactory", "args": {"factory": "A"}, "date": DAY})
        self.assertEqual(status, 400)
        self.assertIn("another company", reply["error"])

    def test_sharing_needs_a_factory(self):
        status, reply = self.backend.workspaceFor(self.alfa).handle(
            {"action": "shareSchedule", "args": {}, "date": DAY})
        self.assertEqual(status, 400)
        self.assertIn("factory", reply["error"])

    def test_changing_factory_takes_the_plan_back(self):
        self.act(self.alfa, "setFactory", factory="A")
        self.act(self.alfa, "shareSchedule")
        self.act(self.alfa, "setFactory", factory="")
        self.assertIsNone(self.backend.planBoard.get(self.alfa))


if __name__ == "__main__":
    unittest.main()
