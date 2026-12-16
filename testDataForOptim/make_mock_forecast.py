"""Writes a mock area forecast for every day of 2026 and 2027.

    python3 testDataForOptim/make_mock_forecast.py     (from the project folder)

The area load (kW, one value per quarter hour) follows a bell curve over
the day, the way a factory area uses power: a base load at night (lights,
ventilation, machines kept warm) and a broad peak around midday when the
shifts are working:

    kW = base + amp * exp(-(h - 12.5)^2 / (2 * 3.3^2))      h = hour of the day

- Weekdays: amp about 210 kW on a base of about 70 kW.
- Saturdays run at 35 % of the weekday amp, Sundays and Swedish public
  holidays at 15 %.
- The July industrial holiday (ISO weeks 28-31) runs at 40 %.
- Winter days are about 12 % higher than summer days (heating, lighting).

Two horizons are written. "48h" is the curve with about 2 % smoothed
noise. "2w" is the same curve with about 5 % noise, because a forecast two
weeks ahead is less sure. The noise is seeded: running the script again
gives the same file.

Output: area_forecast_2026-2027_mock.json, {"48h": {"2026-01-01T00:00:00":
71.3, ...}, "2w": {...}} in kW, local time, read by areaSchedule.py.
"""
import datetime
import json
import math
import random
from pathlib import Path

FOLDER = Path(__file__).resolve().parent
TARGET = FOLDER / "area_forecast_2026-2027_mock.json"
FIRST = datetime.date(2026, 1, 1)
LAST = datetime.date(2027, 12, 31)

BASE_KW = 70.0
WEEKDAY_AMP_KW = 210.0
PEAK_HOUR = 12.5
WIDTH_HOURS = 3.3
SATURDAY = 0.35
SUNDAY_OR_HOLIDAY = 0.15
INDUSTRIAL_HOLIDAY = 0.40          # July, ISO weeks 28-31
INDUSTRIAL_HOLIDAY_WEEKS = range(28, 32)
SEASON = 0.12                      # winter this much above the year's mean
# (horizon, noise level, seed)
HORIZONS = [("48h", 0.02, 48), ("2w", 0.05, 14)]


def easter(year: int) -> datetime.date:
    """Easter Sunday (the Gregorian computus)."""
    a, b, c = year % 19, year // 100, year % 100
    d, e = b // 4, b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = (h + l - 7 * m + 114) % 31 + 1
    return datetime.date(year, month, day)


def holidays(year: int) -> set[datetime.date]:
    """Swedish public holidays and the eves that are days off in practice,
    on weekdays as well as weekends."""
    sunday = easter(year)
    midsummerEve = next(datetime.date(year, 6, d) for d in range(19, 26)
                        if datetime.date(year, 6, d).weekday() == 4)
    return {
        datetime.date(year, 1, 1), datetime.date(year, 1, 6),
        sunday - datetime.timedelta(days=2), sunday + datetime.timedelta(days=1),
        datetime.date(year, 5, 1), sunday + datetime.timedelta(days=39),
        datetime.date(year, 6, 6), midsummerEve,
        datetime.date(year, 12, 24), datetime.date(year, 12, 25),
        datetime.date(year, 12, 26), datetime.date(year, 12, 31),
    }


def days():
    day = FIRST
    while day <= LAST:
        yield day
        day += datetime.timedelta(days=1)


def activity(day: datetime.date, offDays: set[datetime.date]) -> float:
    """How much of the weekday amp the day runs at."""
    if day in offDays or day.weekday() == 6:
        return SUNDAY_OR_HOLIDAY
    if day.weekday() == 5:
        return SATURDAY
    if day.month == 7 and day.isocalendar().week in INDUSTRIAL_HOLIDAY_WEEKS:
        return INDUSTRIAL_HOLIDAY
    return 1.0


def season(day: datetime.date) -> float:
    """1 + SEASON in mid January, 1 - SEASON in mid July."""
    dayOfYear = day.timetuple().tm_yday
    return 1 + SEASON * math.cos(2 * math.pi * (dayOfYear - 15) / 365.25)


def trueLoad(rng: random.Random) -> dict[datetime.date, list[float]]:
    """The curve without forecast noise, 96 kW values per day."""
    offDays = holidays(2026) | holidays(2027)
    result = {}
    for day in days():
        amp = WEEKDAY_AMP_KW * activity(day, offDays) * rng.gauss(1.0, 0.04)
        base = BASE_KW * rng.gauss(1.0, 0.02)
        factor = season(day)
        values = []
        for q in range(96):
            hour = (q + 0.5) / 4
            bell = math.exp(-((hour - PEAK_HOUR) ** 2) / (2 * WIDTH_HOURS ** 2))
            values.append((base + amp * bell) * factor)
        result[day] = values
    return result


def withNoise(load: dict[datetime.date, list[float]], level: float,
              rng: random.Random) -> dict[str, float]:
    """Multiplies by 1 + an AR(1) noise whose spread is about level, so
    neighbouring quarters stay close and the curve keeps its shape."""
    phi = 0.8
    sigma = level * math.sqrt(1 - phi ** 2)
    noise = 0.0
    result = {}
    for day, values in load.items():
        for q, value in enumerate(values):
            noise = phi * noise + rng.gauss(0.0, sigma)
            time = datetime.datetime.combine(day, datetime.time(q // 4, q % 4 * 15))
            result[time.isoformat()] = round(value * (1 + noise), 2)
    return result


def main():
    load = trueLoad(random.Random(2026))
    data = {name: withNoise(load, level, random.Random(seed))
            for name, level, seed in HORIZONS}
    TARGET.write_text(json.dumps(data, indent=0, separators=(",", ":")) + "\n",
                      encoding="utf-8")
    print(f"Wrote {len(load)} days ({FIRST} to {LAST}) for horizons "
          f"{', '.join(data)} to {TARGET.name}")


if __name__ == "__main__":
    main()
