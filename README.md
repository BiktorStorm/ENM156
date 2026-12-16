# ENM156 – Factory electricity forecasting

## Setup

From the project folder:

```
python3 -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

## Running the schedule optimizer GUI

In a web browser, on a localhost port:

```
cd schedule_optimizer
python3 webGUI.py                # opens http://127.0.0.1:8000
python3 webGUI.py --port 8080    # another port
python3 webGUI.py --no-browser   # don't open a browser tab
```

Stop it with Ctrl+C. The page starts with a login: log in with a company,
or create one there. Every company has its own machines, processes and
schedule. The accounts (company names and salted password hashes, never the
passwords themselves) are saved in `~/.schedule_optimizer_accounts.json`;
`--accounts other.json` uses another file. The machines, processes and
schedule are kept in memory while the server runs, so they are gone after a
restart, and everyone has to log in again.

By default only this computer can open the page; `--host 0.0.0.0` makes it
reachable from the network. The page is plain HTTP, so passwords then cross
the network unencrypted: only do that on a network you trust.

As a desktop window (Tkinter): `python3 GUI.py` from the same folder. It
has no login, named processes or costs; new features go into the web GUI.

### Processes and runs

A process is a reusable recipe: one or more machine steps, where each step
can wait for earlier steps (steps that wait for nothing start together).
Drag a process onto the chart, or press its +, to add a run of it to the
schedule; + puts the run where the day costs the least. A process can run
any number of times. Remove a run with its − in the "In the schedule" table,
the − on the run in the chart, its right-click menu or the Delete key.

### Prices and costs

The GUI shows the days of the area forecast in `testDataForOptim`, every
day of 2026 and 2027: the top bar has today's date and the day on show
(click it for a month calendar). `area_forecast_2026-2027_mock.json` is a
mock forecast that follows a bell curve over the day (low at night, high at
midday, lower at weekends and on Swedish holidays), with horizons `48h` and
`2w`.

Costs and "Optimize day" use quarter-hour spot prices from the CSV files in
`testDataForOptim` (for each day the finest file wins):

- `Prices_SE3_2026_15min_elbruk-level.csv` (1 January to 14 December 2026):
  each month's level is the real SE3 monthly average spot price from
  [elbruk.se](https://www.elbruk.se/timpriser-se3-stockholm). The prices of
  the single days and quarters are estimated around it.
- `Prices_SE3_2026-12-15_to_2027-12-31_15min_FAKE.csv`: there are no real
  prices for these days yet, so they are **made up**. Their `source` column
  says `MADE-UP`, and the GUI marks them with "⚠ MADE-UP prices" on the cost
  card and a dashed line in the calendar.

To make the files again:

```
python3 testDataForOptim/make_mock_forecast.py
python3 testDataForOptim/make_mock_prices.py
```

A price file may have a `source` column; days whose source says "made up"
or "fake" are shown as made-up prices. `testDataForOptim/factories/` holds a
per-factory forecast (`make_mock_factory_forecast.py`) that the GUI does not
read yet.

The cost card shows what the day's energy and power use costs: the energy
(kWh at each quarter's price) and the power fee on the day's peak (kW). The
fixed monthly fee is not in its sum; click the card for the full breakdown.

On top of the spot price come the fees of a mock SE3 business tariff
(`MOCK_SE3_TARIFF` in `schedule_optimizer/tariff.py`, excl. VAT):

- **Energy (per kWh):** supplier markup, energy tax and the grid transfer fee
  (higher in high-load time, weekdays 06–22 from November to March).
- **Power (per kW):** the grid's monthly power fee on the highest 15-minute
  power. Each day carries its share of it.
- **Fixed:** a monthly grid fee.

`--tariff my_tariff.json` uses other fees: a JSON object with the same keys.

## Tests

```
cd schedule_optimizer
python3 -m unittest
```
