import json
import tempfile
import unittest
from pathlib import Path

import processGroup
from InterfaceGUI import GUIinstance

DATE = "2023-01-02"
HORIZON = "48h"


def writeDay(directory: str, areaKW: list[float], sekPerKWh: list[float] | None = None):
    """A forecast (and optionally quarter prices) for DATE."""
    times = [f"{DATE}T{q // 4:02d}:{q % 4 * 15:02d}:00" for q in range(96)]
    Path(directory, "forecast.json").write_text(
        json.dumps({HORIZON: dict(zip(times, areaKW))}))
    if sekPerKWh is not None:
        rows = ["time_start,SEK_per_kWh"] + [f"{t}+01:00,{p}" for t, p in zip(times, sekPerKWh)]
        Path(directory, "prices.csv").write_text("\n".join(rows) + "\n")


class ProcessTestCase(unittest.TestCase):
    """Area 10 kW all day, Press 40 kW, Oven 60 kW and Paint 20 kW."""

    prices: list[float] | None = None

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        writeDay(self.tmp.name, [10.0] * 96, self.prices)
        self.gui = GUIinstance("test", self.tmp.name)
        self.gui.loadAreaData()
        self.gui.loadPriceData()
        self.gui.addMachine("Press", 40)
        self.gui.addMachine("Oven", 60)
        self.gui.addMachine("Paint", 20)

    def run_(self, runId: int) -> dict:
        return next(r for r in self.gui.getRuns(DATE, HORIZON) if r["id"] == runId)

    def starts(self, runId: int) -> list[str]:
        return [s["startTime"] for s in self.run_(runId)["steps"]]


class CreateTests(ProcessTestCase):
    def test_a_new_process_waits_in_the_list(self):
        made = self.gui.createProcess("", [("Press", 4)])
        self.assertEqual(made["runs"], [])
        self.assertEqual(self.gui.getProcessBlocks(), [])
        self.assertEqual(made["name"], "Press 1")

    def test_default_names_count_up_per_machine(self):
        self.gui.createProcess("", [("Press", 4)])
        self.gui.createProcess("Custom", [("Press", 2)])
        self.assertEqual(self.gui.defaultProcessName("Press"), "Press 2")
        self.assertEqual(self.gui.defaultProcessName("Oven"), "Oven 1")
        self.assertEqual(processGroup.defaultName("Press", ["Press 1", "Press 7"]), "Press 8")

    def test_names_are_unique(self):
        self.gui.createProcess("Wash", [("Press", 4)])
        with self.assertRaisesRegex(ValueError, "already a process"):
            self.gui.createProcess("wash", [("Oven", 4)])

    def test_steps_can_only_wait_for_earlier_steps(self):
        with self.assertRaisesRegex(ValueError, "steps before it"):
            self.gui.createProcess("", [("Press", 4, [1]), ("Oven", 2, [])])
        made = self.gui.createProcess("", [{"machine": "Press", "quarters": 4},
                                           {"machine": "Oven", "quarters": 2, "after": [0, 0]}])
        self.assertEqual([s["after"] for s in made["steps"]], [[], [0]])

    def test_a_deadline_the_steps_cannot_make_is_refused(self):
        # In order: 4 + 6 quarters = 2.5 h, cannot be done by 02:00
        with self.assertRaisesRegex(ValueError, "cannot be finished"):
            self.gui.createProcess("", [("Press", 4), ("Oven", 6)], True, "02:00")
        # Without order both machines can run at once: 1.5 h is enough
        made = self.gui.createProcess("", [("Press", 4), ("Oven", 6)], False, "02:00")
        self.assertEqual(made["deadline"], "02:00")
        # Press and Oven at once, then Paint after both: 1.5 h + 1 h
        made = self.gui.createProcess("Joined", [("Press", 4, []), ("Oven", 6, []),
                                                 ("Paint", 4, [0, 1])])
        self.assertEqual(made["minimumSpan"], 10)

    def test_old_add_process_still_schedules_at_once(self):
        self.gui.addProcess("Press", 4, 32)
        (run,) = self.gui.getRuns()
        self.assertEqual((run["name"], run["startTime"], run["processId"]),
                         ("Press 1", "08:00", None))
        self.assertEqual(self.gui.getProcesses(), [])
        self.gui.removeProcess(0)
        self.assertEqual(self.gui.getRuns(), [])


