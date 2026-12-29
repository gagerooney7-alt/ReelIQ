# CompHound

Point a phone at a table or binder of trading cards. CompHound boxes every card in the live
camera view and shows two things on each: what it sells for, and the chance it sells within 7 days.
Graded cards are marked with their grade and priced for that grade. The Selling tab helps you list a
card at a realistic price and follow it until it sells.

The code, settings and database still use the project's first name, `reeliq`.

## How it works

| Step | Where | How |
|---|---|---|
| Find cards | Phone | OpenCV edge and quadrilateral detection in a Web Worker, on every analysed frame |
| Follow cards | Phone | Motion-predicted tracking, so each result stays on its card as the camera moves |
| Pick frames | Phone | Sends only sharp, new views of cards not yet identified; unchanged frames are skipped |
| Identify | Server | Text recognition plus artwork matching (pgvector), combined into one probability |
| Read grades | Server | Reads the label of a graded card's case, then identifies the card inside |
| Price | Server | Median of recent sales, or else a published market price less than 30 days old |
| 7-day chance | Server | Survival model fitted to observed listings |

The app is a web app you can add to the home screen, so one build covers iPhone and Android.
The detector, tracker and server API can be reused if you later want a native Swift app.

## Run it

```sh
docker compose up --build -d
docker compose exec app python -m reeliq.ingest                      # card catalogs (Magic takes ~10 min)
docker compose exec app python -m reeliq.index --source pokemontcg   # artwork index (~10 min, resumable)
```

Open http://localhost:8000. Phones only allow camera access over HTTPS, so to scan from a
phone, point a domain at the machine and run `DOMAIN=cards.example.com docker compose --profile https up -d`.

Without Docker you need Postgres 16 with pgvector, Python 3.12+ and Node 22:

```sh
cd backend && pip install -e . && uvicorn reeliq.api:app --port 8000
cd web && npm install && npm run dev
```

### Keep it current

| Job | How often | Command |
|---|---|---|
| Catalogs, Magic and Yu-Gi-Oh! prices | Daily | `python -m reeliq.ingest` |
| Track eBay listings | Every 6 hours | `python -m reeliq.market.ebay` |
| Refit the 7-day model | Weekly | `python -m reeliq.market.train` |

### Without a server

`npm run build:solo` makes a version that does everything on the phone, as plain files in `web/dist-solo`
that any static HTTPS host can serve. It knows Pokémon only, its prices are a snapshot whose date the app
shows, and it has no graded prices, 7-day chance or eBay account. It can also scan a photo.

```sh
cd backend && pip install -e .[ondevice] && python -m reeliq.ondevice --prices   # about 10 minutes, needs the artwork index
cd web && npm run build:solo
```

`web/src/local/` holds its TypeScript copy of the server's recognition. On the same 144 damaged pictures it named
89 of 120 cards and the server 86, both read all 24 graded pictures, and neither gave a wrong answer. The first visit
downloads about 50 MB, which the browser then keeps.

## Where the numbers come from

**Price.** With at least three tracked sales in 90 days, the price is their recency-weighted median.
Otherwise it is a published market price: TCGplayer via TCGdex (Pokémon), Scryfall (Magic) or
YGOPRODeck (Yu-Gi-Oh!). With neither, it shows N/A. Asking prices are never presented as a selling price.

**7-day chance.** Always a model prediction, never a marketplace statistic. It is a Weibull survival
model with a liquidity effect per card, using price against market, price level and competing supply.
It shows N/A unless:

- a model has been fitted on at least 200 listings, 40 sales and 10 cards,
- that model beat the base rate on listings newer than its training data, and
- the card itself has at least 5 tracked listings and 2 sales, with a reasonably narrow estimate.

**A new install therefore shows N/A for the 7-day chance.** eBay's completed-sales API is limited to
approved partners, so CompHound measures time-to-sale itself by watching listings for scanned cards. Set
`REELIQ_EBAY_CLIENT_ID` and `REELIQ_EBAY_CLIENT_SECRET` (free at developer.ebay.com), run the tracker
on schedule, and expect several weeks before the first model passes validation.

## Graded cards

Labels from PSA, BGS/BVG, CGC/CSG, SGC, TAG, ACE, HGA and GMA are read, including half grades, special
tiers such as Pristine and Black Label, and PSA qualifiers. Each grade is priced as its own market. If a
card is in a case but the label can't be read, it is marked as graded and gets **no price**, because the
ungraded price could be far off.

