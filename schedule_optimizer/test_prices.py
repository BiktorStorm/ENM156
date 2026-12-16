import json
import tempfile
import unittest
from pathlib import Path

import priceSchedule
from GUI import costChangeText, formatCost
from InterfaceGUI import GUIinstance

DATE = "2023-01-01"
HORIZON = "48h"


def writeForecast(directory: str, values: list[float]):
    timestamps = {f"{DATE}T{q // 4:02d}:{q % 4 * 15:02d}:00": value
                  for q, value in enumerate(values)}
    Path(directory, "forecast.json").write_text(json.dumps({HORIZON: timestamps}))


def writeHourlyPrices(directory: str, sekPerKWh: list[float], name="prices.csv"):
    rows = ["time_start,SEK_per_kWh"]
    rows += [f"{DATE}T{h:02d}:00:00+01:00,{p}" for h, p in enumerate(sekPerKWh)]
    Path(directory, name).write_text("\n".join(rows) + "\n")


class PriceFileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def load(self, content: str) -> priceSchedule.schedule:
        path = Path(self.tmp.name, "prices.csv")
        path.write_text(content, encoding="utf-8")
        prices = priceSchedule.schedule(self.tmp.name)
        prices.importCsvFile(path)
        return prices

    def test_entsoe_export_in_eur_per_mwh(self):
        prices = self.load(
            '"MTU (CET/CEST)","Day-ahead Price [EUR/MWh]","Currency","BZN|SE3"\n'
            '"01.01.2023 00:00 - 01.01.2023 01:00","20.00","EUR","BZN|SE3"\n'
            '"01.01.2023 01:00 - 01.01.2023 02:00","n/e","EUR","BZN|SE3"\n'
            '"01.01.2023 02:00 - 01.01.2023 03:00","40.00","EUR","BZN|SE3"\n')
        day = prices.getDay(DATE)
        self.assertEqual(prices.getCurrency(), "EUR")
        self.assertEqual(len(day), 96)
        self.assertEqual(day[0:4], [0.02] * 4)
        # The missing hour takes the price before it
        self.assertEqual(day[4:8], [0.02] * 4)
        self.assertEqual(day[8:], [0.04] * 88)

    def test_ore_per_kwh_with_semicolons_and_decimal_commas(self):
        prices = self.load("Datum;Timme;SE3 (öre/kWh)\n"
                           "2023-01-01;00 - 01;50,5\n2023-01-01;01 - 02;100\n")
        day = prices.getDay(DATE)
        self.assertEqual(prices.getCurrency(), "SEK")
        self.assertAlmostEqual(day[0], 0.505)
        self.assertAlmostEqual(day[4], 1.0)

    def test_time_zones_are_converted_to_local_time(self):
        prices = self.load("SEK_per_kWh,time_start\n"
                           "1.5,2022-12-31T23:00:00Z\n2.5,2023-01-01T00:00:00Z\n")
        self.assertEqual(prices.getDates(), [DATE])
        self.assertEqual(prices.getDay(DATE)[:5], [1.5, 1.5, 1.5, 1.5, 2.5])

    def test_quarter_prices_without_unit_in_the_name(self):
        prices = self.load("Delivery Start (CET),SE3 (EUR)\n"
                           "01.01.2023 00:00:00,40\n01.01.2023 00:15:00,80\n")
        day = prices.getDay(DATE)
        self.assertEqual(prices.getCurrency(), "EUR")
        self.assertEqual(day[:3], [0.04, 0.08, 0.08])

    def test_empty_files_are_skipped(self):
        Path(self.tmp.name, "empty.csv").write_text("")
        prices = priceSchedule.schedule(self.tmp.name)
        self.assertEqual(prices.importCsvFiles(), 0)
        self.assertFalse(prices.isLoaded())
        self.assertIsNone(prices.getDay(DATE))

    def test_the_source_column_says_which_days_are_made_up(self):
        rows = ["time_start,SEK_per_kWh,source"]
        for day, source in [("2026-12-13", "elbruk.se SE3 monthly average"),
                            ("2026-12-14", "elbruk.se SE3 monthly average"),
                            ("2026-12-15", "MADE-UP"), ("2026-12-16", "MADE-UP")]:
            rows += [f"{day}T{q // 4:02d}:{q % 4 * 15:02d}:00,1.0,{source}" for q in range(96)]
        prices = self.load("\n".join(rows) + "\n")
        self.assertEqual(prices.getDay("2026-12-15"), [1.0] * 96)
        self.assertEqual(prices.getSource("2026-12-14"), "elbruk.se SE3 monthly average")
        self.assertFalse(prices.isMadeUp("2026-12-14"))
        self.assertTrue(prices.isMadeUp("2026-12-15"))
        self.assertIsNone(prices.getSource("2026-12-17"))
        self.assertFalse(prices.isMadeUp("2026-12-17"))
        self.assertEqual(prices.getSourceRanges(), [
            {"from": "2026-12-13", "to": "2026-12-14",
             "source": "elbruk.se SE3 monthly average", "madeUp": False},
            {"from": "2026-12-15", "to": "2026-12-16", "source": "MADE-UP", "madeUp": True}])

    def test_without_a_source_column_the_file_is_the_source(self):
        prices = self.load("time_start,SEK_per_kWh\n2023-01-01T00:00:00,1.0\n")
        self.assertEqual(prices.getSource(DATE), "prices.csv")
        self.assertFalse(prices.isMadeUp(DATE))
        fake = Path(self.tmp.name, "fake_prices.csv")
        fake.write_text("time_start,SEK_per_kWh\n2023-01-02T00:00:00,1.0\n", encoding="utf-8")
        prices.importCsvFile(fake)
        self.assertTrue(prices.isMadeUp("2023-01-02"))
        self.assertEqual(len(prices.getSourceRanges()), 2)

    def test_a_file_without_prices_is_refused(self):
        with self.assertRaises(ValueError):
            self.load("time,comment\n2023-01-01 00:00,none\n")


