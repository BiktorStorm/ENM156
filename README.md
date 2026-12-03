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

Stop it with Ctrl+C. The schedule is kept in memory while the server runs,
so it is gone after a restart. By default only this computer can open the
page; `--host 0.0.0.0` makes it reachable from the network.

As a desktop window (Tkinter): `python3 GUI.py` from the same folder.
