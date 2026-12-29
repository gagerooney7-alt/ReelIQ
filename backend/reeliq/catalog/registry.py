from .base import CatalogProvider
from .pokemon import PokemonProvider
from .scryfall import ScryfallProvider
from .yugioh import YugiohProvider

PROVIDERS: dict[str, CatalogProvider] = {
    p.key: p for p in (PokemonProvider(), YugiohProvider(), ScryfallProvider())
}
