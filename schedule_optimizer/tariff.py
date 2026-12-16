import datetime
import calendar

import pandas as pd

import timeUtils

# What electricity costs a company on top of the spot price. #
#
# A Swedish business connection pays two bills, both priced on energy (kWh,
# watt-hours) and on power (kW, watts):
#
#   Electricity (elhandel):  spot price + supplier markup, per kWh,
#                            and the energy tax, per kWh.
#   Grid fee (elnät):        transfer fee per kWh, higher in high-load time
#                            (weekdays 06-22, November-March),
#                            power fee per kW of the month's highest
#                            15-minute average power,
#                            fixed fee per month.
#
# The schedule is planned one day at a time, so the monthly fees are spread
# over the days of the month: a day pays its share of the power fee for its
# own peak (fee / days in the month, per kW). That is the usual way to price
# a peak in day-ahead planning. The real bill uses the month's single
# highest quarter, so lowering one day's peak only saves money if that day
# would have set the month's peak.
#
# All amounts exclude VAT, which companies get back. MOCK_SE3_TARIFF holds
# realistic but made-up 2026 values for a low-voltage business connection
# in SE3 (Gothenburg/Trollhättan area). Only the energy tax is the real
# 2026 rate; the rest are not any grid company's or supplier's real prices.
# Change them there or pass another tariff to GUIinstance.

MOCK_SE3_TARIFF = {
    "name": "Mock SE3 business tariff (2026, excl. VAT)",
    "currency": "SEK",
    # Electricity, per kWh
    "supplierMarkupPerKWh": 0.04,
    # Standard energy tax from 1 January 2026 (Skatteverket). Manufacturing
    # processes pay a much lower reduced rate.
    "energyTaxPerKWh": 0.36,
    # Grid fee, per kWh
    "transferHighLoadPerKWh": 0.20,
    "transferOtherPerKWh": 0.07,
    # Grid fee, per kW of the month's highest 15-minute average power
    "powerFeePerKWMonth": 65.0,
    # Grid fee, fixed
    "fixedFeePerMonth": 1000.0,
    # High-load time: these months, Monday-Friday, from start to end
    "highLoadMonths": [1, 2, 3, 11, 12],
    "highLoadStart": "06:00",
    "highLoadEnd": "22:00",
}

# Shown in the cost breakdown, in this order
COMPONENTS = [
    ("spot", "Spot price", "energy"),
    ("markup", "Supplier markup", "energy"),
    ("tax", "Energy tax", "energy"),
    ("transfer", "Grid transfer fee", "energy"),
    ("power", "Grid power fee (day's share)", "power"),
    ("fixed", "Grid fixed fee (day's share)", "fixed"),
]


