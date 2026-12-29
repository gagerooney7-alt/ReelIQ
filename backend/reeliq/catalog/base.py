"""Catalog provider interface. Add a game by writing one provider and registering it."""
from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import datetime
from typing import Protocol

import httpx


@dataclass
class ReferencePrice:
    source: str
    variant: str
    market: float | None
    low: float | None
    as_of: datetime
    currency: str = "USD"


@dataclass
class CatalogCard:
    source_id: str
    game: str
    name: str
    set_name: str | None = None
    set_code: str | None = None
    number: str | None = None
    printed_total: str | None = None
    year: int | None = None
    rarity: str | None = None
    image_url: str | None = None
    extra: dict = field(default_factory=dict)
    prices: list[ReferencePrice] = field(default_factory=list)


class CatalogProvider(Protocol):
    key: str

    def cards(self, client: httpx.AsyncClient) -> AsyncIterator[CatalogCard]: ...