class PlacingTests(ProcessTestCase):
    def setUp(self):
        super().setUp()
        self.gui.setWorkingHours("06:00", "18:00", "12:00", "12:30")

    def test_steps_in_order_follow_one_another_and_skip_lunch(self):
        pid = self.gui.createProcess("", [("Press", 4), ("Oven", 2)], ordered=True)["id"]
        run = self.gui.scheduleProcessAt(pid, 45)        # 11:15, Press would cross lunch
        self.assertEqual(self.starts(run["id"]), ["12:30", "13:30"])
        blocks = self.gui.getProcessBlocks()
        self.assertEqual([b["processName"] for b in blocks], ["Press 1", "Press 1"])
        self.assertEqual([b["processId"] for b in blocks], [pid, pid])
        self.assertEqual(blocks[1]["dependsOn"], [blocks[0]["id"]])

    def test_steps_that_wait_for_nothing_start_together(self):
        pid = self.gui.createProcess("", [("Press", 4), ("Oven", 2)])["id"]
        run = self.gui.scheduleProcessAt(pid, 32)
        self.assertEqual(self.starts(run["id"]), ["08:00", "08:00"])

    def test_a_step_can_wait_for_several_steps(self):
        pid = self.gui.createProcess("Joined", [("Press", 4, []), ("Oven", 6, []),
                                                ("Paint", 2, [0, 1])])["id"]
        run = self.gui.scheduleProcessAt(pid, 32)
        self.assertEqual(self.starts(run["id"]), ["08:00", "08:00", "09:30"])

    def test_steps_on_one_machine_never_overlap(self):
        pid = self.gui.createProcess("", [("Press", 4), ("Press", 2)])["id"]
        run = self.gui.scheduleProcessAt(pid, 32)
        self.assertEqual(self.starts(run["id"]), ["08:00", "09:00"])

    def test_a_process_that_does_not_fit_changes_nothing(self):
        pid = self.gui.createProcess("", [("Press", 4), ("Oven", 8)], ordered=True)["id"]
        with self.assertRaisesRegex(ValueError, "working hours"):
            self.gui.scheduleProcessAt(pid, 64)          # 16:00, Oven would end 19:00
        self.assertEqual(self.gui.getRuns(), [])
        self.assertEqual(self.gui.getProcessBlocks(), [])

    def test_a_process_can_run_many_times(self):
        pid = self.gui.createProcess("Batch", [("Press", 4), ("Oven", 2)], ordered=True)["id"]
        first = self.gui.scheduleProcessAt(pid, 32)
        second = self.gui.scheduleProcessAt(pid, 32)     # the Press is busy until 09:00
        self.assertEqual(self.starts(first["id"]), ["08:00", "09:00"])
        self.assertEqual(self.starts(second["id"]), ["09:00", "10:00"])
        (info,) = self.gui.getProcesses()
        self.assertEqual(info["runs"], [first["id"], second["id"]])
        # Taking one out leaves the other and the process
        self.gui.removeRun(first["id"])
        self.assertEqual([r["id"] for r in self.gui.getRuns()], [second["id"]])
        self.assertEqual(self.gui.getProcesses()[0]["runs"], [second["id"]])

    def test_deleting_a_process_removes_its_runs(self):
        pid = self.gui.createProcess("Batch", [("Press", 4)])["id"]
        other = self.gui.createProcess("Other", [("Oven", 2)])["id"]
        self.gui.scheduleProcessAt(pid, 32)
        self.gui.scheduleProcessAt(pid, 40)
        kept = self.gui.scheduleProcessAt(other, 32)
        self.gui.deleteProcess(pid)
        self.assertEqual([r["id"] for r in self.gui.getRuns()], [kept["id"]])

    def test_shifting_moves_every_step_or_none(self):
        pid = self.gui.createProcess("", [("Press", 4), ("Oven", 2)], ordered=True)["id"]
        run = self.gui.scheduleProcessAt(pid, 32)["id"]
        self.gui.shiftRun(run, 1)
        self.assertEqual(self.starts(run), ["08:15", "09:15"])
        self.gui.shiftRun(run, -9)
        with self.assertRaisesRegex(ValueError, "working hours"):
            self.gui.shiftRun(run, -1)                   # Press would start 05:45
        self.assertEqual(self.starts(run), ["06:00", "07:00"])

    def test_waiting_for_another_run_pushes_it_later(self):
        first = self.gui.scheduleProcessAt(
            self.gui.createProcess("First", [("Press", 4)])["id"], 32)["id"]
        second = self.gui.scheduleProcessAt(
            self.gui.createProcess("Second", [("Oven", 2)])["id"], 32)["id"]
        moved = self.gui.setRunWaitsFor(second, [first])
        self.assertEqual(moved, [second])
        self.assertEqual(self.starts(second), ["09:00"])
        with self.assertRaisesRegex(ValueError, "cycle"):
            self.gui.setRunWaitsFor(first, [second])
        self.gui.removeRun(first)
        self.assertEqual(self.run_(second)["waitsFor"], [])

    def test_runs_start_with_the_process_s_deadline_and_keep_their_own(self):
        pid = self.gui.createProcess("Wash", [("Press", 4)], deadline="10:00")["id"]
        run = self.gui.scheduleProcessAt(pid, 32)["id"]
        self.assertEqual(self.run_(run)["deadline"], "10:00")
        with self.assertRaisesRegex(ValueError, "cannot be finished"):
            self.gui.editRun(run, deadline="00:30", optimFlex=2)
        self.assertEqual((self.run_(run)["deadline"], self.run_(run)["optimFlex"]),
                         ("10:00", None))
        self.gui.editRun(run, deadline="09:30", optimFlex=2)
        self.assertIsNone(self.run_(run)["problem"])
        self.assertEqual(self.run_(run)["effectiveFlex"], 2)
        # A deadline it already misses is kept and shown as its problem
        self.gui.editRun(run, deadline="08:30")
        self.assertIn("after its deadline 08:30", self.run_(run)["problem"])
        # The process keeps its own defaults
        self.assertEqual(self.gui.getProcesses()[0]["deadline"], "10:00")

    def test_editing_a_process_renames_its_runs(self):
        pid = self.gui.createProcess("Wash", [("Press", 4)], deadline="10:00")["id"]
        run = self.gui.scheduleProcessAt(pid, 32)["id"]
        with self.assertRaisesRegex(ValueError, "cannot be finished"):
            self.gui.editProcess(pid, name="Rinse", deadline="00:30", optimFlex=2)
        info = self.gui.getProcesses()[0]
        self.assertEqual((info["name"], info["deadline"], info["optimFlex"]),
                         ("Wash", "10:00", None))
        self.gui.editProcess(pid, name="Rinse", deadline=None, optimFlex=2)
        self.assertEqual(self.run_(run)["name"], "Rinse")
        self.assertEqual(self.run_(run)["deadline"], "10:00")   # runs keep their own