class EnergyCostTests(unittest.TestCase):
    """Area load 10 kW all day. Prices: 1 SEK/kWh, except 3 SEK/kWh from
    10:00 to 12:00."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        writeForecast(self.tmp.name, [10.0] * 96)
        writeHourlyPrices(self.tmp.name, [3.0 if h in (10, 11) else 1.0
                                          for h in range(24)])
        self.gui = GUIinstance("test", self.tmp.name)
        self.gui.loadAreaData()
        self.assertEqual(self.gui.loadPriceData(), 1)
        self.gui.addMachine("Press", 40)

    def summary(self) -> dict:
        return self.gui.getDaySummary(DATE, HORIZON)

    def test_cost_of_area_and_own_processes(self):
        self.gui.addProcess("Press", 4, 40)           # 10:00-11:00, 40 kWh at 3 SEK
        s = self.summary()
        self.assertEqual(s["currency"], "SEK")
        self.assertAlmostEqual(s["privateEnergyCost"], 120.0)
        # Area: 240 kWh, 20 of them at 3 SEK
        self.assertAlmostEqual(s["energyCost"], 220 + 60 + 120)

    def test_hover_rows_carry_the_price(self):
        rows = self.gui.getCombinedProfile(DATE, HORIZON)
        self.assertEqual(rows[39]["priceKWh"], 1.0)
        self.assertEqual(rows[40]["priceKWh"], 3.0)

    def test_proposal_reports_the_cost_saving(self):
        # Peak at 10:00 is 50 kW, moving 2 quarters later lowers neither the
        # peak nor the price, moving off 10:00-12:00 needs 8 quarters
        self.gui.addProcess("Press", 4, 40)
        self.gui.setOptimFlex(8)
        proposal = self.gui.previewOptimization(DATE, HORIZON)
        saving = proposal["costSaving"]
        self.assertAlmostEqual(saving, proposal["before"]["energyCost"]
                               - proposal["after"]["energyCost"])

    def test_no_prices_for_the_day(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        writeForecast(tmp.name, [10.0] * 96)
        gui = GUIinstance("test", tmp.name)
        gui.loadAreaData()
        self.assertEqual(gui.loadPriceData(), 0)
        s = gui.getDaySummary(DATE, HORIZON)
        self.assertIsNone(s["energyCost"])
        self.assertIsNone(s["privateEnergyCost"])
        self.assertIsNone(gui.getCombinedProfile(DATE, HORIZON)[0]["priceKWh"])
        gui.addMachine("Press", 40)
        gui.addProcess("Press", 4, 40)
        self.assertIsNone(gui.previewOptimization(DATE, HORIZON)["costSaving"])


class CostTextTests(unittest.TestCase):
    def test_format(self):
        self.assertEqual(formatCost(12.345, "SEK"), "12.35 SEK")
        self.assertEqual(formatCost(12345.6, "SEK"), "12 346 SEK")

    def test_change_text(self):
        self.assertEqual(costChangeText(5, "SEK", True), ("−5.00 SEK proposed", "Gain.TLabel"))
        self.assertEqual(costChangeText(-5, "SEK", False),
                         ("+5.00 SEK optimised", "Loss.TLabel"))
        self.assertEqual(costChangeText(0.001, "SEK", True)[0], "No cost change")


if __name__ == "__main__":
    unittest.main()
