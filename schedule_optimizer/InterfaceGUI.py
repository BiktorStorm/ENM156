import datetime
from pathlib import Path

import company
import machine
import process
import processGroup
import privateSchedule
import priceSchedule
import areaSchedule
import combinedSchedule
import optimize
import tariff as tariffModule
import timeUtils

# This API is intended to be an asbtraction between the backend and the GUI #
#
# The GUI should only talk to GUIinstance and never touch the backend classes
# directly. GUIinstance holds no logic of its own, it only forwards calls to
# the backend and returns the values.
#
# Time is measured in quarters (15 min), see timeUtils.
#
# One GUIinstance is one company: its machines, processes and schedule. The
# web GUI keeps one per logged-in company (see webGUI.py) and they share
# nothing but the forecast and price files they read.
#
# Processes and runs: the user makes processes (processGroup.processTemplate)
# of one or more machine steps, which may wait for each other. They are in
# the process list and can be put into the schedule as often as the user
# likes, with scheduleProcessAt (e.g. dropped on the chart) or
# autoScheduleProcess (cheapest time). Each time makes a run
# (processGroup.processGroup) with its own times, deadline and max shift.
# Processes are identified by processId, runs by runId; neither changes.
# The older calls that take a block id (addProcess, removeProcess,
# moveProcess, ...) work on the steps in the schedule, as GUI.py uses them.

ALL_DAY_FLEX = timeUtils.QUARTERS_PER_DAY
UNSET = object()


