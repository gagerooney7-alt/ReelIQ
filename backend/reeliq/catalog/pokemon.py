"""Pokemon catalog from the open PokemonTCG/pokemon-tcg-data repository.

The whole catalog arrives in one archive, so an import costs a single request.
"""
from __future__ import annotations

import io
import json
import tarfile
from collections.abc import AsyncIterator

import httpx

from .base import CatalogCard

ARCHIVE = "https://codeload.github.com/PokemonTCG/pokemon-tcg-data/tar.gz/refs/heads/master"


class PokemonProvider:
    key = "pokemontcg"

    async def cards(self, client: httpx.AsyncClient) -> AsyncIterator[CatalogCard]:
        response = await client.get(ARCHIVE, timeout=120, follow_redirects=True)
        response.raise_for_status()
        sets: dict[str, dict] = {}
        files: dict[str, list[dict]] = {}
        # Read members in memory; nothing from the archive is written to disk.
        with tarfile.open(fileobj=io.BytesIO(response.content), mode="r:gz") as tar:
            for member in tar:
                path = member.name.split("/", 1)[-1]
                if path == "sets/en.json":
                    sets = {s["id"]: s for s in json.load(tar.extractfile(member))}
                elif path.startswith("cards/en/") and path.endswith(".json"):
                    files[path[len("cards/en/"):-len(".json")]] = json.load(tar.extractfile(member))
        for set_id, cards in files.items():
            info = sets.get(set_id, {})
            for c in cards:
                yield CatalogCard(
                    source_id=c["id"], game="pokemon", name=c["name"],
                    set_name=info.get("name"), set_code=info.get("ptcgoCode") or set_id,
                    number=c.get("number"),
                    printed_total=str(info["printedTotal"]) if info.get("printedTotal") else None,
                    year=int(info["releaseDate"][:4]) if info.get("releaseDate") else None,
                    rarity=c.get("rarity"), image_url=c.get("images", {}).get("small"),
                    extra={"hp": c.get("hp"), "artist": c.get("artist")},
                )
