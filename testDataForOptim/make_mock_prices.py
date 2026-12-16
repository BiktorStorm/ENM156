"""Makes quarter-hour SE3 spot prices for 2026 and 2027.

    python3 testDataForOptim/make_mock_prices.py        (from the project folder)

What is real and what is not:

- 2026-01-01 to 2026-12-14: each month's price LEVEL is the real SE3 monthly
  average spot price from elbruk.se (ELBRUK_SE3_2026 below, öre/kWh excl.
  VAT, read on 2026-12-14 from https://www.elbruk.se/timpriser-se3-stockholm;
  December is the month to date). The prices of the single days and
  quarters are NOT real: every day gets a random level around the month's
  average (weekends lower), and the day is spread over its 96 quarters with
  a typical Nordic shape. Each month's mean equals elbruk's figure exactly.
  These rows have source "elbruk.se SE3 monthly average".
- 2026-12-15 to 2027-12-31: there are no real prices yet. These are MADE UP:
  the same shapes on 2026's level for the month times a random 0.85-1.15.
  They are written to a file with FAKE in its name and have source
  "MADE-UP", which the GUI shows as made-up prices.

The day's shape: cheap at night, a morning peak around 08:00, a dip at
midday and an evening peak around 17:00-18:00 on workdays; weekends and
public holidays are flatter. From April to September the sun pushes the
midday prices down further. A little noise makes neighbouring quarters
differ. Everything is seeded: run the script again to get the same files.

Output: CSV files with columns time_start (local time), SEK_per_kWh and
source, read by priceSchedule.py. Grid fees and taxes are not in them, see
tariff.py.
"""
import csv
import datetime
import math
import random
from pathlib import Path

from make_mock_forecast import holidays

FOLDER = Path(__file__).resolve().parent
REAL_TARGET = FOLDER / "Prices_SE3_2026_15min_elbruk-level.csv"
FAKE_TARGET = FOLDER / "Prices_SE3_2026-12-15_to_2027-12-31_15min_FAKE.csv"
REAL_SOURCE = "elbruk.se SE3 monthly average"
FAKE_SOURCE = "MADE-UP"
FIRST = datetime.date(2026, 1, 1)
REAL_UNTIL = datetime.date(2026, 12, 14)      # the day elbruk.se was read
LAST = datetime.date(2027, 12, 31)

# SE3 monthly average spot price 2026, öre/kWh excl. VAT, from elbruk.se.
# December is the average of 1-14 December.
ELBRUK_SE3_2026 = {1: 108.45, 2: 110.23, 3: 58.63, 4: 56.08, 5: 77.06, 6: 77.98,
                   7: 53.62, 8: 66.66, 9: 87.33, 10: 82.13, 11: 185.13, 12: 178.14}

# Relative price per hour (0 = the day's cheapest, 1 = its dearest)
WORKDAY = [0.30, 0.22, 0.15, 0.10, 0.10, 0.20, 0.45, 0.80, 1.00, 0.92, 0.80, 0.70,
           0.62, 0.58, 0.60, 0.68, 0.82, 0.97, 0.95, 0.80, 0.62, 0.50, 0.42, 0.35]
WEEKEND = [0.40, 0.30, 0.22, 0.15, 0.10, 0.12, 0.20, 0.32, 0.48, 0.62, 0.70, 0.68,
           0.62, 0.58, 0.60, 0.70, 0.86, 1.00, 0.97, 0.85, 0.70, 0.60, 0.52, 0.45]
# The cheapest quarter costs about LOW and the dearest about LOW + SPREAD
# times the day's mean, before the solar dip
LOW, SPREAD = 0.45, 1.10
# How deep the midday solar dip goes, as a share of the day's mean
SOLAR = {4: 0.15, 5: 0.25, 6: 0.32, 7: 0.30, 8: 0.22, 9: 0.12}
# Spread of the days around the month's level (log-normal sigma)
DAY_SIGMA = 0.30
WEEKEND_LEVEL = 0.85


