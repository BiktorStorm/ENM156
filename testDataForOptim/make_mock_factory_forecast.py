"""Writes a mock per-factory area forecast for 2026 and 2027.

The forecast model (src/forecasting/forecast.py) writes one load curve per
factory: {"A": {"2026-01-01T00:00:00": 28.6, ...}, "B": {...}, ...} in kWh
per 15 minutes. This makes a file in that format without training a model:
every day of 2026 and 2027 gets the measured load of a day in 2022 that is
a whole number of weeks earlier (364 * n days), so a Monday stays a Monday.

The file goes into factories/, which the GUI does not read (it only reads
the JSON files straight in testDataForOptim). It is meant for the
per-factory area plans (schedule_optimizer/areaPlans.py), which are not
finished yet.

Run from the project folder:
    python3 testDataForOptim/make_mock_factory_forecast.py
"""
import json
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "data" / "15_min_interval" / "15_min_filled.csv"
TARGET = ROOT / "testDataForOptim" / "factories" / "factory_forecast_2026-2027_mock.json"
FIRST, LAST = pd.Timestamp("2026-01-01"), pd.Timestamp("2027-12-31")
YEAR = pd.Timedelta(days=364)


def sourceDay(day: pd.Timestamp, measured: pd.DatetimeIndex) -> pd.Timestamp:
    """The measured day a whole number of 364-day years before day."""
    for years in range(1, 10):
        earlier = day - years * YEAR
        if earlier in measured:
            return earlier
    raise ValueError(f"No measured day for {day.date()}")


def main():
    data = pd.read_csv(SOURCE, parse_dates=["timestamp"], index_col="timestamp")
    measured = data.index.normalize().unique()
    result = {factory: {} for factory in data.columns}
    for day in pd.date_range(FIRST, LAST, freq="D"):
        start = sourceDay(day, measured)
        values = data.loc[start:start + pd.Timedelta(minutes=15 * 95)]
        for t, row in values.iterrows():
            stamp = (day + (t - start)).isoformat()
            for factory in data.columns:
                result[factory][stamp] = round(float(row[factory]), 3)
    TARGET.parent.mkdir(exist_ok=True)
    TARGET.write_text(json.dumps(result, indent=0, separators=(",", ":")) + "\n",
                      encoding="utf-8")
    days = len(next(iter(result.values()))) // 96
    print(f"Wrote {days} days for factories {', '.join(result)} "
          f"to {TARGET.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
