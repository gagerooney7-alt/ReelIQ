from .base import CatalogProvider
from .pokemon import PokemonProvider

PROVIDERS: dict[str, CatalogProvider] = {p.key: p for p in (PokemonProvider(),)}
