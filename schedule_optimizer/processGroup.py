import re

import process
import timeUtils

# Processes the user makes, and their runs in the schedule. #
#
# processTemplate: a process in the process list, e.g. "Line A". It is a
#     recipe: one or more machine steps (machine and quarters), what each
#     step waits for inside the process, a default deadline and max shift.
#     It can be put into the schedule as often as the user likes.
# processGroup: one run of a process in the schedule. Every run has its own
#     steps (process.process, one machine run each, what the schedule places
#     and the optimiser moves), its own deadline and max shift (copied from
#     the template, then changeable) and what it waits for among the other
#     runs. Taking a run out of the schedule deletes it; the template stays.
#
# after: what each step waits for inside the process, as indices of earlier
#     steps. after[i] == [] means step i may start with the run; after[2] ==
#     [0, 1] means step 3 starts when steps 1 and 2 are both done. Only
#     earlier steps can be named, so the steps can never wait in a circle.
#     Steps that do not wait for each other may run at the same time, but a
#     machine still runs one step at a time.
#
# deadline: quarter by which every step has to be finished, None for none.
# optimFlex: max shift for the optimiser, None for the company's general one
#     (company.maxOptimFlex).
# waitsFor: other runs that must be finished before this run may start. The
#     steps that wait for nothing inside the run wait for them.


def defaultName(machineName: str, existingNames: list[str]) -> str:
    """The machine's name and the next free number: 'Press 1', 'Press 2'..."""
    pattern = re.compile(rf"^{re.escape(machineName)} (\d+)$")
    numbers = [int(match.group(1)) for name in existingNames
               if (match := pattern.match(name))]
    return f"{machineName} {max(numbers, default=0) + 1}"


def chain(count: int) -> list[list[int]]:
    """after for steps that run one after the other in the given order."""
    return [[]] + [[i - 1] for i in range(1, count)]


def checkAfter(after: list[list[int]] | None, count: int) -> list[list[int]]:
    """A clean copy of after for count steps; None means no waiting at all."""
    if after is None:
        return [[] for _ in range(count)]
    if not isinstance(after, list) or len(after) != count:
        raise ValueError("Every step needs its list of steps it waits for")
    result = []
    for i, waits in enumerate(after):
        if not isinstance(waits, (list, tuple)):
            raise ValueError("Every step needs its list of steps it waits for")
        clean = set()
        for j in waits:
            if not isinstance(j, int) or isinstance(j, bool) or not 0 <= j < i:
                raise ValueError(f"Step {i + 1} can only wait for the steps before it")
            clean.add(j)
        result.append(sorted(clean))
    return result


def minimumSpan(quarters: list[int], machines: list, after: list[list[int]]) -> int:
    """The fewest quarters the steps can take: the longest chain of steps
    that wait for each other, or the busiest machine's steps, whichever is
    longer."""
    finish = []
    for i, q in enumerate(quarters):
        finish.append(q + max((finish[j] for j in after[i]), default=0))
    perMachine: dict[int, int] = {}
    for q, m in zip(quarters, machines):
        perMachine[id(m)] = perMachine.get(id(m), 0) + q
    return max(max(finish), max(perMachine.values()))


def checkDeadline(name: str, deadline: int | None, span: int):
    if deadline is None:
        return
    if (not isinstance(deadline, int) or isinstance(deadline, bool)
            or not 0 < deadline <= timeUtils.QUARTERS_PER_DAY):
        raise ValueError("The deadline must be between 00:15 and 24:00")
    if deadline < span:
        raise ValueError(
            f"{name} takes at least {span * timeUtils.MINUTES_PER_QUARTER} "
            f"min and cannot be finished by {timeUtils.indexToTime(deadline)}")


def checkFlex(quarters: int | None):
    if quarters is not None and (not isinstance(quarters, int) or isinstance(quarters, bool)
                                 or quarters < 0):
        raise ValueError("Max shift must be a whole number, 0 or more")


def cleanName(name: str) -> str:
    name = str(name or "").strip()
    if not name:
        raise ValueError("Give the process a name")
    return name


