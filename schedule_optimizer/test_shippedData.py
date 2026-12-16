import datetime
import statistics
import sys
import unittest
from pathlib import Path

import areaSchedule
import priceSchedule

DATA = Path(__file__).resolve().parent.parent / "testDataForOptim"
sys.path.insert(0, str(DATA))
import make_mock_forecast  # noqa: E402  (the generators live with the data)
import make_mock_prices    # noqa: E402

FIRST, LAST = datetime.date(2026, 1, 1), datetime.date(2027, 12, 31)


def allDays() -> list[str]:
    return [(FIRST + datetime.timedelta(days=i)).isoformat()
            for i in range((LAST - FIRST).days + 1)]


class ShippedDataTests(unittest.TestCase):
    """The forecast and price files in testDataForOptim, which the web GUI
    shows by default (see make_mock_forecast.py and make_mock_prices.py)."""

    @classmethod
    def setUpClass(cls):
        cls.area = areaSchedule.schedule(DATA)
        cls.area.importJsonFiles()
        cls.prices = priceSchedule.schedule(DATA)
        cls.prices.importCsvFiles()

    def test_the_forecast_covers_2026_and_2027_in_both_horizons(self):
        self.assertEqual(self.area.getHorizons(), ["48h", "2w"])
        for horizon in ("48h", "2w"):
            self.assertEqual(self.area.getDates(horizon), allDays())
            self.assertEqual(len(self.area.getDay("2027-06-15", horizon)), 96)

    def test_every_day_has_prices_and_the_later_ones_are_made_up(self):
        self.assertEqual(self.prices.getDates(), allDays())
        self.assertFalse(self.prices.isMadeUp(make_mock_prices.REAL_UNTIL))
        self.assertTrue(self.prices.isMadeUp(
            make_mock_prices.REAL_UNTIL + datetime.timedelta(days=1)))
        self.assertTrue(self.prices.isMadeUp(LAST))

    def test_2026_months_average_the_elbruk_prices(self):
        for month, orePerKWh in make_mock_prices.ELBRUK_SE3_2026.items():
            values = [price for day in allDays() if day.startswith(f"2026-{month:02d}")
                      and not self.prices.isMadeUp(day) for price in self.prices.getDay(day)]
            self.assertAlmostEqual(statistics.mean(values) * 100, orePerKWh,
                                   delta=orePerKWh * 0.005, msg=f"month {month}")

    def test_working_days_are_low_at_night_and_high_at_midday(self):
        offDays = make_mock_forecast.holidays(2026) | make_mock_forecast.holidays(2027)
        for day in allDays():
            date = datetime.date.fromisoformat(day)
            if date.weekday() >= 5 or date in offDays or date.month == 7:
                continue
            values = self.area.getDay(day, "48h")
            night, midday = statistics.mean(values[:24]), statistics.mean(values[40:56])
            self.assertLess(night, 0.5 * midday, day)
            self.assertEqual(values.index(max(values)) // 4 in range(10, 16), True, day)


if __name__ == "__main__":
    unittest.main()
