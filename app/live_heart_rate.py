"""Live heart rate from a Bluetooth sensor. Readings are kept in memory for one minute only."""

import asyncio
import logging
import time
from collections import deque

from bleak import BleakClient, BleakScanner
from bleak.exc import BleakBluetoothNotAvailableError, BleakError


HEART_RATE_SERVICE = "0000180d-0000-1000-8000-00805f9b34fb"
HEART_RATE_MEASUREMENT = "00002a37-0000-1000-8000-00805f9b34fb"
WINDOW_SECONDS = 60
STALE_SECONDS = 10
SCAN_SECONDS = 8
CONNECT_SECONDS = 30

logger = logging.getLogger(__name__)


class LiveHeartRateBusy(Exception):
    """A scan or connection is already running."""


class UnknownDevice(Exception):
    """The requested device was not in the latest scan."""


def parse_heart_rate(data: bytes) -> tuple[int, bool | None] | None:
    """Return (bpm, skin contact). Contact is None if unsupported; None means malformed data."""
    if len(data) < 2:
        return None
    flags = data[0]
    if flags & 0x01:
        if len(data) < 3:
            return None
        bpm = int.from_bytes(data[1:3], "little")
    else:
        bpm = data[1]
    return bpm, bool(flags & 0x02) if flags & 0x04 else None


class LiveHeartRate:
    def __init__(self, scanner=BleakScanner, client=BleakClient, clock=time.monotonic) -> None:
        self._scanner = scanner
        self._client = client
        self._clock = clock
        self._devices: dict = {}
        self._task: asyncio.Task | None = None
        self._samples: deque[tuple[float, int]] = deque()
        self._last_update = 0.0
        self._problem: str | None = None
        self.state = "idle"
        self.message = "Not connected"
        self.device_name: str | None = None

    async def scan(self) -> None:
        """Find nearby heart rate sensors. Never connects to one."""
        if self.state != "idle":
            raise LiveHeartRateBusy
        self.state = "scanning"
        self.message = "Looking for heart rate devices…"
        self._devices = {}
        self._task = asyncio.create_task(self._scan())

    async def _scan(self) -> None:
        message = "Scan stopped"
        try:
            found = await self._scanner.discover(
                timeout=SCAN_SECONDS, return_adv=True, service_uuids=[HEART_RATE_SERVICE])
            # Some systems can return other devices too, so check each advertisement.
            self._devices = {
                device.address: device for device, adv in found.values()
                if HEART_RATE_SERVICE in (uuid.lower() for uuid in adv.service_uuids)
            }
            message = ("Choose your device" if self._devices else
                       "No devices found. Start heart rate sharing, and disconnect your device "
                       "from other apps and this computer's Bluetooth settings, then try again.")
        except BleakBluetoothNotAvailableError:
            message = "Bluetooth isn't available. Turn it on for this computer and try again."
        except Exception as exc:
            # Log only the error type: Bluetooth errors can include device addresses.
            logger.warning("Heart rate scan failed (%s)", type(exc).__name__)
            message = "Couldn't scan for devices. Check this computer's Bluetooth and try again."
        finally:
            self.state = "idle"
            self.message = message

    async def connect(self, device_id: str) -> None:
        """Start connecting to a device from the latest scan."""
        if self.state != "idle":
            raise LiveHeartRateBusy
        device = self._devices.get(device_id)
        if device is None:
            raise UnknownDevice
        self.state = "connecting"
        self.device_name = device.name or "your device"
        self.message = f"Connecting to {self.device_name}…"
        self._samples.clear()
        self._problem = None
        self._devices = {}
        self._task = asyncio.create_task(self._run(device))

    async def _run(self, device) -> None:
        dropped = asyncio.Event()
        message = "Not connected"
        try:
            async with self._client(device, disconnected_callback=lambda _: dropped.set(),
                                    timeout=CONNECT_SECONDS) as client:
                async with asyncio.timeout(CONNECT_SECONDS):
                    await client.start_notify(HEART_RATE_MEASUREMENT, self._on_reading)
                if not dropped.is_set():
                    if not self._last_update_in_session():
                        self._last_update = self._clock()
                    self.state = "connected"
                await dropped.wait()
            message = "Connection lost. Check that your device is nearby and sharing heart rate, then reconnect."
        except (BleakError, TimeoutError, OSError, EOFError) as exc:
            logger.warning("Heart rate connection failed (%s)", type(exc).__name__)
            message = ("Connection lost. Check your device, then reconnect." if self.state == "connected" else
                       "Couldn't connect. Check that your device is nearby and sharing heart rate, "
                       "and accept any prompt on your phone.")
        except Exception as exc:
            logger.error("Unexpected heart rate error (%s)", type(exc).__name__)
            message = "Something went wrong with the Bluetooth connection. Try again."
        finally:
            self.state = "idle"
            self.message = message
            self.device_name = None

    def _last_update_in_session(self) -> bool:
        return bool(self._samples) or self._problem is not None

    def _on_reading(self, _sender, data: bytearray) -> None:
        reading = parse_heart_rate(bytes(data))
        if reading is None:
            return
        bpm, contact = reading
        self._last_update = self._clock()
        if contact is False:
            self._problem = "Connected, but the sensor has no skin contact. Adjust your device."
        elif bpm == 0:
            self._problem = "Connected. Waiting for a valid reading."
        else:
            self._problem = None
            self._samples.append((self._last_update, bpm))
        self._prune()

    def _prune(self) -> None:
        cutoff = self._clock() - WINDOW_SECONDS
        while self._samples and self._samples[0][0] < cutoff:
            self._samples.popleft()

    async def stop(self) -> None:
        """Stop scanning, cancel a connection attempt or disconnect, and clear the readings."""
        task = self._task
        if task and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if self._task is task:
            self._task = None
            self._devices = {}
            self._samples.clear()
            self._problem = None
            self.state = "idle"
            self.message = "Not connected"
            self.device_name = None

    def snapshot(self) -> dict:
        self._prune()
        now = self._clock()
        bpm = None
        message = self.message
        if self.state == "connected":
            if now - self._last_update > STALE_SECONDS:
                message = ("Connected, but no recent readings. Check that your device is still "
                           "sharing heart rate.")
            elif self._problem:
                message = self._problem
            elif self._samples:
                bpm = self._samples[-1][1]
                message = f"Live from {self.device_name}"
            else:
                message = "Connected. Waiting for the first reading…"
        return {
            "state": self.state,
            "message": message,
            "bpm": bpm,
            "devices": [{"id": key, "name": device.name or "Unnamed device"}
                        for key, device in self._devices.items()] if self.state == "idle" else [],
            "samples": [{"age": round(now - at, 2), "bpm": value} for at, value in self._samples],
        }


live_heart_rate = LiveHeartRate()