**A new install shows N/A for graded prices**, because the free price sources only cover ungraded cards.
They appear from either of these:

- `REELIQ_PRICECHARTING_TOKEN`: a paid PriceCharting / SportsCardsPro API subscription. It also lets
  graded sports cards be identified from their label.
- The eBay tracker, once it has seen enough sales of that card in that grade.

## Selling

| Site | How it works |
|---|---|
| eBay | Link your account, then post, reprice, end and track listings from the app |
| TCGplayer, Whatnot, Mercari, Facebook Marketplace, trades | The app writes the listing for you to paste, then you track it in the Selling tab |

To turn on eBay linking, create an app at developer.ebay.com, add a redirect (eBay calls it a RuName) whose
accept URL is `https://YOUR-DOMAIN/v1/ebay/callback`, and set:

| Setting | Value |
|---|---|
| `REELIQ_EBAY_CLIENT_ID`, `REELIQ_EBAY_CLIENT_SECRET` | From your eBay app |
| `REELIQ_EBAY_REDIRECT_NAME` | The RuName |
| `REELIQ_SECRET_KEY` | Long random text, for example from `openssl rand -hex 32`. Changing it unlinks everyone |

To practice first, set `REELIQ_EBAY_API_URL=https://api.sandbox.ebay.com` and
`REELIQ_EBAY_AUTH_URL=https://auth.sandbox.ebay.com` with sandbox keys.

- **Nothing is posted without a final check** by the seller, using their own photos.
- **Suggested prices** are the 20th, 50th and 80th percentile of tracked sales, or a single published price.
  With neither, the seller types their own.
- **What you keep** uses each site's standard fees as of December 2026, in `web/src/app/sites.ts`. Accounts differ.
- **Where data lives:** eBay sign-ins are encrypted in the database. Saved cards, purchase prices and
  pasted listings stay in the browser, so clearing its data removes them.
- Only the first 200 listings of each kind are read from eBay.

## Coverage

| Game | Catalog | Prices | Artwork matching |
|---|---|---|---|
| Pokémon | Yes | Yes, daily | Yes |
| Magic | Yes | Yes, daily | Run `python -m reeliq.index --source scryfall` |
| Yu-Gi-Oh! | Yes | Yes, daily | Run `python -m reeliq.index --source ygoprodeck` |
| Sports, One Piece, Lorcana, Dragon Ball, others | Not yet | Not yet | Not yet |

To add a game, write a provider with a `cards()` method in `backend/reeliq/catalog/` and list it in
`registry.py`. Sports cards have no open catalog; they need a licensed one.

## Accuracy so far

Single-frame results on 160 Pokémon cards against an index of 19,731, using catalog scans damaged
to look like camera crops (tilt, glare, blur, noise). Half of these cards were used to fit the final
evidence weights; none were used to train the artwork matcher.

| Card height in frame | Right | Wrong | No answer yet |
|---|---|---|---|
| 600 px | 89% | 1.3% | 10% |
| 420 px (about six cards in view) | 78% | 0.6% | 22% |
| 300 px (about nine cards in view) | 58% | 0% | 42% |

Live video gives each card many attempts. In browser tests with composited footage, all six loose cards
were identified within 2 seconds, and seven of nine on a binder page.

**These are not photographs.** Foil, sleeves, hands and dim rooms have not been tested, so expect
lower numbers until it has been tried on a phone.

**Graded cards** were tested on drawn labels around real card scans, not on real cases: in a live
browser run, all eight cards in view (six services, two ungraded) were read correctly. Three ungraded test
videos were never marked as graded in the final run.

**eBay linking and posting** were tested against a stand-in for eBay (`backend/tests/fake_ebay.py`), not the real site.

Known limits:

- Reprints with identical artwork need a readable card number. Move closer if a box stays unlabelled.
- All three wrong answers were such reprints: the right card name, but another set.
- **1st Edition stamps are not detected.** A 1st Edition card gets the price of the ordinary print, which can be far too low.
- Finish (normal, holo, reverse) is not detected. The normal price is used if there is one, otherwise the lowest.
- Condition is not assessed. Prices assume a typical ungraded copy.
- Overlapping cards, and cards on a background of the same colour, may not be detected.
- Magic and Yu-Gi-Oh! were only checked on rendered text (15 of 16 each), with no artwork index.

## Tests

```sh
(cd web && npm test)
cd backend && pytest
python -m reeliq.evaluate          # recognition accuracy; add --fit to refit the evidence weights
python -m reeliq.adapt             # retrain the artwork matcher after indexing a new game
```
