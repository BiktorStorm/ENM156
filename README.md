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

Costs and "Optimize day" use quarter-hour spot prices from the CSV files in
`testDataForOptim` (for each day the finest file wins).
`Prices_SE3_2023-01_15min_mock.csv` is mock quarter-hour data for January
2023, spread from the real daily SE3 mean, min and max. To make it again:

```
python3 testDataForOptim/make_mock_prices.py
```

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