def days(first: datetime.date, last: datetime.date) -> list[datetime.date]:
    return [first + datetime.timedelta(days=i) for i in range((last - first).days + 1)]


def isOffDay(day: datetime.date, offDays: set[datetime.date]) -> bool:
    return day.weekday() >= 5 or day in offDays


def shape(day: datetime.date, offDay: bool, rng: random.Random) -> list[float]:
    """96 multipliers of the day's mean price, averaging exactly 1."""
    hourly = WEEKEND if offDay else WORKDAY
    relative = []
    for q in range(96):
        # Each hour's value sits at the middle of the hour, the quarters in
        # between are interpolated
        position = (q + 0.5) / 4 - 0.5
        hour = int(position // 1)
        fraction = position - hour
        a = hourly[max(0, min(hour, 23))]
        b = hourly[max(0, min(hour + 1, 23))]
        relative.append(a + (b - a) * fraction + rng.uniform(-0.03, 0.03))
    low, high = min(relative), max(relative)
    multipliers = []
    for q, value in enumerate(relative):
        m = LOW + SPREAD * (value - low) / (high - low)
        hour = (q + 0.5) / 4
        m -= SOLAR.get(day.month, 0.0) * math.exp(-((hour - 13.0) ** 2) / (2 * 2.2 ** 2))
        multipliers.append(max(m, 0.02))
    mean = sum(multipliers) / len(multipliers)
    return [m / mean for m in multipliers]


def dayLevels(monthDays: list[datetime.date], monthLevel: float,
              offDays: set[datetime.date], rng: random.Random) -> list[float]:
    """A level per day whose mean is monthLevel."""
    raw = [math.exp(rng.gauss(0.0, DAY_SIGMA)) * (WEEKEND_LEVEL if isOffDay(d, offDays) else 1.0)
           for d in monthDays]
    scale = monthLevel / (sum(raw) / len(raw))
    return [r * scale for r in raw]


def rows(first: datetime.date, last: datetime.date, monthLevels: dict[tuple[int, int], float],
         source: str, rng: random.Random) -> list[tuple[str, str, str]]:
    """monthLevels: (year, month) -> mean öre/kWh over the month's days in
    first..last."""
    offDays = holidays(2026) | holidays(2027)
    byMonth: dict[tuple[int, int], list[datetime.date]] = {}
    for day in days(first, last):
        byMonth.setdefault((day.year, day.month), []).append(day)
    result = []
    for month, monthDays in byMonth.items():
        levels = dayLevels(monthDays, monthLevels[month] / 100, offDays, rng)
        for day, level in zip(monthDays, levels):
            for q, m in enumerate(shape(day, isOffDay(day, offDays), rng)):
                time = datetime.datetime.combine(day, datetime.time(q // 4, q % 4 * 15))
                result.append((time.isoformat(), f"{level * m:.4f}", source))
    return result


def write(path: Path, table: list[tuple[str, str, str]]):
    with path.open("w", encoding="utf-8", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(["time_start", "SEK_per_kWh", "source"])
        writer.writerows(table)
    print(f"Wrote {len(table) // 96} days ({table[0][0][:10]} to {table[-1][0][:10]}) "
          f"to {path.name}")


def main():
    real = {(2026, month): level for month, level in ELBRUK_SE3_2026.items()}
    write(REAL_TARGET, rows(FIRST, REAL_UNTIL, real, REAL_SOURCE, random.Random(2026)))

    # Made up: 2026's level for the same month times 0.85-1.15
    rng = random.Random(2027)
    fake = {}
    for day in days(REAL_UNTIL + datetime.timedelta(days=1), LAST):
        month = (day.year, day.month)
        if month not in fake:
            fake[month] = ELBRUK_SE3_2026[day.month] * rng.uniform(0.85, 1.15)
    write(FAKE_TARGET, rows(REAL_UNTIL + datetime.timedelta(days=1), LAST, fake,
                            FAKE_SOURCE, rng))


if __name__ == "__main__":
    main()
