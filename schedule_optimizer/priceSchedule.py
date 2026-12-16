import datetime
import re
from pathlib import Path

import pandas as pd

import timeUtils

# Electricity spot prices, one price per quarter of the day (see timeUtils). #
#
# Prices are read from CSV files in the data directory (testDataForOptim by
# default) and are always stored per kWh. Hourly prices (all prices before
# October 2025) are used for each of the hour's four quarters.
#
# The reader understands the common exports for a bidding zone such as SE3:
#   ENTSO-E:        "MTU (CET/CEST)","Day-ahead Price [EUR/MWh]","Currency",...
#                   "01.01.2023 00:00 - 01.01.2023 01:00","2.06","EUR"
#   Nord Pool etc.: Date;Hour;SE3 (öre/kWh)   or   time_start,SEK_per_kWh
# The time column is the first column whose name looks like a time or date
# (an optional "Hour" column is added to it), the price column the first
# numeric column whose name mentions a price, a currency or a unit. The
# unit is read from the column name: MWh is converted to kWh and öre to SEK.
# Without a unit in the name, prices above 10 are taken as per MWh (spot
# prices per kWh are a few SEK at most) and the rest as per kWh. Without a
# currency in the name or a Currency column the prices are taken as SEK.
#
# Empty files are skipped, so the GUI works without prices. Quarters that a
# file does not cover (e.g. the missing hour when the clocks change) take
# the price of the quarter before. When two files hold the same day, the
# finer one wins (quarter prices over hourly or daily ones), whatever the
# order the files are read in.
#
# A column named "source" (optional) says where each row's price comes
# from, e.g. "elbruk.se SE3 monthly average" or "MADE-UP". A day keeps the
# source of its first row, or the file name when there is no such column.
# Days whose source says "made up" or "fake" count as made-up prices, which
# the GUI marks as such.
#
# These are spot prices only. Grid fees and taxes are added by tariff.py.

TIME_WORDS = ("time", "date", "datum", "tid", "mtu", "period", "start", "timestamp")
PRICE_WORDS = ("price", "pris", "sek", "eur", "öre", "ore", "kwh", "mwh", "se1",
               "se2", "se3", "se4")
SOURCE_COLUMN = "source"
MADE_UP_WORDS = ("made-up", "made up", "fake")


