from contextlib import asynccontextmanager
from datetime import date, datetime
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import urlencode
import secrets

import httpx
from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel

from .data import dashboard_data
from .charts import CHARTS, chart_svg
from .google_health import AUTHORIZE_URL, HealthAPIError, SCOPES, connection
from .live_heart_rate import LiveHeartRateBusy, UnknownDevice, live_heart_rate


ROOT = Path(__file__).resolve().parent
RIDE_PAGE = ROOT / "static" / "ride" / "index.html"
CALLBACK_URL = "http://localhost:8765/auth/google/callback"


@asynccontextmanager
async def lifespan(_: FastAPI):
    yield
    await live_heart_rate.stop()


app = FastAPI(title="Daily Pulse", version="0.1.0", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")
templates = Jinja2Templates(directory=ROOT / "templates")


def display_number(value: int | None) -> str:
    return f"{value:,}" if value is not None else "—"


def display_sleep(value: int | None) -> str:
    return f"{value // 60}h {value % 60:02d}m" if value is not None else "—"


def average(days: list[dict], key: str) -> str:
    values = [day[key] for day in days if day[key] is not None]
    return display_number(round(sum(values) / len(values)) if values else None)


@app.get("/", include_in_schema=False)
async def index(request: Request, days: int = Query(default=7, ge=1, le=30)) -> HTMLResponse:
    data = await get_data(days)
    visible_days = data["days"][-days:]
    today = visible_days[-1]
    live = data["source"] == "google_health"
    has_sleep = any(day["sleep_minutes"] is not None for day in visible_days)
    if live:
        synced = datetime.fromisoformat(data["last_synced"].replace("Z", "+00:00"))
        message = f"Connected to Google Health · Checked {synced:%b %-d, %Y at %-I:%M %p}."
        if not has_sleep:
            message += f" No sleep measurements returned for these {days} days."
    elif connection.configured:
        message = "You're viewing sample health data. Connect Google Health to see your data."
    else:
        message = "Sample data is shown. Add a local .env to enable connection."
    return templates.TemplateResponse(request, "index.html", {
        "days": days, "entries": visible_days, "today": today,
        "date_label": date.fromisoformat(today["date"]).strftime("%A, %B %-d, %Y"),
        "source_label": "Google Health" if live else "Demo data",
        "message": message, "configured": connection.configured,
        "connected": connection.connected, "live": live,
        "has_sleep": has_sleep,
        "heart_note": (f"Google Health daily resting estimate for {date.fromisoformat(today['date']):%b %-d}"
                       if live else "Daily resting heart rate"),
        "sleep_note": ("No sleep measurement for this wake-up day" if today["sleep_minutes"] is None
                       else "Attributed to wake-up day") if has_sleep else f"No sleep measurements in these {days} days",
        "steps_average": average(visible_days, "steps"),
        "heart_average": average(visible_days, "resting_heart_rate"),
        "steps_progress": min(100, (today["steps"] or 0) / 10000 * 100),
        "display_number": display_number, "display_sleep": display_sleep,
    })


@app.get("/api/summary")
async def summary(day: date | None = Query(default=None, alias="date")) -> dict:
    data = await get_data(30)
    selected = day or date.fromisoformat(data["as_of"])
    item = next((entry for entry in data["days"] if entry["date"] == selected.isoformat()), None)
    if item is None:
        raise HTTPException(status_code=404, detail="No data for this date")
    return {"source": data["source"], "timezone": data["timezone"], **item}


@app.get("/api/trends")
async def trends(days: int = Query(default=7, ge=1, le=30)) -> dict:
    data = await get_data(days)
    return {**data, "days": data["days"][-days:]}


@app.get("/api/charts/{metric}.svg")
async def chart(metric: str, days: int = Query(default=7, ge=1, le=30)) -> Response:
    if metric not in CHARTS:
        raise HTTPException(status_code=404, detail="Unknown chart")
    data = await get_data(days)
    return Response(chart_svg(metric, data["days"][-days:]), media_type="image/svg+xml",
                    headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


async def get_data(days: int) -> dict:
    if not connection.connected:
        return dashboard_data()
    try:
        return await connection.dashboard(days)
    except HealthAPIError as exc:
        raise HTTPException(status_code=502, detail=f"Google Health: {exc.reason}") from exc
    except httpx.RequestError as exc:
        raise HTTPException(status_code=502, detail="Could not reach Google Health") from exc


@app.get("/api/status")
async def status() -> dict:
    return {"configured": connection.configured, "connected": connection.connected, "storage": "memory_only"}


@app.get("/auth/google/start", include_in_schema=False)
async def auth_start(request: Request) -> RedirectResponse:
    if request.url.hostname != "localhost":
        return RedirectResponse("http://localhost:8765/auth/google/start")
    try:
        client = connection.credentials()
    except (RuntimeError, OSError, ValueError):
        raise HTTPException(status_code=503, detail="OAuth credentials are not configured")
    state = secrets.token_urlsafe(32)
    params = {
        "client_id": client["client_id"], "redirect_uri": CALLBACK_URL,
        "response_type": "code", "scope": " ".join(SCOPES),
        "access_type": "offline", "prompt": "consent", "state": state,
    }
    response = RedirectResponse(f"{AUTHORIZE_URL}?{urlencode(params)}")
    response.set_cookie("oauth_state", state, max_age=600, httponly=True, samesite="lax", path="/")
    return response


@app.get("/auth/google/callback", include_in_schema=False)
async def auth_callback(request: Request, code: str | None = None, state: str | None = None, error: str | None = None) -> RedirectResponse:
    stored = request.cookies.get("oauth_state")
    if not stored or not state or not secrets.compare_digest(stored, state):
        raise HTTPException(status_code=400, detail="OAuth state mismatch; start connection again")
    if error or not code:
        response = RedirectResponse("/?auth=denied")
    else:
        try:
            connection.save_tokens(await connection.exchange_code(code, CALLBACK_URL))
            await connection.api("GET", "/identity")
            response = RedirectResponse("/?auth=connected")
        except (HealthAPIError, httpx.RequestError, ValueError):
            connection.disconnect()
            response = RedirectResponse("/?auth=failed")
    response.delete_cookie("oauth_state", path="/")
    return response


@app.post("/auth/disconnect")
async def disconnect(request: Request) -> RedirectResponse:
    origin = request.headers.get("origin")
    if origin and origin not in {"http://localhost:8765", "http://127.0.0.1:8765"}:
        raise HTTPException(status_code=403, detail="Invalid origin")
    connection.disconnect()
    return RedirectResponse("/", status_code=303)


def require_local(request: Request) -> None:
    """Allow live heart rate only from this computer's own Daily Pulse page."""
    try:
        local_client = request.client is not None and ip_address(request.client.host).is_loopback
    except ValueError:
        local_client = False
    # Checking the Host header stops DNS rebinding; checking Origin stops cross-site requests.
    if not local_client or request.url.hostname not in {"localhost", "127.0.0.1"}:
        raise HTTPException(status_code=403, detail="Live heart rate is only available on this computer")
    origin = request.headers.get("origin")
    if (origin is None and request.method != "GET") or (
            origin is not None and origin != f"http://{request.headers.get('host')}"):
        raise HTTPException(status_code=403, detail="Invalid origin")


class LiveDevice(BaseModel):
    device_id: str


def live_response(status_code: int = 200) -> JSONResponse:
    return JSONResponse(live_heart_rate.snapshot(), status_code=status_code,
                        headers={"Cache-Control": "no-store"})


@app.get("/api/live-heart-rate", dependencies=[Depends(require_local)])
async def live_status() -> JSONResponse:
    return live_response()


@app.post("/api/live-heart-rate/scan", dependencies=[Depends(require_local)])
async def live_scan() -> JSONResponse:
    try:
        await live_heart_rate.scan()
    except LiveHeartRateBusy:
        raise HTTPException(status_code=409, detail="Already scanning or connected")
    return live_response(202)


@app.post("/api/live-heart-rate/connect", dependencies=[Depends(require_local)])
async def live_connect(device: LiveDevice) -> JSONResponse:
    try:
        await live_heart_rate.connect(device.device_id)
    except LiveHeartRateBusy:
        raise HTTPException(status_code=409, detail="Already scanning or connected")
    except UnknownDevice:
        raise HTTPException(status_code=404, detail="Device not found; scan again")
    return live_response(202)


@app.post("/api/live-heart-rate/stop", dependencies=[Depends(require_local)])
async def live_stop() -> JSONResponse:
    await live_heart_rate.stop()
    return live_response()


@app.get("/ride", include_in_schema=False)
async def ride() -> Response:
    if not RIDE_PAGE.is_file():
        return HTMLResponse(
            "<!doctype html><html lang=\"en\"><title>Ride not built</title><h1>The ride isn't built yet</h1>"
            "<p>In the <code>ride</code> folder, run <code>npm ci</code> and then "
            "<code>npm run build</code>. Then reload this page.</p>"
            "<p><a href=\"/\">Back to Daily Pulse</a></p></html>", status_code=503)
    # Always check for a new build, because the script names change each time.
    return FileResponse(RIDE_PAGE, media_type="text/html", headers={"Cache-Control": "no-cache"})


@app.get("/healthz")
async def healthz() -> dict:
    return {"status": "ok"}
