from pathlib import Path

import psycopg
from psycopg.types.json import Jsonb

from .catalog.base import CatalogCard

SCHEMA = Path(__file__).resolve().parent.parent / "sql" / "schema.sql"


def migrate(conn: psycopg.Connection) -> None:
    conn.execute(SCHEMA.read_text())
    conn.commit()


def upsert_cards(conn: psycopg.Connection, source: str, cards: list[CatalogCard]) -> None:
    with conn.cursor() as cur:
        cur.executemany(
            """INSERT INTO cards (source, source_id, game, name, set_name, set_code, number,
                                  printed_total, year, rarity, image_url, extra)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
               ON CONFLICT (source, source_id) DO UPDATE SET
                 name=EXCLUDED.name, set_name=EXCLUDED.set_name, set_code=EXCLUDED.set_code,
                 number=EXCLUDED.number, printed_total=EXCLUDED.printed_total, year=EXCLUDED.year,
                 rarity=EXCLUDED.rarity, image_url=EXCLUDED.image_url, extra=EXCLUDED.extra,
                 updated_at=now()""",
            [(source, c.source_id, c.game, c.name, c.set_name, c.set_code, c.number, c.printed_total,
              c.year, c.rarity, c.image_url, Jsonb(c.extra)) for c in cards],
        )
        prices = [(p.source, p.variant, p.currency, p.market, p.low, p.as_of, source, c.source_id)
                  for c in cards for p in c.prices]
        if prices:
            cur.executemany(
                """INSERT INTO reference_prices (card_id, source, variant, currency, market, low, as_of)
                   SELECT id, %s, %s, %s, %s, %s, %s FROM cards WHERE source=%s AND source_id=%s
                   ON CONFLICT (card_id, source, variant) DO UPDATE SET
                     market=EXCLUDED.market, low=EXCLUDED.low, as_of=EXCLUDED.as_of""",
                prices,
            )
    conn.commit()
