"""A stand-in for eBay, for tests only. It checks requests the way eBay documents them and keeps listings in memory."""
import json
import threading
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

NS = {"e": "urn:ebay:apis:eBLBaseComponents"}
POLICIES = {"itemConditionPolicies": [{"itemConditions": [
    {"conditionId": "2750", "conditionDescriptors": [
        {"conditionDescriptorId": "27501", "conditionDescriptorName": "Professional Grader", "conditionDescriptorValues": [
            {"conditionDescriptorValueId": "A1", "conditionDescriptorValueName": "Professional Sports Authenticator (PSA)"},
            {"conditionDescriptorValueId": "A2", "conditionDescriptorValueName": "Beckett Grading Services (BGS)"}]},
        {"conditionDescriptorId": "27502", "conditionDescriptorName": "Grade", "conditionDescriptorValues": [
            {"conditionDescriptorValueId": f"G{g}", "conditionDescriptorValueName": g} for g in ("10", "9.5", "9", "8.5", "1")]},
        {"conditionDescriptorId": "27503", "conditionDescriptorName": "Certification Number"}]},
    {"conditionId": "4000", "conditionDescriptors": [
        {"conditionDescriptorId": "40001", "conditionDescriptorName": "Card Condition", "conditionDescriptorValues": [
            {"conditionDescriptorValueId": "C1", "conditionDescriptorValueName": "Near Mint or Better"},
            {"conditionDescriptorValueId": "C2", "conditionDescriptorValueName": "Excellent"}]}]}]}]}


class FakeEbay:
    def __init__(self, port=0):
        self.listings, self.calls, self.refuse = {}, [], None
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_): ...

            def reply(self, body, kind="application/json", status=200, **headers):
                data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
                self.send_response(status)
                for k, v in {"Content-Type": kind, "Content-Length": len(data), **headers}.items():
                    self.send_header(k, str(v))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                url = urlparse(self.path)
                query = {k: v[0] for k, v in parse_qs(url.query).items()}
                if url.path.endswith("/authorize"):  # the seller agrees straight away
                    return self.reply("", status=302, Location=f"{fake.callback}?code=ok&state={query['state']}")
                assert self.headers["Authorization"] == "Bearer access"
                self.reply(POLICIES)

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                if self.path.endswith("/token"):
                    form = {k: v[0] for k, v in parse_qs(body.decode()).items()}
                    assert self.headers["Authorization"].startswith("Basic ")
                    ok = form.get("code") == "ok" or form.get("refresh_token") == "refresh"
                    return self.reply({"access_token": "access", "refresh_token": "refresh"} if ok else {}, status=200 if ok else 400)
                assert self.headers["X-EBAY-API-IAF-TOKEN"] == "access"
                name = self.headers["X-EBAY-API-CALL-NAME"]
                if self.headers["Content-Type"].startswith("multipart"):
                    assert b"\xff\xd8\xff" in body
                    fake.calls.append((name, None))
                    return self.reply(wrap(name, "<SiteHostedPictureDetails><FullURL>https://i.ebayimg.com/x.jpg</FullURL></SiteHostedPictureDetails>"), "text/xml")
                root = ET.fromstring(body)
                fake.calls.append((name, root))
                self.reply(fake.answer(name, root), "text/xml")

        self.server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.callback = "http://localhost:8000/v1/ebay/callback"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def answer(self, name, root):
        get = lambda path: root.findtext("/".join(f"e:{p}" for p in path.split("/")), namespaces=NS)  # noqa: E731
        if self.refuse:
            return (f'<{name}Response xmlns="{NS["e"]}"><Ack>Failure</Ack><Errors><SeverityCode>Error</SeverityCode>'
                    f"<LongMessage>{self.refuse}</LongMessage></Errors></{name}Response>")
        if name == "GetUser":
            return wrap(name, "<User><UserID>card_seller</UserID></User>")
        if name == "GeteBayDetails":
            return wrap(name, "<ShippingServiceDetails><ShippingService>USPSGroundAdvantage</ShippingService>"
                              "<ValidForSellingFlow>true</ValidForSellingFlow></ShippingServiceDetails>")
        if name == "AddFixedPriceItem":
            number = str(110000000001 + len(self.listings))
            self.listings[number] = {"title": get("Item/Title"), "price": get("Item/StartPrice"), "sku": get("Item/SKU"), "status": "active"}
            return wrap(name, f"<ItemID>{number}</ItemID>")
        if name == "ReviseFixedPriceItem":
            self.listings[get("Item/ItemID")]["price"] = get("Item/StartPrice")
        if name == "EndFixedPriceItem":
            self.listings[get("ItemID")]["status"] = "unsold"
        if name == "GetMyeBaySelling":
            def item(n, x):
                start = x.get("start", "2026-12-25T10:00:00.000Z")
                return (f"<Item><ItemID>{n}</ItemID><Title>{x['title']}</Title><SKU>{x['sku']}</SKU><WatchCount>{x.get('watchers', 3)}</WatchCount>"
                        f"<SellingStatus><CurrentPrice currencyID='USD'>{x['price']}</CurrentPrice></SellingStatus>"
                        f"<ListingDetails><StartTime>{start}</StartTime><EndTime>2027-01-25T10:00:00.000Z</EndTime>"
                        f"<ViewItemURL>https://www.ebay.com/itm/{n}</ViewItemURL></ListingDetails></Item>")
            of = lambda s: [(n, x) for n, x in self.listings.items() if x["status"] == s]  # noqa: E731
            sold = "".join(f"<OrderTransaction><Transaction><CreatedDate>2026-12-28T10:00:00.000Z</CreatedDate>{item(n, x)}"
                           f"<TransactionPrice currencyID='USD'>{x['price']}</TransactionPrice></Transaction></OrderTransaction>" for n, x in of("sold"))
            return wrap(name, f"<ActiveList><ItemArray>{''.join(item(*p) for p in of('active'))}</ItemArray></ActiveList>"
                              f"<SoldList><OrderTransactionArray>{sold}</OrderTransactionArray></SoldList>"
                              f"<UnsoldList><ItemArray>{''.join(item(*p) for p in of('unsold'))}</ItemArray></UnsoldList>")
        return wrap(name, "")


def wrap(name, inner):
    return f'<?xml version="1.0"?><{name}Response xmlns="{NS["e"]}"><Ack>Success</Ack>{inner}</{name}Response>'


if __name__ == "__main__":  # for trying the app by hand:  python tests/fake_ebay.py 9100
    import sys

    fake = FakeEbay(int(sys.argv[1]))
    print("stand-in eBay on", fake.url, flush=True)
    threading.Event().wait()