class schedule:
    def __init__(self, dataDirectory: str | Path | None = None):
        if dataDirectory is None:
            dataDirectory = Path(__file__).resolve().parent.parent / "testDataForOptim"
        self.dataDirectory = Path(dataDirectory)
        # Day -> 96 prices per kWh
        self.days: dict[pd.Timestamp, list[float]] = {}
        # Day -> quarters one price covered in its file (1 = quarter prices)
        self.steps: dict[pd.Timestamp, int] = {}
        # Day -> where its prices come from (see the top of this file)
        self.sourceOf: dict[pd.Timestamp, str] = {}
        self.currency: str | None = None
        self.sources: list[str] = []

    # ---------------------------- Import ----------------------------- #

    def importCsvFiles(self) -> int:
        """Reads every CSV in the data directory. Returns the number of
        days with prices."""
        if self.dataDirectory.is_dir():
            for filePath in sorted(self.dataDirectory.glob("*.csv")):
                self.importCsvFile(filePath)
        return len(self.days)

    def importCsvFile(self, filePath: str | Path) -> int:
        """Reads one price file. Returns the number of days it held, an
        empty file holds none."""
        filePath = Path(filePath)
        if filePath.stat().st_size == 0 or not filePath.read_text(
                encoding="utf-8-sig", errors="replace").strip():
            return 0
        table = pd.read_csv(filePath, sep=None, engine="python",
                            encoding="utf-8-sig", dtype=str)
        times, prices, currency, rows = parseTable(table, filePath.name)
        if self.currency is not None and currency != self.currency:
            raise ValueError(f"{filePath.name} has prices in {currency}, the prices "
                             f"already loaded are in {self.currency}")
        sources = rowSources(table, rows, filePath.name)

        byDay: dict[pd.Timestamp, dict[int, float]] = {}
        daySource: dict[pd.Timestamp, str] = {}
        for time, price, source in zip(times, prices, sources):
            quarter = (time.hour * 60 + time.minute) // timeUtils.MINUTES_PER_QUARTER
            # A repeated hour (clocks going back) keeps the first price
            byDay.setdefault(time.normalize(), {}).setdefault(quarter, price)
            daySource.setdefault(time.normalize(), source)

        # How many quarters one price covers: 4 for hourly prices
        step = quarterStep(times)
        for day, quarterPrices in byDay.items():
            if self.steps.get(day, step + 1) < step:
                continue   # a finer file already gave this day's prices
            self.steps[day] = step
            self.sourceOf[day] = daySource[day]
            values: list[float | None] = [None] * timeUtils.QUARTERS_PER_DAY
            for quarter, price in quarterPrices.items():
                for q in range(quarter, min(quarter + step, timeUtils.QUARTERS_PER_DAY)):
                    values[q] = price
            first = next(v for v in values if v is not None)
            filled, last = [], first
            for value in values:
                last = last if value is None else value
                filled.append(last)
            self.days[day] = filled

        self.currency = currency
        self.sources.append(filePath.name)
        return len(byDay)

    # ---------------------------- Access ----------------------------- #

    def isLoaded(self) -> bool:
        return bool(self.days)

    def getCurrency(self) -> str | None:
        return self.currency

    def getDates(self) -> list[str]:
        return [day.strftime("%Y-%m-%d") for day in sorted(self.days)]

    def hasDay(self, date: str | datetime.date | pd.Timestamp) -> bool:
        return pd.to_datetime(date).normalize() in self.days

    def getDay(self, date: str | datetime.date | pd.Timestamp) -> list[float] | None:
        """96 prices per kWh for the day, None if there are none."""
        return self.days.get(pd.to_datetime(date).normalize())

    def getSource(self, date: str | datetime.date | pd.Timestamp) -> str | None:
        """Where the day's prices come from, None if it has none."""
        return self.sourceOf.get(pd.to_datetime(date).normalize())

    def isMadeUp(self, date: str | datetime.date | pd.Timestamp) -> bool:
        """True if the day's prices are made up (see the top of this file)."""
        return isMadeUpSource(self.getSource(date))

    def getSourceRanges(self) -> list[dict]:
        """Runs of days in a row with the same source:
        [{"from": "2026-01-01", "to": "2026-12-14", "source": ..., "madeUp": False}, ...]"""
        ranges = []
        for day in sorted(self.days):
            source = self.sourceOf.get(day)
            last = ranges[-1] if ranges else None
            if (last is not None and last["source"] == source
                    and day - last["toDay"] == pd.Timedelta(days=1)):
                last["toDay"] = day
            else:
                ranges.append({"fromDay": day, "toDay": day, "source": source})
        return [{"from": r["fromDay"].strftime("%Y-%m-%d"), "to": r["toDay"].strftime("%Y-%m-%d"),
                 "source": r["source"], "madeUp": isMadeUpSource(r["source"])} for r in ranges]


def isMadeUpSource(source: str | None) -> bool:
    text = (source or "").lower()
    return any(word in text for word in MADE_UP_WORDS)


# ----------------------------- Parsing ------------------------------ #