class processTemplate:
    def __init__(self, templateId: int, name: str, steps: list[tuple],
                 after: list[list[int]] | None = None, deadline: int | None = None,
                 optimFlex: int | None = None):
        """steps: (machine, quarters) pairs, machine a machine.machine."""
        if not steps:
            raise ValueError("A process needs at least one machine")
        for _, quarters in steps:
            if (not isinstance(quarters, int) or isinstance(quarters, bool)
                    or not 1 <= quarters <= timeUtils.QUARTERS_PER_DAY):
                raise ValueError(f"Quarters must be between 1 and {timeUtils.QUARTERS_PER_DAY}")
        self.id = templateId
        self.name = cleanName(name)
        self.steps: list[dict] = [{"machine": m, "quarters": q} for m, q in steps]
        self.after = checkAfter(after, len(self.steps))
        self.deadline: int | None = None
        self.optimFlex: int | None = None
        self.setDeadline(deadline)
        self.setOptimFlex(optimFlex)

    def __str__(self):
        return self.name

    def rename(self, name: str):
        self.name = cleanName(name)

    def totalQuarters(self) -> int:
        return sum(step["quarters"] for step in self.steps)

    def minimumSpan(self) -> int:
        return minimumSpan([s["quarters"] for s in self.steps],
                           [s["machine"] for s in self.steps], self.after)

    def getKWh(self) -> float:
        return sum(s["machine"].getKW() * s["quarters"] * timeUtils.HOURS_PER_QUARTER
                   for s in self.steps)

    def usesMachine(self, target) -> bool:
        return any(step["machine"] is target for step in self.steps)

    def setDeadline(self, deadline: int | None):
        """The deadline new runs start with."""
        checkDeadline(self.name, deadline, self.minimumSpan())
        self.deadline = deadline

    def setOptimFlex(self, quarters: int | None):
        """The max shift new runs start with, None for the general one."""
        checkFlex(quarters)
        self.optimFlex = quarters

    def makeSteps(self) -> list[process.process]:
        return [process.process(s["machine"], s["quarters"]) for s in self.steps]


class processGroup:
    def __init__(self, groupId: int, name: str, steps: list[process.process],
                 after: list[list[int]] | None = None, deadline: int | None = None,
                 optimFlex: int | None = None, template: processTemplate | None = None,
                 ordered: bool = False):
        """A run. Its name is its template's (also after a rename) or, for a
        run without template, name. ordered=True without after: the steps
        run one after the other."""
        if not steps:
            raise ValueError("A process needs at least one machine")
        if any(step.group is not None for step in steps):
            raise ValueError("A step can only belong to one process")
        self.id = groupId
        self.template = template
        self.ownName = cleanName(name if template is None else template.name)
        self.steps: list[process.process] = list(steps)
        if after is None and ordered:
            after = chain(len(self.steps))
        self.after = checkAfter(after, len(self.steps))
        self.waitsFor: list["processGroup"] = []
        self.deadline: int | None = None
        self.optimFlex: int | None = None
        self.setDeadline(deadline)
        self.setOptimFlex(optimFlex)
        for step in self.steps:
            step.group = self
        self.syncDependencies()

    @classmethod
    def fromTemplate(cls, groupId: int, template: processTemplate) -> "processGroup":
        return cls(groupId, template.name, template.makeSteps(), template.after,
                   template.deadline, template.optimFlex, template)

    @property
    def name(self) -> str:
        return self.template.name if self.template is not None else self.ownName

    def __str__(self):
        return self.name

    # --------------------------- Duration ---------------------------- #

    def totalQuarters(self) -> int:
        return sum(step.getDurationQuarter() for step in self.steps)

    def minimumSpan(self) -> int:
        return minimumSpan([s.getDurationQuarter() for s in self.steps],
                           [s.machine for s in self.steps], self.after)

    def getKWh(self) -> float:
        return sum(step.getKWh() for step in self.steps)

    # ------------------------ Deadline and flex ---------------------- #

    def setDeadline(self, deadline: int | None):
        """Every step has to be finished by deadline. Nothing changes if
        the run could never make it."""
        checkDeadline(self.name, deadline, self.minimumSpan())
        for step in self.steps:
            step.setDeadline(deadline)
        self.deadline = deadline

    def setOptimFlex(self, quarters: int | None):
        """The run's own max shift, None for the general one."""
        checkFlex(quarters)
        for step in self.steps:
            step.setOptimFlex(quarters)
        self.optimFlex = quarters

    # -------------------------- Dependencies ------------------------- #

    def waitsForGroup(self, other: "processGroup") -> bool:
        """True if this run has to wait for other, directly or through a
        chain of runs."""
        stack, seen = list(self.waitsFor), set()
        while stack:
            current = stack.pop()
            if current is other:
                return True
            if id(current) not in seen:
                seen.add(id(current))
                stack.extend(current.waitsFor)
        return False

    def checkWaitsFor(self, others: list["processGroup"]):
        for other in others:
            if other is self:
                raise ValueError("A process cannot wait for itself")
            if other.waitsForGroup(self):
                raise ValueError(f"{other.name} already waits for {self.name}, "
                                 "that would create a cycle")

    def syncDependencies(self):
        """Sets the steps' dependencies from after and waitsFor: a step
        waits for the steps it names in after, and steps that name none
        wait for every step of the runs in waitsFor."""
        external = [step for group in self.waitsFor for step in group.steps]
        for step, waits in zip(self.steps, self.after):
            step.dependencies = ([self.steps[j] for j in waits] if waits
                                 else list(external))
