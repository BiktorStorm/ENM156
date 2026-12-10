"""Makes mock quarter-hour spot prices for SE3, January 2023.

    python3 make_mock_prices.py        (from this folder)

Prices_SE3_2023.csv only holds one mean, min and max per day, so every
quarter of a day would get the same price. This spreads each January day
over 96 quarters with a typical Nordic winter shape: cheap at night, a
morning peak around 08:00, a dip at midday and an evening peak around
17:00-18:00. Weekends and public holidays are flatter, with a later and
smaller morning peak. The day's minimum, maximum and mean are kept, so the
mock stays close to the real price level of each day. A little seeded
noise makes neighbouring quarters differ. Run it again to get the same file.

Output: Prices_SE3_2023-01_15min_mock.csv with columns time_start (local
time with UTC offset) and SEK_per_kWh, read by priceSchedule.py. Its days
replace the flat days from the daily file. Grid fees and taxes are not in
the file, see tariff.py.
"""
import csv
import datetime
import random
from pathlib import Path

FOLDER = Path(__file__).resolve().parent
SOURCE = FOLDER / "Prices_SE3_2023.csv"
TARGET = FOLDER / "Prices_SE3_2023-01_15min_mock.csv"
MONTH = (2023, 1)

# Relative price per hour (0 = the day's minimum, 1 = its maximum)
WORKDAY = [0.30, 0.22, 0.15, 0.10, 0.10, 0.20, 0.45, 0.80, 1.00, 0.92, 0.80, 0.70,
           0.62, 0.58, 0.60, 0.68, 0.82, 0.97, 0.95, 0.80, 0.62, 0.50, 0.42, 0.35]
WEEKEND = [0.40, 0.30, 0.22, 0.15, 0.10, 0.12, 0.20, 0.32, 0.48, 0.62, 0.70, 0.68,
           0.62, 0.58, 0.60, 0.70, 0.86, 1.00, 0.97, 0.85, 0.70, 0.60, 0.52, 0.45]
# Swedish public holidays in January
HOLIDAYS = {datetime.date(2023, 1, 1), datetime.date(2023, 1, 6)}


def readDays() -> dict[datetime.date, tuple[float, float, float]]:
    """Day -> (mean, min, max) in SEK/kWh."""
    days = {}
    with SOURCE.open(encoding="utf-8-sig") as file:
        for row in csv.DictReader(file, delimiter=";"):
            day = datetime.date.fromisoformat(row["datum"])
            if (day.year, day.month) != MONTH:
                continue
            mean, low, high = (float(row[key].replace(",", ".")) / 100 for key in
                               ("medel_ore_per_kwh", "min_ore_per_kwh", "max_ore_per_kwh"))
            days[day] = (mean, low, high)
    return days


def shape(day: datetime.date, rng: random.Random) -> list[float]:
    """96 relative prices between 0 and 1."""
    hourly = WEEKEND if day.weekday() >= 5 or day in HOLIDAYS else WORKDAY
    quarters = []
    for q in range(96):
        # Each hour's value sits at the middle of the hour, quarters in
        # between are interpolated
        position = (q + 0.5) / 4 - 0.5
        hour = int(position // 1)
        fraction = position - hour
        a = hourly[max(0, min(hour, 23))]
        b = hourly[max(0, min(hour + 1, 23))]
        quarters.append(a + (b - a) * fraction + rng.uniform(-0.03, 0.03))
    low, high = min(quarters), max(quarters)
    return [(value - low) / (high - low) for value in quarters]


def prices(mean: float, low: float, high: float, relative: list[float]) -> list[float]:
    """low + (high - low) * relative ** g, with g chosen so the mean is kept."""
    if high - low < 1e-9:
        return [mean] * len(relative)

    def meanFor(g):
        return low + (high - low) * sum(r ** g for r in relative) / len(relative)

    lowG, highG = 0.05, 20.0      # meanFor falls as g grows
    for _ in range(60):
        g = (lowG * highG) ** 0.5
        if meanFor(g) > mean:
            lowG = g
        else:
            highG = g
    g = (lowG * highG) ** 0.5
    return [low + (high - low) * r ** g for r in relative]


def main():
    rng = random.Random(156)
    rows = []
    for day, (mean, low, high) in sorted(readDays().items()):
        for q, price in enumerate(prices(mean, low, high, shape(day, rng))):
            # January is all CET (UTC+01:00)
            time = datetime.datetime.combine(day, datetime.time(q // 4, q % 4 * 15))
            rows.append((time.isoformat() + "+01:00", f"{price:.4f}"))
    with TARGET.open("w", encoding="utf-8", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(["time_start", "SEK_per_kWh"])
        writer.writerows(rows)
    print(f"Wrote {len(rows)} quarter prices to {TARGET.name}")


if __name__ == "__main__":
    main()
