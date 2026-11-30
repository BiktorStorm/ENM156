# ENM156 – Factory electricity forecasting

## Setup

From the project folder:

```
python3 -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

## Building a standalone app

Build on each OS you want to ship (Mac builds a `.app`, Windows builds an `.exe`):

```
pip install pyinstaller
pyinstaller --noconfirm ScheduleOptimizer.spec
```

The result is in `dist/`. Zip `dist/ScheduleOptimizer.app` (Mac) or the `dist/ScheduleOptimizer` folder (Windows) and share it.
The app is unsigned: on Mac, users must right-click it and choose **Open** the first time; on Windows, click **More info → Run anyway**.