class GUIinstance:

    def __init__(self, companyName: str, dataDirectory: str | Path | None = None,
                 tariff: tariffModule.tariff | dict | None = None,
                 companyId: str | None = None):
        """tariff: grid fees and taxes on top of the spot price (see
        tariff.py), None for the spot price alone. companyId: the company's
        account id in the web GUI."""
        self.companyId = companyId
        self.companyInstance = company.company(companyName)
        self.privateScheduleInstance = privateSchedule.schedule()
        self.areaScheduleInstance = areaSchedule.schedule(dataDirectory)
        self.priceScheduleInstance = priceSchedule.schedule(dataDirectory)
        if isinstance(tariff, dict):
            tariff = tariffModule.tariff(tariff)
        self.tariffInstance = tariff if tariff is not None else tariffModule.tariff()
        # The schedule checks processes against the company's working hours
        self.privateScheduleInstance.workingHours = self.companyInstance.workingHours
        self.combinedScheduleInstance = combinedSchedule.schedule(
            self.areaScheduleInstance, self.privateScheduleInstance,
            self.priceScheduleInstance, self.tariffInstance
        )

    # ---------------------------- Company ---------------------------- #

    def getCompanyName(self) -> str:
        return self.companyInstance.getName()

    def setCompanyName(self, companyName: str):
        self.companyInstance.setName(companyName)

    # ------------------------- Working hours ------------------------- #

    def getWorkingHours(self) -> dict:
        return self.companyInstance.workingHours.toDict()

    def setWorkingHours(self, start: str, end: str,
                        lunchStart: str | None = None,
                        lunchEnd: str | None = None) -> list[int]:
        """Times as 'HH:MM' ('24:00' for midnight), lunch may be None.
        Returns ids of processes that now run outside the working hours."""
        def index(time):
            return None if time is None else timeUtils.timeToIndex(time)
        self.companyInstance.workingHours.set(index(start), index(end),
                                              index(lunchStart), index(lunchEnd))
        self.combinedScheduleInstance.clearPreview()
        return [b["id"] for b in self.getProcessBlocks() if b["outsideHours"]]

    # ---------------------------- Machines --------------------------- #

    def addMachine(self, name: str, kilowattage: int,
                   allowOutsideHours: bool = False) -> dict:
        """allowOutsideHours: processes on the machine may run on through
        lunch and after closing, as long as they start inside the hours."""
        newMachine = machine.machine(kilowattage, name, allowOutsideHours)
        self.companyInstance.addMachine(newMachine)
        return newMachine.toDict()

    def removeMachine(self, name: str):
        """Refused while a process still uses the machine."""
        target = self.companyInstance.getMachine(name)
        private = self.privateScheduleInstance
        users = [t.name for t in private.templates if t.usesMachine(target)]
        users += [g.name for g in private.groups if g.template is None
                  and any(step.machine is target for step in g.steps)]
        users += [entry["process"].getLabel()
                  for entry in self.privateScheduleInstance.processTimeline
                  if entry["process"].group is None and entry["process"].machine is target]
        if users:
            raise ValueError(f"{name} is used by {', '.join(users)}. "
                             "Delete those processes first.")
        self.companyInstance.removeMachine(name)
        self.combinedScheduleInstance.clearPreview()

    def editMachine(self, name: str, newName: str | None = None,
                    newKilowattage: int | None = None,
                    allowOutsideHours: bool | None = None) -> dict:
        edited = self.companyInstance.editMachine(name, newName, newKilowattage,
                                                  allowOutsideHours)
        self.combinedScheduleInstance.clearPreview()
        return edited.toDict()

    def setMachineAllowOutsideHours(self, name: str, allowed: bool) -> list[int]:
        """Returns ids of processes that now run outside the working hours."""
        self.editMachine(name, allowOutsideHours=allowed)
        return [b["id"] for b in self.getProcessBlocks() if b["outsideHours"]]

    def getMachines(self) -> list[dict]:
        return self.companyInstance.getMachinesInfo()

    def getMachine(self, name: str) -> dict:
        return self.companyInstance.getMachine(name).toDict()

    # ------------------------ Private schedule ----------------------- #
    # Methods marked TODO call privateSchedule/process methods that do not
    # exist yet.

    def addProcess(self, machineName: str, durationQuarters: int, startIndex: int,
                   deadlineIndex: int | None = None):
        """Makes a one-machine process and puts it straight into the
        schedule at startIndex. deadlineIndex: quarter by which it has to be
        finished, or None. Refused if the process would overlap another on
        the same machine, break the working hours or end after its deadline."""
        targetMachine = self.companyInstance.getMachine(machineName)
        newProcess = process.process(targetMachine, durationQuarters, deadlineIndex)
        private = self.privateScheduleInstance
        group = processGroup.processGroup(
            private.newGroupId(),
            processGroup.defaultName(machineName, [g.name for g in private.groups]),
            [newProcess], deadline=deadlineIndex)
        private.addProcess(newProcess, startIndex)
        private.groups.append(group)
        self.combinedScheduleInstance.clearPreview()

    def removeProcess(self, processId: int):
        """Removes the process with block id processId, and the rest of
        the run it is a step of."""
        proc = self.combinedScheduleInstance.getProcessById(processId)
        if proc.group is not None:
            self.privateScheduleInstance.removeGroup(proc.group)
            self.combinedScheduleInstance.clearPreview()
            return None
        return self.combinedScheduleInstance.removeProcess(processId)

    def moveProcess(self, processId: int, newStartIndex: int) -> dict:
        return self.combinedScheduleInstance.moveProcess(processId, newStartIndex)

    def setProcessDependencies(self, processId: int, dependencyIds: list[int]) -> list[int]:
        """processId may only start once every process in dependencyIds has
        finished (block ids). An empty list makes it independent. Returns the
        ids of processes that were pushed later to respect the new order.
        For steps of runs this sets what the run waits for."""
        combined = self.combinedScheduleInstance
        proc = combined.getProcessById(processId)
        deps = [combined.getProcessById(d) for d in dependencyIds]
        if proc.group is None or any(d.group is None for d in deps):
            return combined.setDependencies(processId, dependencyIds)
        others = [d.group for d in deps if d.group is not proc.group]
        moved = self.privateScheduleInstance.setGroupWaitsFor(proc.group, others)
        combined.clearPreview()
        return self.blockIdsOf(moved)

    def setProcessDeadline(self, processId: int, deadline: str | None) -> dict:
        """deadline as 'HH:MM' ('24:00' for midnight), None for no deadline.
        Returns the process block, lateForDeadline is True if it now ends
        too late (move it earlier or optimise). For a step of a run the
        deadline is the whole run's."""
        index = None if deadline is None else timeUtils.timeToIndex(deadline)
        proc = self.combinedScheduleInstance.getProcessById(processId)
        if proc.group is None:
            return self.combinedScheduleInstance.setDeadline(processId, index)
        proc.group.setDeadline(index)
        self.combinedScheduleInstance.clearPreview()
        return self.combinedScheduleInstance.getBlock(processId)

    def getScheduleViolations(self) -> dict:
        """Ids of processes outside the hours, late for their deadline,
        overlapping on a machine or out of dependency order."""
        return self.combinedScheduleInstance.getViolations()

    def setProcessDuration(self, processId: int, durationQuarters: int):
        # TODO: privateSchedule.setProcessDuration
        return self.privateScheduleInstance.setProcessDuration(processId, durationQuarters)

    def getProcesses(self) -> list[dict]:
        """The process list, see processInfo."""
        return [self.processInfo(t) for t in self.privateScheduleInstance.templates]

    def getRuns(self, date: str | datetime.date | None = None,
                horizon: str | None = None) -> list[dict]:
        """Every run in the schedule, by start time, see runInfo."""
        runs = [self.runInfo(g, date, horizon) for g in self.privateScheduleInstance.groups]
        return sorted(runs, key=lambda r: (r["startIndex"], r["id"]))

    def clearSchedule(self):
        # TODO: privateSchedule.clear
        return self.privateScheduleInstance.clear()

    def setMaxCapacity(self, maxKW: float | None):
        self.privateScheduleInstance.maxCap = maxKW

    def getMaxCapacity(self) -> int | None:
        return self.privateScheduleInstance.maxCap

    def getPowerAtIndex(self, index: int) -> int:
        return self.privateScheduleInstance.getTotalPowerAtIndex(index)

    def getPrivateLoadProfile(self) -> list[float]:
        return self.combinedScheduleInstance.getPrivateProfile()

    def getProcessBlocks(self, date: str | datetime.date | None = None,
                         horizon: str | None = None) -> list[dict]:
        """With a date the blocks carry their cost, see combinedSchedule."""
        return self.combinedScheduleInstance.getProcessBlocks(date, horizon)

    def blockIdsOf(self, steps: list[process.process]) -> list[int]:
        return [i for i, entry in enumerate(self.privateScheduleInstance.processTimeline)
                if any(entry["process"] is s for s in steps)]

    # ---------------------- Processes and runs ----------------------- #

    def defaultProcessName(self, machineName: str) -> str:
        """'<machine> <next number>', the name a new process gets by default."""
        return processGroup.defaultName(
            machineName, [t.name for t in self.privateScheduleInstance.templates])

    def createProcess(self, name: str | None, steps: list[dict | tuple],
                      ordered: bool = False, deadline: str | None = None,
                      optimFlex: int | None = None) -> dict:
        """A new process in the process list.
        steps: [{"machine": name, "quarters": n, "after": [i, ...]}, ...]
            or (name, n) pairs. after (optional): indices of the earlier
            steps this one waits for.
        ordered: without any after, the steps run one after the other.
        deadline: 'HH:MM' by which a run has to be done, or None.
        optimFlex: max shift in quarters, None for the general one.
        deadline and optimFlex are what new runs start with.
        An empty name gives the default name of the first machine."""
        if not steps:
            raise ValueError("Add at least one machine to the process")
        pairs, after = [], []
        for step in steps:
            if isinstance(step, dict):
                pairs.append((self.companyInstance.getMachine(step["machine"]), step["quarters"]))
                after.append(step.get("after"))
            else:
                pairs.append((self.companyInstance.getMachine(step[0]), step[1]))
                after.append(step[2] if len(step) > 2 else None)
        if all(a is None for a in after):
            after = processGroup.chain(len(pairs)) if ordered else None
        else:
            after = [a or [] for a in after]
        private = self.privateScheduleInstance
        name = (name or "").strip() or self.defaultProcessName(pairs[0][0].name)
        self.checkUniqueName(name)
        template = processGroup.processTemplate(
            private.newTemplateId(), name, pairs, after,
            None if deadline is None else timeUtils.timeToIndex(deadline), optimFlex)
        private.addTemplate(template)
        return self.processInfo(template)

    def checkUniqueName(self, name: str, template=None):
        if any(t is not template and t.name.lower() == name.lower()
               for t in self.privateScheduleInstance.templates):
            raise ValueError(f"There is already a process named '{name}'")

    def editProcess(self, processId: int, name=UNSET, deadline=UNSET, optimFlex=UNSET) -> dict:
        """Changes the given fields of a process: name (its runs follow),
        deadline ('HH:MM' or None) and optimFlex (quarters or None) for new
        runs. Nothing changes if one of them is refused."""
        template = self.privateScheduleInstance.getTemplate(processId)
        old = (template.name, template.deadline, template.optimFlex)
        try:
            if name is not UNSET:
                name = str(name or "").strip()
                self.checkUniqueName(name, template)
                template.rename(name)
            if deadline is not UNSET:
                template.setDeadline(None if deadline is None else timeUtils.timeToIndex(deadline))
            if optimFlex is not UNSET:
                template.setOptimFlex(optimFlex)
        except ValueError:
            template.name, template.deadline, template.optimFlex = old
            raise
        self.combinedScheduleInstance.clearPreview()
        return self.processInfo(template)

    def deleteProcess(self, processId: int):
        """Deletes a process from the list and its runs from the schedule."""
        private = self.privateScheduleInstance
        private.removeTemplate(private.getTemplate(processId))
        self.combinedScheduleInstance.clearPreview()

    def scheduleProcessAt(self, processId: int, startIndex: int) -> dict:
        """Puts a new run of a process into the schedule from startIndex on
        (each step at its first valid start, after the steps it waits for).
        Returns the run, see runInfo."""
        private = self.privateScheduleInstance
        group = private.placeTemplateAt(private.getTemplate(processId), startIndex)
        self.combinedScheduleInstance.clearPreview()
        return self.runInfo(group)

    def autoScheduleProcess(self, processId: int, date: str | datetime.date,
                            horizon: str | None = None) -> dict:
        """Puts a new run of a process where it costs the least (or, without
        prices, where the peak stays lowest), anywhere in the day. The rest
        of the schedule stays as it is. Returns {run, cost, earliest,
        saving}: earliest is where and at what cost it would have started
        as early as possible, saving how much less the whole day costs than
        with that start. cost, earliest["cost"] and saving are None without
        prices."""
        private, combined = self.privateScheduleInstance, self.combinedScheduleInstance
        # Earliest valid placement first: the optimiser moves it from there
        group = private.placeTemplateAt(private.getTemplate(processId), 0)
        try:
            earliest = self.runInfo(group, date, horizon)
            dayBefore = combined.getDaySummary(date, horizon)["totalCost"]
            prices = combined.getEnergyPrices(date)
            optimizer = optimize.optimize(
                private, self.areaScheduleInstance, self.companyInstance,
                energyPrices=None if prices is None else prices["total"],
                powerPrice=combined.getPowerPrice(date),
                movable=group.steps,
                flexOverride={id(step): ALL_DAY_FLEX for step in group.steps})
            proposed = optimizer.propose_schedule(date, horizon)
            for entry, new in zip(private.processTimeline, proposed.processTimeline):
                entry["startIndex"] = new["startIndex"]
            problem = private.groupStartProblem(group)
            if problem is not None:
                raise RuntimeError(f"The optimiser placed {group.name} wrongly: {problem}")
        except Exception:
            private.removeGroup(group)
            raise
        finally:
            combined.clearPreview()
        info = self.runInfo(group, date, horizon)
        dayAfter = combined.getDaySummary(date, horizon)["totalCost"]
        return {"run": info, "cost": info["cost"],
                "earliest": {"startTime": earliest["startTime"],
                             "endTime": earliest["endTime"],
                             "cost": earliest["cost"]},
                "saving": None if dayBefore is None else dayBefore - dayAfter}

    def removeRun(self, runId: int):
        """Takes a run out of the schedule. Its process stays in the list."""
        private = self.privateScheduleInstance
        private.removeGroup(private.getGroup(runId))
        self.combinedScheduleInstance.clearPreview()

    def shiftRun(self, runId: int, quarters: int) -> dict:
        """Moves every step of a run by quarters (+ is later)."""
        group = self.privateScheduleInstance.getGroup(runId)
        self.privateScheduleInstance.shiftGroup(group, quarters)
        self.combinedScheduleInstance.clearPreview()
        return self.runInfo(group)

    def editRun(self, runId: int, deadline=UNSET, optimFlex=UNSET) -> dict:
        """Changes a run's deadline ('HH:MM' or None) and max shift
        (quarters or None for the general one). Nothing changes if one of
        them is refused. A deadline the run already misses is allowed: it
        shows up as its problem."""
        group = self.privateScheduleInstance.getGroup(runId)
        old = (group.deadline, group.optimFlex)
        try:
            if deadline is not UNSET:
                group.setDeadline(None if deadline is None else timeUtils.timeToIndex(deadline))
            if optimFlex is not UNSET:
                group.setOptimFlex(optimFlex)
        except ValueError:
            group.setDeadline(old[0])
            group.setOptimFlex(old[1])
            raise
        self.combinedScheduleInstance.clearPreview()
        return self.runInfo(group)

    def setRunWaitsFor(self, runId: int, otherIds: list[int]) -> list[int]:
        """runId may only start once every run in otherIds is done.
        Returns the ids of runs pushed later to keep that order."""
        private = self.privateScheduleInstance
        group = private.getGroup(runId)
        moved = private.setGroupWaitsFor(group, [private.getGroup(i) for i in otherIds])
        self.combinedScheduleInstance.clearPreview()
        ids = []
        for step in moved:
            if step.group is not None and step.group.id not in ids:
                ids.append(step.group.id)
        return ids

    def processInfo(self, template: processGroup.processTemplate) -> dict:
        """A process in the list for the GUI.
        steps: machine, kW, quarters and after (indices of the earlier steps
            it waits for). deadline/optimFlex: what new runs start with.
        runs: ids of its runs in the schedule."""
        return {
            "id": template.id,
            "name": template.name,
            "steps": [{"machine": s["machine"].name, "kW": s["machine"].getKW(),
                       "quarters": s["quarters"], "after": list(after)}
                      for s, after in zip(template.steps, template.after)],
            "quarters": template.totalQuarters(),
            "minimumSpan": template.minimumSpan(),
            "kWh": template.getKWh(),
            "deadlineIndex": template.deadline,
            "deadline": (None if template.deadline is None
                         else timeUtils.indexToTime(template.deadline)),
            "optimFlex": template.optimFlex,
            "runs": [g.id for g in self.privateScheduleInstance.runsOf(template)],
        }

    def runInfo(self, group: processGroup.processGroup,
                date: str | datetime.date | None = None,
                horizon: str | None = None) -> dict:
        """A run in the schedule for the GUI.
        processId: its process in the list (None for addProcess runs).
        steps: machine, kW, quarters, after, blockId and times.
        startIndex/endIndex: from its first start to its last end.
        effectiveFlex: its own max shift or the general one.
        waitsFor: ids of the runs it waits for.
        cost: {energy, power, total} with a date that has prices, else None.
        problem: the first rule it breaks where it is now, or None."""
        private = self.privateScheduleInstance
        blockOf = {id(entry["process"]): i for i, entry in enumerate(private.processTimeline)}
        steps = []
        for step, after in zip(group.steps, group.after):
            start = private.getStart(step)
            end = start + step.getDurationQuarter()
            steps.append({"machine": step.machine.name, "kW": step.machine.getKW(),
                          "quarters": step.getDurationQuarter(), "after": list(after),
                          "blockId": blockOf.get(id(step)),
                          "startIndex": start, "endIndex": end,
                          "startTime": timeUtils.indexToTime(start),
                          "endTime": timeUtils.indexToTime(end)})
        start = min(s["startIndex"] for s in steps)
        end = max(s["endIndex"] for s in steps)
        cost = (self.combinedScheduleInstance.groupCost(group, date, horizon)
                if date is not None else None)
        return {
            "id": group.id,
            "processId": None if group.template is None else group.template.id,
            "name": group.name,
            "steps": steps,
            "startIndex": start,
            "endIndex": end,
            "startTime": timeUtils.indexToTime(start),
            "endTime": timeUtils.indexToTime(end),
            "quarters": group.totalQuarters(),
            "kWh": group.getKWh(),
            "deadlineIndex": group.deadline,
            "deadline": None if group.deadline is None else timeUtils.indexToTime(group.deadline),
            "optimFlex": group.optimFlex,
            "effectiveFlex": group.optimFlex if group.optimFlex is not None
                             else self.companyInstance.maxOptimFlex,
            "waitsFor": [g.id for g in group.waitsFor],
            "cost": cost,
            "problem": private.groupStartProblem(group),
        }

    # ------------------------- Area forecast ------------------------- #

    def loadAreaData(self):
        self.areaScheduleInstance.importJsonFiles()

    def loadAreaFile(self, filePath: str | Path):
        self.areaScheduleInstance.importJsonFile(filePath)

    # ----------------------------- Prices ---------------------------- #

    def loadPriceData(self) -> int:
        """Reads the spot price files of the data directory. Returns the
        number of days with prices (0 is fine: costs are then None)."""
        return self.priceScheduleInstance.importCsvFiles()

    def getTariff(self) -> dict:
        return self.tariffInstance.toDict()

    def getCurrency(self) -> str:
        return self.tariffInstance.currency

    def hasPrices(self, date: str | datetime.date) -> bool:
        return self.priceScheduleInstance.hasDay(date)

    def getPriceSource(self, date: str | datetime.date) -> dict | None:
        """Where the day's spot prices come from: {source, madeUp}, None
        without prices. madeUp is True for prices that are not real."""
        prices = self.priceScheduleInstance
        source = prices.getSource(date)
        return None if source is None else {"source": source, "madeUp": prices.isMadeUp(date)}

    def getPriceSourceRanges(self) -> list[dict]:
        """Runs of days with the same price source, see
        priceSchedule.getSourceRanges."""
        return self.priceScheduleInstance.getSourceRanges()

    def getAvailableHorizons(self) -> list[str]:
        return self.areaScheduleInstance.getHorizons()

    def getAvailableDates(self, horizon: str | None = None) -> list[str]:
        return self.areaScheduleInstance.getDates(horizon)

    def getAreaForecast(self, date: str | datetime.date,
                        horizon: str | None = None) -> list[float]:
        return self.areaScheduleInstance.getDay(date, horizon)

    # ------------------------- Combined view ------------------------- #

    def getCombinedProfile(self, date: str | datetime.date,
                           horizon: str | None = None) -> list[dict]:
        return self.combinedScheduleInstance.getCombinedProfile(date, horizon)

    def getCapacityViolations(self, date: str | datetime.date,
                              horizon: str | None = None) -> list[dict]:
        return self.combinedScheduleInstance.getCapacityViolations(date, horizon)

    def getDaySummary(self, date: str | datetime.date,
                      horizon: str | None = None) -> dict:
        return self.combinedScheduleInstance.getDaySummary(date, horizon)

    # --------------------------- Optimiser --------------------------- #
    # Optimising is done in two steps: previewOptimization() proposes new
    # starts without moving anything, acceptOptimization() applies them and
    # rejectOptimization() throws them away. The max shift is always counted
    # from the real schedule, so previewing again never moves further.

    def previewOptimization(self, date: str | datetime.date,
                            horizon: str | None = None) -> dict:
        """Proposes starts that lower the day's cost (energy and power fee)
        and then its peak power, see optimize.py. The schedule is not
        changed. Returns the proposal, see getOptimizationPreview()."""
        combined = self.combinedScheduleInstance
        prices = combined.getEnergyPrices(date)
        optimizer = optimize.optimize(self.privateScheduleInstance,
                                      self.areaScheduleInstance,
                                      self.companyInstance,
                                      energyPrices=None if prices is None else prices["total"],
                                      powerPrice=combined.getPowerPrice(date))
        proposed = optimizer.propose_schedule(date, horizon)
        self.combinedScheduleInstance.setPreview(proposed, date, horizon)
        return self.combinedScheduleInstance.getPreview(date, horizon)

    def getOptimizationPreview(self, date: str | datetime.date | None = None,
                               horizon: str | None = None) -> dict | None:
        """The proposal waiting to be accepted, or None. blocks are the
        processes that would move (at their proposed position, with
        fromStartIndex), before/after are day summaries and
        peakReductionKW = current peak - proposed peak."""
        return self.combinedScheduleInstance.getPreview(date, horizon)

    def acceptOptimization(self) -> dict:
        """Moves the processes to the proposed starts. Returns the proposal."""
        return self.combinedScheduleInstance.acceptPreview()

    def rejectOptimization(self):
        """Drops the proposal, the schedule stays as it is."""
        self.combinedScheduleInstance.clearPreview()

    def optimizeSchedule(self, date: str | datetime.date,
                         horizon: str | None = None) -> dict:
        """Proposes and accepts at once. Returns the proposal, including
        the day summary before and after."""
        self.previewOptimization(date, horizon)
        return self.acceptOptimization()

    def getOptimFlex(self) -> int:
        return self.companyInstance.maxOptimFlex

    def setOptimFlex(self, quarters: int):
        if quarters < 0:
            raise ValueError("Flex must be zero or more quarters")
        self.companyInstance.maxOptimFlex = int(quarters)

    # ---------------------------- Helpers ---------------------------- #

    @staticmethod
    def indexToTime(index: int) -> str:
        return timeUtils.indexToTime(index)

    @staticmethod
    def timeToIndex(time: str) -> int:
        return timeUtils.timeToIndex(time)