class tariff:
    def __init__(self, values: dict | None = None):
        """values like MOCK_SE3_TARIFF. Missing fees are 0, so tariff()
        on its own prices nothing but the spot price."""
        values = dict(values or {})
        self.name: str = values.get("name", "Spot price only")
        self.currency: str = values.get("currency", "SEK")
        self.supplierMarkupPerKWh = float(values.get("supplierMarkupPerKWh", 0))
        self.energyTaxPerKWh = float(values.get("energyTaxPerKWh", 0))
        self.transferHighLoadPerKWh = float(values.get("transferHighLoadPerKWh", 0))
        self.transferOtherPerKWh = float(values.get("transferOtherPerKWh", 0))
        self.powerFeePerKWMonth = float(values.get("powerFeePerKWMonth", 0))
        self.fixedFeePerMonth = float(values.get("fixedFeePerMonth", 0))
        self.highLoadMonths = set(values.get("highLoadMonths", []))
        self.highLoadStart = timeUtils.timeToIndex(values.get("highLoadStart", "00:00"))
        self.highLoadEnd = timeUtils.timeToIndex(values.get("highLoadEnd", "00:00"))
        for key in ("supplierMarkupPerKWh", "energyTaxPerKWh", "transferHighLoadPerKWh",
                    "transferOtherPerKWh", "powerFeePerKWMonth", "fixedFeePerMonth"):
            if getattr(self, key) < 0:
                raise ValueError(f"The tariff's {key} cannot be negative")

    # ----------------------------- Time ------------------------------ #

    @staticmethod
    def day(date) -> datetime.date:
        return pd.to_datetime(date).date()

    def isHighLoad(self, date, quarter: int) -> bool:
        day = self.day(date)
        return (day.month in self.highLoadMonths and day.weekday() < 5
                and self.highLoadStart <= quarter < self.highLoadEnd)

    def daysInMonth(self, date) -> int:
        day = self.day(date)
        return calendar.monthrange(day.year, day.month)[1]

    # ----------------------------- Prices ---------------------------- #

    def energyPrices(self, date, spot: list[float]) -> dict[str, list[float]]:
        """Per kWh for every quarter: spot, markup, tax, transfer and
        total (all of them added up)."""
        transfer = [self.transferHighLoadPerKWh if self.isHighLoad(date, q)
                    else self.transferOtherPerKWh for q in range(len(spot))]
        parts = {
            "spot": [float(p) for p in spot],
            "markup": [self.supplierMarkupPerKWh] * len(spot),
            "tax": [self.energyTaxPerKWh] * len(spot),
            "transfer": transfer,
        }
        parts["total"] = [sum(values) for values in zip(*parts.values())]
        return parts

    def powerPricePerKW(self, date) -> float:
        """The day's share of the power fee, per kW of the day's peak."""
        return self.powerFeePerKWMonth / self.daysInMonth(date)

    def fixedFeePerDay(self, date) -> float:
        return self.fixedFeePerMonth / self.daysInMonth(date)

    # ----------------------------- Costs ----------------------------- #

    def dayCost(self, date, spot: list[float], loadKW: list[float]) -> dict[str, float]:
        """Cost of a day with power loadKW (one value per quarter), by
        component (see COMPONENTS) and in total."""
        prices = self.energyPrices(date, spot)
        energy = [kW * timeUtils.HOURS_PER_QUARTER for kW in loadKW]
        cost = {key: sum(e * p for e, p in zip(energy, prices[key]))
                for key in ("spot", "markup", "tax", "transfer")}
        cost["power"] = self.powerPricePerKW(date) * max(loadKW, default=0)
        cost["fixed"] = self.fixedFeePerDay(date)
        cost["energy"] = cost["spot"] + cost["markup"] + cost["tax"] + cost["transfer"]
        cost["total"] = cost["energy"] + cost["power"] + cost["fixed"]
        return cost

    def describe(self) -> list[str]:
        """The tariff as short lines of text for the GUI."""
        c = self.currency
        lines = []
        if self.supplierMarkupPerKWh:
            lines.append(f"Supplier markup {self.supplierMarkupPerKWh:.3f} {c}/kWh")
        if self.energyTaxPerKWh:
            lines.append(f"Energy tax {self.energyTaxPerKWh:.3f} {c}/kWh")
        if self.transferHighLoadPerKWh or self.transferOtherPerKWh:
            lines.append(
                f"Grid transfer {self.transferHighLoadPerKWh:.2f} {c}/kWh in high-load time "
                f"({timeUtils.indexToTime(self.highLoadStart)}–"
                f"{timeUtils.indexToTime(self.highLoadEnd)} on weekdays, "
                f"{monthNames(self.highLoadMonths)}), "
                f"{self.transferOtherPerKWh:.2f} {c}/kWh otherwise")
        if self.powerFeePerKWMonth:
            lines.append(f"Grid power fee {self.powerFeePerKWMonth:g} {c}/kW per month "
                         "on the highest 15-minute average power")
        if self.fixedFeePerMonth:
            lines.append(f"Grid fixed fee {self.fixedFeePerMonth:g} {c} per month")
        return lines

    def toDict(self) -> dict:
        return {"name": self.name, "currency": self.currency,
                "description": self.describe(),
                "hasPowerFee": self.powerFeePerKWMonth > 0}


def monthNames(months) -> str:
    names = [calendar.month_abbr[m] for m in sorted(months)]
    return ", ".join(names) if names else "never"