def parseTable(table: pd.DataFrame, name: str = "price file"
               ) -> tuple[list[pd.Timestamp], list[float], str, pd.Index]:
    """Times (local, without time zone), prices per kWh, the currency and
    the labels of the rows they come from."""
    table = table.rename(columns=lambda c: str(c).strip())
    columns = [c for c in table.columns if c.lower() != SOURCE_COLUMN]
    lower = {c: c.lower() for c in columns}

    timeColumn = next((c for c in columns if any(w in lower[c] for w in TIME_WORDS)),
                      columns[0])
    hourColumn = next((c for c in columns if c != timeColumn
                       and lower[c] in ("hour", "timme", "h")), None)

    numeric = {c: toNumber(table[c]) for c in columns
               if c not in (timeColumn, hourColumn)}
    numeric = {c: v for c, v in numeric.items() if v.notna().mean() > 0.5}
    priceColumn = next((c for c in numeric if any(w in lower[c] for w in PRICE_WORDS)),
                       next(iter(numeric), None))
    if priceColumn is None:
        raise ValueError(f"{name}: no column with prices found")

    times = toTimes(table[timeColumn], table[hourColumn] if hourColumn else None)
    prices = numeric[priceColumn]
    keep = times.notna() & prices.notna()
    if not keep.any():
        raise ValueError(f"{name}: no rows with both a time and a price")

    perKWh, currency = unitFactor(priceColumn, table, columns)
    if (not re.search(r"kwh|mwh|öre|\bore\b", lower[priceColumn])
            and prices[keep].abs().median() > 10):
        # No unit in the name (e.g. Nord Pool's "SE3 (EUR)"). Spot prices
        # per kWh are a few SEK or EUR at most, so these are per MWh.
        perKWh /= 1000
    return (list(times[keep]), [float(p) * perKWh for p in prices[keep]], currency,
            table.index[keep.to_numpy()])


def rowSources(table: pd.DataFrame, rows: pd.Index, fileName: str) -> list[str]:
    """The source of each of the rows: the source column, or the file name."""
    column = next((c for c in table.columns if str(c).strip().lower() == SOURCE_COLUMN), None)
    if column is None:
        return [fileName] * len(rows)
    return [str(value).strip() if isinstance(value, str) and value.strip() else fileName
            for value in table.loc[rows, column]]


def toNumber(column: pd.Series) -> pd.Series:
    """Numbers written with a decimal point or comma, spaces allowed."""
    text = column.astype(str).str.strip().str.replace(" ", "").str.replace(" ", "")
    text = text.where(~text.str.match(r"^-?\d+,\d+$"), text.str.replace(",", "."))
    return pd.to_numeric(text, errors="coerce")


def toTimes(column: pd.Series, hours: pd.Series | None = None) -> pd.Series:
    # ENTSO-E periods "01.01.2023 00:00 - 01.01.2023 01:00": use the start
    text = column.astype(str).str.split(" - ").str[0].str.strip()
    dayFirst = bool(text.str.match(r"^\d{1,2}[./]\d{1,2}[./]\d{4}").mean() > 0.5)
    if hours is not None:
        # "00 - 01" or "0" -> the hour the price starts at
        start = hours.astype(str).str.extract(r"(\d{1,2})")[0]
        text = text + " " + start.str.zfill(2) + ":00"
    times = pd.to_datetime(text, errors="coerce", dayfirst=dayFirst,
                           format="mixed", utc=text.str.contains(r"[+-]\d\d:?\d\d$|Z$").any())
    if times.dt.tz is not None:
        times = times.dt.tz_convert("Europe/Stockholm").dt.tz_localize(None)
    return times


def unitFactor(priceColumn: str, table: pd.DataFrame,
               columns: list[str]) -> tuple[float, str]:
    """(factor to get prices per kWh, currency) from the column name, or from
    a Currency column next to it."""
    name = priceColumn.lower()
    currencyColumn = next((c for c in columns if c.lower() == "currency"), None)
    currencyText = name
    if currencyColumn is not None and not re.search(r"sek|eur|öre|ore", name):
        currencyText = str(table[currencyColumn].dropna().iloc[0]).lower()
    factor = 1.0
    if "mwh" in name:
        factor /= 1000
    if re.search(r"öre|\bore\b", name):
        factor /= 100
        return factor, "SEK"
    if "eur" in currencyText:
        return factor, "EUR"
    return factor, "SEK"


def quarterStep(times: list[pd.Timestamp]) -> int:
    """The number of quarters one price covers (the most common gap, up to
    a day for daily prices)."""
    ordered = sorted(set(times))
    gaps = [(b - a).total_seconds() / 60 for a, b in zip(ordered, ordered[1:])]
    gaps = [g for g in gaps if 0 < g <= 24 * 60]
    if not gaps:
        return 4
    minutes = max(set(gaps), key=gaps.count)
    return max(1, round(minutes / timeUtils.MINUTES_PER_QUARTER))
