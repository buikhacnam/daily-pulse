import asyncio
from types import SimpleNamespace

import httpx
import pytest
from bleak.exc import BleakError

from app import main
from app.live_heart_rate import (
    HEART_RATE_MEASUREMENT, HEART_RATE_SERVICE, LiveHeartRate, LiveHeartRateBusy,
    UnknownDevice, parse_heart_rate,
)

LOCAL = "http://localhost:8765"
STRAP = SimpleNamespace(address="strap", name="Test Strap")
OTHER = SimpleNamespace(address="other", name="Headphones")


class FakeScanner:
    @staticmethod
    async def discover(**kwargs):
        assert kwargs["service_uuids"] == [HEART_RATE_SERVICE]
        return {
            "strap": (STRAP, SimpleNamespace(service_uuids=[HEART_RATE_SERVICE])),
            "other": (OTHER, SimpleNamespace(service_uuids=[])),
        }


class FakeClient:
    """Stands in for BleakClient and records the latest connection."""
    last = None
    hang = fail = False

    def __init__(self, device, disconnected_callback, timeout):
        self.device, self.drop, self.closed = device, lambda: disconnected_callback(self), False
        type(self).last = self

    async def __aenter__(self):
        if self.hang:
            await asyncio.Event().wait()
        if self.fail:
            raise BleakError("failed")
        return self

    async def __aexit__(self, *_):
        self.closed = True

    async def start_notify(self, uuid, callback):
        assert uuid == HEART_RATE_MEASUREMENT
        self.send = lambda *data: callback(None, bytearray(data))


def make(**attributes):
    now = [100.0]
    client = type("Client", (FakeClient,), attributes)
    return LiveHeartRate(FakeScanner, client, lambda: now[0]), client, now


async def settle():
    for _ in range(10):
        await asyncio.sleep(0)


async def connect(live):
    await live.scan()
    await settle()
    await live.connect("strap")
    await settle()


@pytest.mark.parametrize(("data", "expected"), [
    (b"\x00\x48", (72, None)),
    (b"\x01\x2c\x01", (300, None)),
    (b"\x18\x40\x10\x00\x00\x04", (64, None)),
    (b"\x02\x48", (72, None)),
    (b"\x04\x48", (72, False)),
    (b"\x06\x48", (72, True)),
    (b"", None), (b"\x00", None), (b"\x01\x48", None),
])
def test_parse_heart_rate(data, expected):
    assert parse_heart_rate(data) == expected


def test_scan_lists_only_heart_rate_devices_and_does_not_connect():
    async def run():
        live, client, _ = make()
        await live.scan()
        assert live.snapshot()["state"] == "scanning"
        with pytest.raises(LiveHeartRateBusy):
            await live.scan()
        await settle()
        assert live.snapshot()["devices"] == [{"id": "strap", "name": "Test Strap"}]
        assert client.last is None
        with pytest.raises(UnknownDevice):
            await live.connect("other")
    asyncio.run(run())


def test_readings_contact_staleness_and_window():
    async def run():
        live, client, now = make()
        await connect(live)
        assert live.snapshot()["state"] == "connected"
        assert live.snapshot()["bpm"] is None
        client.last.send(0, 72)
        data = live.snapshot()
        assert (data["bpm"], data["message"]) == (72, "Live from Test Strap")
        client.last.send(4, 80)
        assert live.snapshot()["bpm"] is None
        assert "skin contact" in live.snapshot()["message"]
        client.last.send(0, 0)
        assert "valid reading" in live.snapshot()["message"]
        client.last.send(6, 75)
        assert [sample["bpm"] for sample in live.snapshot()["samples"]] == [72, 75]
        now[0] += 11
        assert live.snapshot()["bpm"] is None
        assert "no recent readings" in live.snapshot()["message"]
        now[0] += 60
        assert live.snapshot()["samples"] == []
        await live.stop()
    asyncio.run(run())


def test_drop_allows_rescan_and_stop_disconnects_and_clears():
    async def run():
        live, client, _ = make()
        await connect(live)
        client.last.send(0, 72)
        client.last.drop()
        await settle()
        data = live.snapshot()
        assert (data["state"], data["bpm"]) == ("idle", None)
        assert "Connection lost" in data["message"]
        assert client.last.closed
        await connect(live)
        assert live.snapshot()["samples"] == []
        client.last.send(0, 74)
        await live.stop()
        assert client.last.closed
        data = live.snapshot()
        assert (data["state"], data["message"], data["samples"]) == ("idle", "Not connected", [])
    asyncio.run(run())


def test_failed_and_cancelled_connections_return_to_idle():
    async def run():
        live, _, _ = make(fail=True)
        await connect(live)
        assert live.snapshot()["state"] == "idle"
        assert "Couldn't connect" in live.snapshot()["message"]
        live, _, _ = make(hang=True)
        await connect(live)
        assert live.snapshot()["state"] == "connecting"
        await live.stop()
        assert live.snapshot()["state"] == "idle"
        await live.scan()
        await live.stop()
        assert live.snapshot()["state"] == "idle"
    asyncio.run(run())


def call(method, path="", base=LOCAL, client=("127.0.0.1", 5000), **kwargs):
    async def run():
        transport = httpx.ASGITransport(app=main.app, client=client)
        async with httpx.AsyncClient(transport=transport, base_url=base) as http:
            response = await http.request(method, f"/api/live-heart-rate{path}", **kwargs)
            await settle()
            return response
    return asyncio.run(run())


def test_api_is_limited_to_this_computer_and_this_site(monkeypatch):
    monkeypatch.setattr(main, "live_heart_rate", make()[0])
    ok = call("GET")
    assert ok.status_code == 200
    assert ok.headers["cache-control"] == "no-store"
    assert call("GET", base="http://127.0.0.1:8765").status_code == 200
    assert call("GET", base="http://evil.example:8765").status_code == 403
    assert call("GET", client=("192.168.1.20", 5000)).status_code == 403
    assert call("GET", headers={"Origin": "http://evil.example"}).status_code == 403
    for path in ("/scan", "/connect", "/stop"):
        for headers in ({}, {"Origin": "http://evil.example"}, {"Origin": "null"},
                        {"Origin": "http://localhost:3000"}):
            response = call("POST", path, headers=headers, json={"device_id": "strap"})
            assert response.status_code == 403


def test_api_scan_connect_errors_and_stop(monkeypatch):
    monkeypatch.setattr(main, "live_heart_rate", make()[0])
    headers = {"Origin": LOCAL}
    assert call("POST", "/connect", headers=headers, json={"device_id": "strap"}).status_code == 404
    assert call("POST", "/scan", headers=headers).status_code == 202
    assert call("GET").json()["devices"] == [{"id": "strap", "name": "Test Strap"}]
    main.live_heart_rate.state = "connected"
    assert call("POST", "/scan", headers=headers).status_code == 409
    main.live_heart_rate.state = "idle"
    assert call("POST", "/stop", headers=headers).json()["state"] == "idle"
