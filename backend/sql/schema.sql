-- CompHound schema. Idempotent: safe to run on every start.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS cards (
    id            BIGSERIAL PRIMARY KEY,
    source        TEXT NOT NULL,              -- catalog provider key
    source_id     TEXT NOT NULL,
    game          TEXT NOT NULL,              -- pokemon, mtg, yugioh, sports, ...
    name          TEXT NOT NULL,
    set_name      TEXT,
    set_code      TEXT,
    number        TEXT,                       -- collector number as printed
    printed_total TEXT,
    year          INT,
    rarity        TEXT,
    image_url     TEXT,
    extra         JSONB NOT NULL DEFAULT '{}',
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    price_checked_at TIMESTAMPTZ,             -- last time published prices were looked up
    UNIQUE (source, source_id)
);
CREATE INDEX IF NOT EXISTS cards_name_trgm ON cards USING gin (lower(name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS cards_number ON cards (number, printed_total);

-- One card can have several reference embeddings (art variants, user-confirmed scans).
CREATE TABLE IF NOT EXISTS card_embeddings (
    id        BIGSERIAL PRIMARY KEY,
    card_id   BIGINT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    model     TEXT NOT NULL,
    raw       VECTOR(1024) NOT NULL,      -- stock model output, kept so the projection can be relearned
    embedding VECTOR(512) NOT NULL,       -- camera-robust projection used for search
    UNIQUE (card_id, model)
);
CREATE INDEX IF NOT EXISTS card_embeddings_hnsw
    ON card_embeddings USING hnsw (embedding vector_cosine_ops);

-- Prices published by a marketplace or catalog. Never produced by our own model.
CREATE TABLE IF NOT EXISTS reference_prices (
    card_id    BIGINT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    source     TEXT NOT NULL,
    variant    TEXT NOT NULL DEFAULT 'normal',
    grade      TEXT NOT NULL DEFAULT '',   -- '' is ungraded; "PSA 10", or "9" for a price covering every service
    currency   TEXT NOT NULL DEFAULT 'USD',
    market     NUMERIC(12,2),
    low        NUMERIC(12,2),
    as_of      TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (card_id, source, variant)
);

-- Observed marketplace listings: the training data for the sell-through model.
CREATE TABLE IF NOT EXISTS listings (
    source        TEXT NOT NULL,
    listing_id    TEXT NOT NULL,
    card_id       BIGINT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    price         NUMERIC(12,2) NOT NULL,     -- item price plus shipping
    currency      TEXT NOT NULL DEFAULT 'USD',
    condition     TEXT,
    grade         TEXT NOT NULL DEFAULT '',   -- '' is ungraded, otherwise "PSA 10", "CGC 10 Pristine", ...
    listed_at     TIMESTAMPTZ NOT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL,
    last_seen_at  TIMESTAMPTZ NOT NULL,
    ended_at      TIMESTAMPTZ,
    outcome       TEXT NOT NULL DEFAULT 'active'
                  CHECK (outcome IN ('active', 'sold', 'unsold', 'unknown')),
    PRIMARY KEY (source, listing_id)
);
CREATE INDEX IF NOT EXISTS listings_card ON listings (card_id, outcome, ended_at);

-- Cards people have scanned recently; the listing tracker follows these. Each grade is its own market.
CREATE TABLE IF NOT EXISTS watched_cards (
    card_id      BIGINT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    grade        TEXT NOT NULL DEFAULT '',
    last_scanned TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (card_id, grade)
);

-- Which price guide product each card is, so all its grades come from one lookup.
CREATE TABLE IF NOT EXISTS guide_products (
    card_id    BIGINT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
    product_id TEXT,                        -- NULL when the guide has no certain match
    checked_at TIMESTAMPTZ NOT NULL
);

-- Databases made before graded cards were supported. Skipped, without locking, once done.
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'watched_cards' AND column_name = 'grade') THEN
        ALTER TABLE reference_prices ADD COLUMN IF NOT EXISTS grade TEXT NOT NULL DEFAULT '';
        ALTER TABLE listings ADD COLUMN IF NOT EXISTS grade TEXT NOT NULL DEFAULT '';
        ALTER TABLE watched_cards ADD COLUMN grade TEXT NOT NULL DEFAULT '', DROP CONSTRAINT watched_cards_pkey,
            ADD PRIMARY KEY (card_id, grade);
    END IF;
END $$;

-- Marketplace accounts people have linked. The token is encrypted; the browser holds the only copy of its session id.
CREATE TABLE IF NOT EXISTS linked_accounts (
    session_hash TEXT NOT NULL,
    site         TEXT NOT NULL,
    user_name    TEXT NOT NULL,
    token        BYTEA NOT NULL,
    linked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (session_hash, site)
);

CREATE TABLE IF NOT EXISTS model_fits (
    id         BIGSERIAL PRIMARY KEY,
    fitted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    params     JSONB NOT NULL,
    metrics    JSONB NOT NULL,
    accepted   BOOLEAN NOT NULL
);