class MachineTests(ProcessTestCase):
    def test_a_used_machine_cannot_be_removed(self):
        self.gui.createProcess("Wash", [("Press", 4)])
        with self.assertRaisesRegex(ValueError, "used by Wash"):
            self.gui.removeMachine("Press")
        self.gui.removeMachine("Oven")
        self.assertEqual([m["name"] for m in self.gui.getMachines()], ["Press", "Paint"])

    def test_editing_name_and_power(self):
        self.gui.addProcess("Press", 4, 32)
        pid = self.gui.createProcess("Wash", [("Press", 4)])["id"]
        self.gui.editMachine("Press", "Big press", 50)
        (block,) = self.gui.getProcessBlocks()
        self.assertEqual((block["machine"], block["kW"]), ("Big press", 50))
        self.assertEqual(self.gui.getProcesses()[0]["steps"][0]["machine"], "Big press")
        self.gui.scheduleProcessAt(pid, 40)
        with self.assertRaisesRegex(ValueError, "positive"):
            self.gui.editMachine("Big press", "Huge press", 0)
        self.assertEqual(self.gui.getMachine("Big press")["kW"], 50)
        with self.assertRaisesRegex(ValueError, "already exists"):
            self.gui.editMachine("Big press", "Oven")


class AutoPlaceTests(ProcessTestCase):
    """1 SEK/kWh, but 0.25 SEK/kWh from 13:00 to 15:00."""

    prices = [0.25 if 52 <= q < 60 else 1.0 for q in range(96)]

    def test_plus_places_a_process_in_the_cheapest_time(self):
        self.gui.setWorkingHours("06:00", "18:00")
        pid = self.gui.createProcess("", [("Press", 4), ("Oven", 4)], ordered=True)["id"]
        result = self.gui.autoScheduleProcess(pid, DATE, HORIZON)
        self.assertEqual(self.starts(result["run"]["id"]), ["13:00", "14:00"])
        # 40 + 60 kWh at 0.25 SEK, against 100 kWh at 1 SEK from 06:00
        self.assertAlmostEqual(result["cost"]["total"], 25.0)
        self.assertEqual(result["earliest"]["startTime"], "06:00")
        self.assertAlmostEqual(result["earliest"]["cost"]["total"], 100.0)
        self.assertAlmostEqual(result["saving"], 75.0)

    def test_plus_keeps_the_rest_of_the_schedule(self):
        self.gui.addProcess("Press", 8, 52)              # takes the cheap time on the Press
        pid = self.gui.createProcess("", [("Press", 4)])["id"]
        run = self.gui.autoScheduleProcess(pid, DATE, HORIZON)["run"]
        old = next(r for r in self.gui.getRuns() if r["processId"] is None)
        self.assertEqual(old["startTime"], "13:00")
        self.assertFalse(52 - 4 < run["startIndex"] < 60)   # no overlap on the Press

    def test_plus_twice_gives_two_runs(self):
        pid = self.gui.createProcess("", [("Press", 4)])["id"]
        first = self.gui.autoScheduleProcess(pid, DATE, HORIZON)["run"]
        second = self.gui.autoScheduleProcess(pid, DATE, HORIZON)["run"]
        self.assertEqual({first["startTime"], second["startTime"]}, {"13:00", "14:00"})

    def test_optimize_day_uses_each_run_s_own_max_shift(self):
        stays = self.gui.createProcess("Stays", [("Press", 4)], optimFlex=0)["id"]
        moves = self.gui.createProcess("Moves", [("Oven", 4)])["id"]
        self.gui.scheduleProcessAt(stays, 44)
        self.gui.scheduleProcessAt(moves, 44)
        self.gui.setOptimFlex(8)
        proposal = self.gui.previewOptimization(DATE, HORIZON)
        moved = {b["processName"]: b["startTime"] for b in proposal["blocks"]}
        self.assertEqual(moved, {"Moves": "13:00"})
        self.assertGreater(proposal["costSaving"], 0)


