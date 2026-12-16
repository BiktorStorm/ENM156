import datetime
import statistics
import threading

import pandas as pd

# Shared day plans: what one company's schedule does to the others' view. #
#
# The area forecast has one curve per factory (A, B, C, D, see
# areaSchedule.py). Each company may link its account to one factory. A
# factory's forecast already holds its usual machine runs, so it is split
# in two:
#
#   forecast = base load + estimated process load
#
# A company that shares ("uploads") its plan for a day replaces the
# estimated process load of its factory with the real load of its plan, so
# the other companies plan against what it will actually run:
#
#   factory nobody linked, or no plan shared   -> its forecast
#   factory with a shared plan for the day     -> base load + the plan
#   the company's own factory (its own view)   -> base load only, because
#                                                 the app adds its own runs
#                                                 on top of the area
#
# A company only ever sees the sum over the factories. No other company's
# plan, and no single factory's curve, leaves the server.
#
# The base load is a first estimate: the factory's night level (the median
# of 00:00-06:00), with the forecast capped at it. Everything the forecast
# predicts above that level is taken as the factory's processes. A better
# split needs measured plans to compare against (see estimateBaseLoad).
#
# All of this lives in memory in the web server, like the schedules. Later
# it can move to a separate coordination server that only receives the
# shared plans; areaView would then fetch the sum from there.

NIGHT_QUARTERS = range(0, 24)          # 00:00-06:00


def estimateBaseLoad(forecastKW: list[float]) -> list[float]:
    """The part of a factory's forecast that is not its scheduled processes:
    the forecast, capped at its night level."""
    night = statistics.median(forecastKW[q] for q in NIGHT_QUARTERS)
    return [min(value, night) for value in forecastKW]


def dayKey(date) -> str:
    return pd.to_datetime(date).strftime("%Y-%m-%d")


class planBoard:
    """The day plans companies have shared, one per company. Shared by
    every workspace of the web server."""

    def __init__(self):
        self.lock = threading.Lock()
        self.plans: dict[str, dict] = {}       # company id -> plan

    def publish(self, companyId: str, factory: str, date, kW: list[float]) -> dict:
        if len(kW) != 96 or any(not isinstance(v, (int, float)) or v < 0 for v in kW):
            raise ValueError("A plan is 96 power values (kW), none negative")
        plan = {
            "factory": factory,
            "date": dayKey(date),
            "kW": [float(v) for v in kW],
            "time": datetime.datetime.now().strftime("%H:%M"),
        }
        with self.lock:
            self.plans[companyId] = plan
        return dict(plan)

    def withdraw(self, companyId: str):
        with self.lock:
            self.plans.pop(companyId, None)

    def get(self, companyId: str) -> dict | None:
        with self.lock:
            plan = self.plans.get(companyId)
            return None if plan is None else dict(plan)

    def planFor(self, factory: str, date) -> list[float] | None:
        """The shared plan of the factory for the day, if there is one."""
        wanted = dayKey(date)
        with self.lock:
            for plan in self.plans.values():
                if plan["factory"] == factory and plan["date"] == wanted:
                    return plan["kW"]
        return None


class areaView:
    """The area as one company sees it: the forecast with the shared plans
    swapped in (see the top of this file). Anything else is passed on to the
    area schedule it wraps, so it can stand in for one."""

    def __init__(self, area, board: planBoard | None = None, factoryOf=lambda: None):
        self.area = area
        self.board = board
        self.factoryOf = factoryOf          # () -> the company's factory or None

    def __getattr__(self, name):
        return getattr(self.area, name)

    def sources(self, date) -> list[dict] | None:
        """Where each factory's part of the day comes from: "own", "plan" or
        "forecast". None when the day has no per-factory forecast."""
        if not self.area.hasFactoryDay(date):
            return None
        own = self.factoryOf()
        result = []
        for factory in self.area.getFactories():
            if factory == own:
                source = "own"
            elif self.board is not None and self.board.planFor(factory, date) is not None:
                source = "plan"
            else:
                source = "forecast"
            result.append({"factory": factory, "source": source})
        return result

    def getDay(self, date, horizon: str | None = None) -> list[float]:
        total = self.area.getDay(date, horizon)
        sources = self.sources(date)
        if sources is None:
            return total
        result = [0.0] * len(total)
        for item in sources:
            forecast = self.area.getFactoryDay(item["factory"], date)
            if item["source"] == "forecast":
                part = forecast
            else:
                part = estimateBaseLoad(forecast)
                if item["source"] == "plan":
                    plan = self.board.planFor(item["factory"], date)
                    part = [b + p for b, p in zip(part, plan)]
            result = [r + p for r, p in zip(result, part)]
        return result
