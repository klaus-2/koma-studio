from __future__ import annotations

import re
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Final, Literal

MAX_KEYS_PER_PROVIDER: Final[int] = 30
COOLDOWN_MARGIN_SECONDS: Final[float] = 1.5
_RETRY_IN_RE: Final[re.Pattern[str]] = re.compile(
    r"retry\s+in\s+(\d+(?:\.\d+)?)\s*s", re.IGNORECASE
)

type PoolMode = Literal["failover", "round_robin"]


def redact_api_key(key: str) -> str:
    cleaned = key.strip()
    if len(cleaned) <= 8:
        return "***"
    return f"{cleaned[:4]}...{cleaned[-4:]}"


def redact_secrets_in_text(text: str, secrets: Sequence[str]) -> str:
    out = text
    for secret in secrets:
        s = secret.strip()
        if len(s) >= 6 and s in out:
            out = out.replace(s, redact_api_key(s))
    return out


def parse_retry_after_seconds(
    *,
    headers: Mapping[str, str] | None = None,
    error_body: str = "",
    default_seconds: float = 30.0,
) -> float:
    if headers:
        for k, v in headers.items():
            if k.lower() == "retry-after":
                try:
                    return max(0.0, float(v.strip())) + COOLDOWN_MARGIN_SECONDS
                except ValueError:
                    pass
    if error_body:
        match = _RETRY_IN_RE.search(error_body)
        if match:
            try:
                return max(0.0, float(match.group(1))) + COOLDOWN_MARGIN_SECONDS
            except ValueError:
                pass
    return max(0.0, default_seconds) + COOLDOWN_MARGIN_SECONDS


@dataclass
class _KeySlot:
    key: str
    cooldown_until: float = 0.0
    error_count: int = 0
    success_count: int = 0


@dataclass
class _ProviderPool:
    mode: PoolMode = "failover"
    slots: list[_KeySlot] = field(default_factory=list)
    cursor: int = 0


class ApiKeyPool:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pools: dict[str, _ProviderPool] = {}

    def configure_provider(
        self,
        provider: str,
        keys: Sequence[str],
        *,
        mode: PoolMode = "failover",
    ) -> int:
        deduped: list[str] = []
        seen: set[str] = set()
        for raw in keys:
            cleaned = raw.strip()
            if not cleaned or cleaned in seen:
                continue
            seen.add(cleaned)
            deduped.append(cleaned)
            if len(deduped) >= MAX_KEYS_PER_PROVIDER:
                break
        with self._lock:
            self._pools[provider] = _ProviderPool(
                mode=mode,
                slots=[_KeySlot(key=k) for k in deduped],
                cursor=0,
            )
        return len(deduped)

    def acquire(self, provider: str, *, now: float | None = None) -> str | None:
        ts = time.monotonic() if now is None else now
        with self._lock:
            pool = self._pools.get(provider)
            if pool is None or not pool.slots:
                return None
            n = len(pool.slots)
            if pool.mode == "round_robin":
                for offset in range(n):
                    idx = (pool.cursor + offset) % n
                    slot = pool.slots[idx]
                    if slot.cooldown_until <= ts:
                        pool.cursor = (idx + 1) % n
                        return slot.key
                return None
            for slot in pool.slots:
                if slot.cooldown_until <= ts:
                    return slot.key
            return None

    def report_error(
        self,
        provider: str,
        key: str,
        *,
        status_code: int,
        headers: Mapping[str, str] | None = None,
        error_body: str = "",
        now: float | None = None,
    ) -> float:
        if status_code not in {400, 402, 429}:
            return 0.0
        ts = time.monotonic() if now is None else now
        cooldown = parse_retry_after_seconds(headers=headers, error_body=error_body)
        with self._lock:
            pool = self._pools.get(provider)
            if pool is None:
                return 0.0
            for slot in pool.slots:
                if slot.key == key:
                    slot.cooldown_until = ts + cooldown
                    slot.error_count += 1
                    break
        return cooldown

    def report_success(self, provider: str, key: str) -> None:
        with self._lock:
            pool = self._pools.get(provider)
            if pool is None:
                return
            for slot in pool.slots:
                if slot.key == key:
                    slot.cooldown_until = 0.0
                    slot.success_count += 1
                    break

    def status_snapshot(
        self, provider: str, *, now: float | None = None
    ) -> list[dict[str, object]]:
        ts = time.monotonic() if now is None else now
        with self._lock:
            pool = self._pools.get(provider)
            if pool is None:
                return []
            return [
                {
                    "redacted": redact_api_key(slot.key),
                    "in_cooldown": slot.cooldown_until > ts,
                    "cooldown_remaining_s": round(max(0.0, slot.cooldown_until - ts), 1),
                    "error_count": slot.error_count,
                    "success_count": slot.success_count,
                }
                for idx, slot in enumerate(pool.slots)
            ]