class CostSplitTests(unittest.TestCase):
    """Area 10 kW, 1 SEK/kWh and a power fee of 1 SEK per kW of the day's
    peak (31 SEK/kW per month in January)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        writeDay(self.tmp.name, [10.0] * 96, [1.0] * 96)
        self.gui = GUIinstance("test", self.tmp.name, tariff={"powerFeePerKWMonth": 31.0})
        self.gui.loadAreaData()
        self.gui.loadPriceData()
        self.gui.addMachine("Press", 40)
        self.gui.addMachine("Oven", 60)

    def test_the_power_fee_is_split_between_the_processes_at_the_peak(self):
        pressing = self.gui.createProcess("Pressing", [("Press", 4)])["id"]
        baking = self.gui.createProcess("Baking", [("Oven", 4)])["id"]
        line = self.gui.createProcess("Line", [("Press", 4), ("Oven", 4)], ordered=True)["id"]
        self.gui.scheduleProcessAt(pressing, 32)         # 08:00-09:00
        self.gui.scheduleProcessAt(baking, 34)           # 08:30-09:30: 110 kW from 08:30
        self.gui.scheduleProcessAt(line, 40)             # 10:00-12:00: at most 70 kW
        costs = {r["name"]: r["cost"] for r in self.gui.getRuns(DATE, HORIZON)}
        # 100 kW above the area's 10 kW at the peak: 40 % Press, 60 % Oven
        self.assertAlmostEqual(costs["Pressing"]["power"], 40.0)
        self.assertAlmostEqual(costs["Baking"]["power"], 60.0)
        self.assertAlmostEqual(costs["Line"]["power"], 0.0)
        self.assertAlmostEqual(costs["Line"]["energy"], 100.0)
        # Steps add up to their run, runs to the day's process cost
        summary = self.gui.getDaySummary(DATE, HORIZON)
        self.assertAlmostEqual(sum(c["total"] for c in costs.values()), summary["privateCost"])
        blocks = self.gui.getProcessBlocks(DATE, HORIZON)
        self.assertAlmostEqual(sum(b["cost"] for b in blocks), summary["privateCost"])


DATA = Path(__file__).resolve().parent.parent / "testDataForOptim"


@unittest.skipUnless(DATA.is_dir(), "needs testDataForOptim")
class RealDataTests(unittest.TestCase):
    def test_plus_survives_a_numerical_hiccup_in_the_tie_break(self):
        # HiGHS stopped with "Solve error" in the last (fewest moves) stage
        # for exactly this case; the cheapest valid placement is kept then
        import tariff
        gui = GUIinstance("t", DATA, tariff=tariff.MOCK_SE3_TARIFF)
        gui.loadAreaData()
        gui.loadPriceData()
        gui.setWorkingHours("06:00", "18:00", "12:00", "12:30")
        for name, kW in [("Press", 40), ("Oven", 60), ("Paint", 25)]:
            gui.addMachine(name, kW)
        pid = gui.createProcess("Line A", [("Press", 4, []), ("Oven", 4, []),
                                           ("Paint", 4, [0, 1])])["id"]
        run = gui.scheduleProcessAt(pid, 32)
        gui.moveProcess(run["steps"][2]["blockId"], 52)
        placed = gui.autoScheduleProcess(pid, "2026-01-05", "48h")["run"]
        self.assertIsNone(placed["problem"])
        self.assertEqual(len(gui.getRuns()), 2)


class NoPriceTests(ProcessTestCase):
    def test_plus_without_prices_keeps_the_peak_low(self):
        writeDay(self.tmp.name, [10.0] * 40 + [100.0] * 8 + [10.0] * 48)
        gui = GUIinstance("test", self.tmp.name)
        gui.loadAreaData()
        self.assertEqual(gui.loadPriceData(), 0)
        gui.addMachine("Press", 40)
        gui.setWorkingHours("08:00", "14:00")
        pid = gui.createProcess("", [("Press", 4)])["id"]
        result = gui.autoScheduleProcess(pid, DATE, HORIZON)
        self.assertIsNone(result["cost"])
        self.assertIsNone(result["saving"])
        self.assertFalse(40 - 4 < result["run"]["startIndex"] < 48)   # off the 10:00-12:00 peak


if __name__ == "__main__":
    unittest.main()
