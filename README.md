# Daily Pulse


## Run locally

Requires Python 3.12+ and [uv](https://docs.astral.sh/uv/).

```bash
uv sync --extra dev
uv run uvicorn app.main:app --host 127.0.0.1 --port 8765
```

Open <http://localhost:8765>. The charts support 7-day and 30-day views.

## Connect Google Health

1. Follow [Google's setup guide](https://developers.google.com/health/setup) to enable the Google Health API and create an OAuth client for a **web application**. If your OAuth app is in testing, add your Google Account as a test user.
2. Add `http://localhost:8765/auth/google/callback` to the client's **Authorized redirect URIs**.
3. Configure these read-only scopes:
   - `https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly`
   - `https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly`
   - `https://www.googleapis.com/auth/googlehealth.sleep.readonly`
4. Copy `.env.example` to `.env` and fill in `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` from your OAuth client.
5. Run the app, open <http://localhost:8765>, and click **Connect Google Health**.

Your device data must sync to the Google Health account you connect. The `.env` file is ignored by Git and should stay on your machine. OAuth tokens are kept in memory, so you need to reconnect after restarting the server. This local prototype supports one connected account and one server process.

## Live heart rate

The **Live heart rate** card shows readings from a nearby watch or chest strap that supports the standard Bluetooth Heart Rate Profile. The Daily Pulse server connects to the device using [Bleak](https://bleak.readthedocs.io/), so you don't need Web Bluetooth or any browser flags. This works without Google Health and doesn't change your resting heart rate data.

1. Run the server on a computer with Bluetooth turned on. On Linux, this requires BlueZ. Disconnect the device from other apps and the computer's Bluetooth settings, because connected devices may not appear in a scan.
2. Start heart rate sharing on your device. For Fitbit Air, open Google Health, go to **Connections → Fitbit Air → Share heart rate**, and tap **Get started** if you see it. Keep the screen open.
3. Open <http://localhost:8765> on the same computer, click **Connect live HR**, and choose your device. Accept any prompts on your phone or computer.

The device stays connected if you reload or close the page, or switch between 7 and 30 days. Click **Disconnect** or stop the server to end the connection. If the connection drops, scan again; Daily Pulse doesn't reconnect automatically.

Click **Full screen** for a hospital-style monitor, and press **Esc** or click **Exit** to close it. The BPM, 60-second chart, and low, average and high values come from your device. The sweeping pulse is only an animation timed to your BPM. It isn't an ECG and can't show your heart rhythm. If readings stop, the monitor shows **NO SIGNAL**. It has no alarms. The pulse animation turns off if your device is set to reduce motion. The monitor asks the browser to keep the screen awake while it's open.

Readings from the last minute are kept in the server's memory and shown on the page. They aren't saved or sent to Google. The live heart rate API only accepts requests made on this computer through `localhost` or `127.0.0.1`, and blocks connection requests from other websites. Other programs on this computer could still access it. Don't put the app behind a proxy, which could make remote requests look local. Run only one server process. This feature isn't for medical use.

## API and checks

- `GET /api/summary?date=YYYY-MM-DD` — daily metrics.
- `GET /api/trends?days=7` — trend data (1–30 days).
- `GET /api/charts/steps.svg?days=7` — example server-rendered chart.
- `uv run pytest` — run the API and sample-data tests.
- `node --test tests/live_heart_rate.test.mjs` — run the live heart rate chart and monitor tests (requires Node.js 22.7+).
