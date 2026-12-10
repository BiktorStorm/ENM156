import datetime

import areaSchedule
import priceSchedule
import privateSchedule
import process
import tariff as tariffModule
import timeUtils

# Combines the area forecast with the company's own schedule. #
#
# With spot prices for the day (priceSchedule) and a tariff (tariff.py) it
# also prices the day: every row of the profile carries the price per kWh,
# the day summary the cost by component and the process blocks what each
# process costs. Without prices for the day all costs are None.
#
# A process's cost is its energy (kWh in every quarter times that quarter's
# price) plus the power fee its share of the peak causes: the power price
# times how much lower the day's peak would be without it.
class schedule:
    def __init__ (self, area: areaSchedule.schedule,
                  private: privateSchedule.schedule,
                  prices: priceSchedule.schedule | None = None,
                  tariff: tariffModule.tariff | None = None):
        self.area = area
        self.private = private
        self.prices = prices
        # Without a tariff only the spot price is counted
        self.tariff = tariff if tariff is not None else tariffModule.tariff()
        # Optimisation proposal waiting to be accepted or rejected, see
        # "Optimisation preview" below
        self.preview: dict | None = None
        # (key, result) of the last getPreview, see there
        self.previewCache: tuple | None = None

    def getPrivateProfile(self) -> list[float]:
        """Power (kW) used by the company's own processes for every quarter of the day."""
        return [self.private.getTotalPowerAtIndex(i)
                for i in range(timeUtils.QUARTERS_PER_DAY)]

    def getProcessBlocks(self, date: str | datetime.date | None = None,
                         horizon: str | None = None) -> list[dict]:
        """Every scheduled process step as a time block, sorted by start time.
        groupId/processName: the run it is a step of (None for a process
            made without one), processId: the run's process in the process
            list, step/stepCount: which step.
        dependsOn: ids of the processes it waits for.
        minStart/maxStart: the start window its dependencies and deadline allow.
        allowedStarts: starts in that window that are valid (working hours,
            deadline, machine free).
        outsideHours: True if it currently runs outside the working hours.
        allowOutsideHours: its machine may run past the working hours.
        pastHours: it runs into lunch or closed time, which its machine may.
        deadlineIndex/deadline: when it has to be finished, or None.
        lateForDeadline: True if it currently ends after its deadline.
        overlapsWith: ids of processes on the same machine that run at the
            same time (should always be empty).
        kWh: its energy. With a date that has prices: energyCost,
            powerCost and cost (their sum), otherwise None."""
        timeline = self.private.processTimeline
        idOf = {id(entry["process"]): i for i, entry in enumerate(timeline)}
        overlaps: dict[int, list[int]] = {}
        for a, b in self.private.getOverlapViolations():
            overlaps.setdefault(idOf[id(a)], []).append(idOf[id(b)])
            overlaps.setdefault(idOf[id(b)], []).append(idOf[id(a)])
        costs = self.stepCosts(date, horizon) if date is not None else None
        blocks = []
        for blockId, entry in enumerate(timeline):
            proc = entry["process"]
            start = entry["startIndex"]
            end = start + proc.getDurationQuarter()
            deadline = proc.deadline
            group = proc.group
            cost = costs[blockId] if costs else None
            blocks.append({
                "id": blockId,
                "groupId": None if group is None else group.id,
                "processId": None if group is None or group.template is None
                             else group.template.id,
                "processName": proc.getLabel() if group is None else group.name,
                "step": 0 if group is None else group.steps.index(proc),
                "stepCount": 1 if group is None else len(group.steps),
                "kWh": proc.getKWh(),
                "energyCost": None if cost is None else cost["energy"],
                "powerCost": None if cost is None else cost["power"],
                "cost": None if cost is None else cost["energy"] + cost["power"],
                "machine": proc.machine.name,
                "kW": proc.machine.kilowattage,
                "startIndex": start,
                "endIndex": end,
                "startTime": timeUtils.indexToTime(start),
                "endTime": timeUtils.indexToTime(end),
                "dependsOn": [idOf[id(d)] for d in proc.dependencies if id(d) in idOf],
                "minStart": self.private.earliestStart(proc),
                "maxStart": self.private.latestStart(proc),
                "allowedStarts": self.private.allowedStarts(proc),
                "outsideHours": not self.private.allowsHours(proc, start),
                "allowOutsideHours": proc.machine.allowOutsideHours,
                "pastHours": self.private.runsPastHours(proc, start),
                "deadlineIndex": deadline,
                "deadline": None if deadline is None else timeUtils.indexToTime(deadline),
                "lateForDeadline": not proc.meetsDeadline(start),
                "overlapsWith": sorted(overlaps.get(blockId, [])),
            })
        return sorted(blocks, key=lambda b: b["startIndex"])

    def getBlock(self, processId: int) -> dict:
        return next(b for b in self.getProcessBlocks() if b["id"] == processId)

    # Process ids are the positions in privateSchedule.processTimeline, the
    # same ids getProcessBlocks() hands out. They stay the same after a move
    # but can change after a remove, so fetch the blocks again afterwards.

    def getProcessById(self, processId: int) -> process.process:
        if not 0 <= processId < len(self.private.processTimeline):
            raise KeyError(f"No process with id {processId}")
        return self.private.processTimeline[processId]["process"]

    def removeProcess(self, processId: int):
        self.private.removeProcess(self.getProcessById(processId))
        self.clearPreview()

    def moveProcess(self, processId: int, newStartIndex: int) -> dict:
        """Moves a process to a new start quarter. Returns its new block.
        Refuses moves that would break a dependency order."""
        self.private.moveProcess(self.getProcessById(processId), newStartIndex)
        self.clearPreview()
        return self.getBlock(processId)

    def setDependencies(self, processId: int, dependencyIds: list[int]) -> list[int]:
        """Process processId may only start once all dependencyIds are done.
        Returns the ids of processes that had to be pushed later."""
        proc = self.getProcessById(processId)
        deps = [self.getProcessById(d) for d in dependencyIds]
        moved = self.private.setDependencies(proc, deps)
        self.clearPreview()
        return [i for i, entry in enumerate(self.private.processTimeline)
                if any(entry["process"] is m for m in moved)]

    def setDeadline(self, processId: int, deadline: int | None) -> dict:
        """Process processId has to be finished by quarter deadline (None
        for no deadline). Returns its block: lateForDeadline is True if it
        currently ends too late and has to be moved earlier."""
        self.getProcessById(processId).setDeadline(deadline)
        self.clearPreview()
        return self.getBlock(processId)

    def getViolations(self) -> dict:
        """Ids of the processes that break a scheduling rule right now."""
        idOf = {id(entry["process"]): i
                for i, entry in enumerate(self.private.processTimeline)}
        return {
            "outsideHours": [idOf[id(p)] for p in self.private.getWorkingHourViolations()],
            "lateForDeadline": [idOf[id(p)] for p in self.private.getDeadlineViolations()],
            "overlaps": [(idOf[id(a)], idOf[id(b)])
                         for a, b in self.private.getOverlapViolations()],
            "dependencies": [(idOf[id(a)], idOf[id(b)])
                             for a, b in self.private.getDependencyViolations()],
        }

    # ---------------------- Optimisation preview --------------------- #
    # The optimiser proposes new starts on a copy of the private schedule
    # (optimize.propose_schedule). The copy is kept here, and the real
    # schedule stays as it is, until the proposal is accepted (the processes
    # move to the proposed starts) or rejected (nothing moves).
    #
    # A proposal belongs to the exact schedule it was made from. It is
    # dropped when a process is added, removed or moved, or when a rule the
    # optimiser used changes, so it can never be applied to another schedule.

    def setPreview(self, proposed: privateSchedule.schedule,
                   date: str | datetime.date, horizon: str | None = None):
        own = self.private.processTimeline
        if len(proposed.processTimeline) != len(own) or any(
                a["process"] is not b["process"]
                for a, b in zip(own, proposed.processTimeline)):
            raise ValueError("The proposal does not match the current schedule")
        self.preview = {"schedule": proposed, "date": str(date),
                        "horizon": horizon, "base": self.startSnapshot()}
        self.previewCache = None

    def clearPreview(self):
        self.preview = None
        self.previewCache = None

    def startSnapshot(self) -> list[tuple]:
        return [(entry["process"], entry["startIndex"])
                for entry in self.private.processTimeline]

    def isPreviewCurrent(self) -> bool:
        """True if there is a proposal and the schedule has not changed since."""
        if self.preview is None:
            return False
        base, now = self.preview["base"], self.startSnapshot()
        return len(base) == len(now) and all(
            p is q and s == t for (p, s), (q, t) in zip(base, now))

    def getPreview(self, date: str | datetime.date | None = None,
                   horizon: str | None = None) -> dict | None:
        """The current proposal, or None. With a date, only a proposal made
        for that date and horizon is returned.
        blocks: the processes that would move, as process blocks at their
            proposed position, with fromStartIndex/fromStartTime/fromEndTime
            (where they are now) and shift (quarters, + is later).
        before/after: day summaries of the real and the proposed schedule.
        peakReductionKW: before peak - after peak (negative = higher peak).
        costSaving: before cost - after cost, None without prices."""
        if not self.isPreviewCurrent():
            self.clearPreview()
            return None
        if date is not None and (str(date), horizon) != (
                self.preview["date"], self.preview["horizon"]):
            return None
        # The GUI asks for the same proposal several times per repaint. A
        # result can be reused while it is the same proposal (any change
        # to the schedule or its rules replaces or drops it) and max cap.
        key = (id(self.preview), self.private.maxCap)
        if self.previewCache is not None and self.previewCache[0] == key:
            return self.previewCache[1]

        proposed = self.preview["schedule"]
        proposed.maxCap = self.private.maxCap
        proposedView = schedule(self.area, proposed, self.prices, self.tariff)
        current = {b["id"]: b for b in self.getProcessBlocks()}
        moved = []
        for block in proposedView.getProcessBlocks():
            now = current[block["id"]]
            if block["startIndex"] != now["startIndex"]:
                moved.append({**block,
                              "fromStartIndex": now["startIndex"],
                              "fromStartTime": now["startTime"],
                              "fromEndTime": now["endTime"],
                              "shift": block["startIndex"] - now["startIndex"]})

        date, horizon = self.preview["date"], self.preview["horizon"]
        before = self.getDaySummary(date, horizon)
        after = proposedView.getDaySummary(date, horizon)
        costSaving = (None if before["totalCost"] is None
                      else before["totalCost"] - after["totalCost"])
        result = {"date": date, "horizon": horizon,
                  "blocks": moved, "movedIds": [b["id"] for b in moved],
                  "before": before, "after": after,
                  "peakReductionKW": before["peakTotalKW"] - after["peakTotalKW"],
                  "costSaving": costSaving}
        self.previewCache = (key, result)
        return result

    def acceptPreview(self) -> dict:
        """Moves the processes to the proposed starts and drops the proposal.
        Returns the proposal as it was before it was applied."""
        if self.preview is None:
            raise ValueError("There is no optimisation proposal to accept. "
                             "Press Optimize day first.")
        result = self.getPreview()
        if result is None:
            raise ValueError("The schedule changed after the optimisation was "
                             "proposed. Press Optimize day again.")

        timeline = self.private.processTimeline
        oldStarts = [entry["startIndex"] for entry in timeline]
        for entry, proposedEntry in zip(timeline, self.preview["schedule"].processTimeline):
            entry["startIndex"] = proposedEntry["startIndex"]

        # Safety net: a moved process must never end up late or share its
        # machine with another process
        moved = [entry["process"] for entry, old in zip(timeline, oldStarts)
                 if entry["startIndex"] != old]
        late = [p for p in moved if not p.meetsDeadline(self.private.getStart(p))]
        clash = [pair for pair in self.private.getOverlapViolations()
                 if any(p is m for p in pair for m in moved)]
        if late or clash:
            for entry, old in zip(timeline, oldStarts):
                entry["startIndex"] = old
            self.clearPreview()
            raise RuntimeError("The proposal breaks a deadline or puts two processes "
                               "on one machine at once, it was not applied")

        self.clearPreview()
        return result

    def getCombinedProfile(self, date: str | datetime.date,
                           horizon: str | None = None) -> list[dict]:
        """Area forecast and company load side by side, one row per quarter."""
        areaValues = self.area.getDay(date, horizon)
        maxCap = self.private.maxCap
        prices = self.getEnergyPrices(date)

        rows = []
        for i, areaKW in enumerate(areaValues):
            privateKW = self.private.getTotalPowerAtIndex(i)
            totalKW = areaKW + privateKW
            rows.append({
                "index": i,
                "time": timeUtils.indexToTime(i),
                "areaKW": areaKW,
                "privateKW": privateKW,
                "totalKW": totalKW,
                "overCapacity": maxCap is not None and totalKW > maxCap,
                # Everything paid per kWh in this quarter, and the spot part
                "priceKWh": None if prices is None else prices["total"][i],
                "spotKWh": None if prices is None else prices["spot"][i],
            })
        return rows

    def getCapacityViolations(self, date: str | datetime.date,
                              horizon: str | None = None) -> list[dict]:
        """Quarters where total power is above the max capacity."""
        return [row for row in self.getCombinedProfile(date, horizon)
                if row["overCapacity"]]

    def getDaySummary(self, date: str | datetime.date,
                      horizon: str | None = None) -> dict:
        profile = self.getCombinedProfile(date, horizon)
        peak = max(profile, key=lambda r: r["totalKW"])
        summary = {
            "date": str(date),
            "horizon": horizon,
            "processCount": len(self.private.processTimeline),
            "maxCapacityKW": self.private.maxCap,
            "peakTotalKW": peak["totalKW"],
            "peakTime": peak["time"],
            "areaEnergyKWh": sum(r["areaKW"] for r in profile) * timeUtils.HOURS_PER_QUARTER,
            "privateEnergyKWh": sum(r["privateKW"] for r in profile) * timeUtils.HOURS_PER_QUARTER,
            "violationCount": sum(1 for r in profile if r["overCapacity"]),
        }
        summary.update(self.getDayCost(date, profile))
        return summary

    # ----------------------------- Costs ----------------------------- #

    def getSpotPrices(self, date: str | datetime.date) -> list[float] | None:
        return None if self.prices is None else self.prices.getDay(date)

    def getEnergyPrices(self, date: str | datetime.date) -> dict | None:
        """Price per kWh for every quarter, by component and in total
        (see tariff.energyPrices), None without spot prices for the day."""
        spot = self.getSpotPrices(date)
        return None if spot is None else self.tariff.energyPrices(date, spot)

    def getPowerPrice(self, date: str | datetime.date) -> float:
        """Price per kW of the day's peak (the day's share of the power fee)."""
        return self.tariff.powerPricePerKW(date)

    def getDayCost(self, date: str | datetime.date, profile: list[dict]) -> dict:
        """The day's cost from a combined profile. energyCost/powerCost/
        fixedCost/totalCost are for the whole connection (area forecast +
        processes), private* for the company's processes alone. costBreakdown
        has both per component (tariff.COMPONENTS). All None without prices."""
        spot = self.getSpotPrices(date)
        keys = ("energyCost", "powerCost", "fixedCost", "totalCost", "privateEnergyCost",
                "privatePowerCost", "privateCost", "costBreakdown")
        result = {"currency": self.tariff.currency, "powerPricePerKW": None,
                  **{key: None for key in keys}}
        if spot is None:
            return result
        total = self.tariff.dayCost(date, spot, [r["totalKW"] for r in profile])
        areaOnly = self.tariff.dayCost(date, spot, [r["areaKW"] for r in profile])
        own = {key: total[key] - areaOnly[key] for key in total}
        own["fixed"] = 0.0
        result.update({
            "powerPricePerKW": self.getPowerPrice(date),
            "energyCost": total["energy"],
            "powerCost": total["power"],
            "fixedCost": total["fixed"],
            "totalCost": total["total"],
            "privateEnergyCost": own["energy"],
            "privatePowerCost": own["power"],
            "privateCost": own["energy"] + own["power"],
            "costBreakdown": [{"key": key, "name": name, "kind": kind,
                               "total": total[key], "private": own[key]}
                              for key, name, kind in tariffModule.COMPONENTS],
        })
        return result

    def stepCosts(self, date: str | datetime.date,
                  horizon: str | None = None) -> list[dict] | None:
        """{energy, power} cost of every scheduled step, in processTimeline
        order, None without prices for the day.
        power: the power fee the processes add to the day (how far they
        raise the peak above the area forecast's own peak, times the power
        price) is split between the steps that run at the peak quarter, by
        their power (averaged over the quarters if several share the peak).
        Steps that do not run at the peak pay no power fee. This way the
        steps add up to their process, and all of them to the processes'
        part in getDayCost."""
        prices = self.getEnergyPrices(date)
        if prices is None:
            return None
        profile = self.getCombinedProfile(date, horizon)
        load = [row["totalKW"] for row in profile]
        own = [row["privateKW"] for row in profile]
        peak = max(load)
        added = self.getPowerPrice(date) * max(0.0, peak - max(row["areaKW"] for row in profile))
        peakQuarters = [q for q, value in enumerate(load) if value >= peak - 1e-9 and own[q] > 0]
        costs = []
        for entry in self.private.processTimeline:
            proc, start = entry["process"], entry["startIndex"]
            quarters = range(start, start + proc.getDurationQuarter())
            kW = proc.machine.getKW()
            energy = sum(kW * timeUtils.HOURS_PER_QUARTER * prices["total"][q] for q in quarters)
            share = (sum(kW / own[q] for q in peakQuarters if q in quarters) / len(peakQuarters)
                     if peakQuarters else 0.0)
            costs.append({"energy": energy, "power": added * share})
        return costs

    def groupCost(self, group, date: str | datetime.date,
                  horizon: str | None = None) -> dict | None:
        """{energy, power, total} cost of a scheduled named process (the sum
        of its steps in stepCosts), None if it is not scheduled or there are
        no prices for the day."""
        positions = [i for i, entry in enumerate(self.private.processTimeline)
                     if entry["process"].group is group]
        costs = self.stepCosts(date, horizon) if positions else None
        if costs is None:
            return None
        energy = sum(costs[i]["energy"] for i in positions)
        power = sum(costs[i]["power"] for i in positions)
        return {"energy": energy, "power": power, "total": energy + power}
