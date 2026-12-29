"""Post and manage a seller's own eBay listings, with their permission.

Uses eBay's Trading API, which needs no store setup from the seller and can also
report listings they made elsewhere. The seller signs in on eBay itself; this app
never sees their password. Codes for graders, grades and postage are looked up
from eBay when needed, because eBay changes them.
"""
from __future__ import annotations

import time
import xml.etree.ElementTree as ET
from urllib.parse import urlencode

import httpx

from ..config import settings

NS = "urn:ebay:apis:eBLBaseComponents"
SCOPES = "https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory"
GAME_CARDS, SPORTS_CARDS = "183454", "261328"
GRADED, UNGRADED = "2750", "4000"
GAMES = {"pokemon": "Pokémon TCG", "mtg": "Magic: The Gathering", "yugioh": "Yu-Gi-Oh! TCG"}
_codes: dict[str, tuple[float, object]] = {}


class EbayError(Exception):
    """Message is written by eBay and safe to show to the seller."""


def consent_url(state: str) -> str:
    return f"{settings.ebay_auth_url}/oauth2/authorize?" + urlencode({
        "client_id": settings.ebay_client_id, "redirect_uri": settings.ebay_redirect_name,
        "response_type": "code", "scope": SCOPES, "state": state})


def _token(**form) -> dict:
    r = httpx.post(f"{settings.ebay_api_url}/identity/v1/oauth2/token", data=form, timeout=20,
                   auth=(settings.ebay_client_id, settings.ebay_client_secret))
    if r.status_code >= 400:
        raise EbayError("eBay did not accept the sign-in. Link your account again.")
    return r.json()


def exchange(code: str) -> str:
    """Trade the code eBay sends back after sign-in for a refresh token."""
    return _token(grant_type="authorization_code", code=code, redirect_uri=settings.ebay_redirect_name)["refresh_token"]


def _add(parent: ET.Element, tree: dict) -> None:
    for tag, value in tree.items():
        for v in value if isinstance(value, list) else [value]:
            node = ET.SubElement(parent, tag)
            if isinstance(v, dict):
                _add(node, v)
            elif isinstance(v, float):
                node.set("currencyID", "USD")
                node.text = f"{v:.2f}"
            else:
                node.text = str(v)


def _find(node: ET.Element | None, path: str) -> str | None:
    found = node.find("/".join(f"{{{NS}}}{p}" for p in path.split("/"))) if node is not None else None
    return found.text if found is not None else None


def _all(node: ET.Element, tag: str) -> list[ET.Element]:
    return list(node.iter(f"{{{NS}}}{tag}"))


class Seller:
    def __init__(self, refresh_token: str):
        self.access = _token(grant_type="refresh_token", refresh_token=refresh_token, scope=SCOPES)["access_token"]

    def call(self, name: str, body: dict, photo: bytes | None = None) -> ET.Element:
        root = ET.Element(f"{name}Request", xmlns=NS)
        _add(root, body)
        xml = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        headers = {"X-EBAY-API-IAF-TOKEN": self.access, "X-EBAY-API-CALL-NAME": name, "X-EBAY-API-SITEID": "0",
                   "X-EBAY-API-COMPATIBILITY-LEVEL": "1193"}
        url = f"{settings.ebay_api_url}/ws/api.dll"
        if photo:
            r = httpx.post(url, headers=headers, timeout=60, files={
                "XML Payload": (None, xml, "text/xml"), "image": ("card.jpg", photo, "image/jpeg")})
        else:
            r = httpx.post(url, headers={**headers, "Content-Type": "text/xml"}, content=xml, timeout=30)
        r.raise_for_status()
        reply = ET.fromstring(r.content)
        if _find(reply, "Ack") not in ("Success", "Warning"):
            messages = [_find(e, "LongMessage") or _find(e, "ShortMessage") for e in _all(reply, "Errors")
                        if _find(e, "SeverityCode") != "Warning"]
            raise EbayError(" ".join(dict.fromkeys(filter(None, messages))) or "eBay could not do that.")
        return reply

    def _lookup(self, key: str, fetch):
        """Codes change rarely: keep them for a day."""
        at, value = _codes.get(key, (0.0, None))
        if value is None or time.time() - at > 86400:
            value = fetch()
            _codes[key] = (time.time(), value)
        return value

    def user(self) -> str:
        return _find(self.call("GetUser", {}), "User/UserID") or "your account"

    def _descriptors(self, category: str) -> dict[str, dict[str, tuple[str, dict[str, str]]]]:
        """condition id -> descriptor name -> (descriptor id, value name -> value id)"""
        def fetch():
            r = httpx.get(f"{settings.ebay_api_url}/sell/metadata/v1/marketplace/EBAY_US/get_item_condition_policies",
                          params={"filter": f"categoryIds:{{{category}}}"}, timeout=20,
                          headers={"Authorization": f"Bearer {self.access}"})
            r.raise_for_status()
            return {str(c["conditionId"]): {
                        d["conditionDescriptorName"]: (str(d["conditionDescriptorId"]), {
                            v["conditionDescriptorValueName"]: str(v["conditionDescriptorValueId"])
                            for v in d.get("conditionDescriptorValues", [])})
                        for d in c.get("conditionDescriptors", [])}
                    for policy in r.json()["itemConditionPolicies"] for c in policy["itemConditions"]}
        return self._lookup(f"conditions {category}", fetch)

    def condition(self, category: str, grade: str, cert: str | None, condition: str | None) -> tuple[str, list[dict]]:
        """eBay's codes for a grade ("PSA 10") or, for ungraded cards, a condition ("Excellent")."""
        policies = self._descriptors(category)
        if not grade:
            code, values = policies[UNGRADED]["Card Condition"]
            value = next((v for n, v in values.items() if condition and n.lower().startswith(condition.lower())), None)
            if value is None:
                raise EbayError("Choose the card's condition.")
            return UNGRADED, [{"Name": code, "Value": value}]
        company, number = grade.split()[:2]
        grader_code, graders = policies[GRADED]["Professional Grader"]
        grade_code, grades = policies[GRADED]["Grade"]
        grader = next((v for n, v in graders.items() if f"({company.lower()})" in n.lower()), None)
        value = next((v for n, v in grades.items() if n.lower().split()[:1] == [number.lower()]), None)
        if grader is None or value is None:
            raise EbayError(f"eBay has no listing option for {grade}. List this card on eBay's own site instead.")
        rows = [{"Name": grader_code, "Value": grader}, {"Name": grade_code, "Value": value}]
        if cert and "Certification Number" in policies[GRADED]:
            rows.append({"Name": policies[GRADED]["Certification Number"][0], "AdditionalInfo": cert})
        return GRADED, rows

    def _postage(self) -> str:
        def fetch():
            reply = self.call("GeteBayDetails", {"DetailName": "ShippingServiceDetails"})
            names = [_find(s, "ShippingService") or "" for s in _all(reply, "ShippingServiceDetails")
                     if _find(s, "ValidForSellingFlow") == "true" and _find(s, "InternationalService") != "true"]
            return next((n for n in names if "groundadvantage" in n.lower()), None) or "Other"
        return self._lookup("postage", fetch)

    def upload(self, photo: bytes) -> str:
        reply = self.call("UploadSiteHostedPictures", {"PictureName": "card", "PictureSet": "Supersize"}, photo)
        url = _find(reply, "SiteHostedPictureDetails/FullURL")
        if not url:
            raise EbayError("eBay did not accept the photo. Try another one.")
        return url

    def post(self, *, title: str, description: str, price: float, postage: float, postal_code: str, category: str,
             condition: tuple[str, list[dict]], specifics: dict[str, str], photos: list[bytes], tag: str) -> str:
        """Put a real listing on eBay. Returns its item number."""
        code, descriptors = condition
        reply = self.call("AddFixedPriceItem", {"Item": {
            "Title": title, "Description": description, "PrimaryCategory": {"CategoryID": category},
            "StartPrice": float(price), "ConditionID": code,
            "ConditionDescriptors": {"ConditionDescriptor": descriptors},
            "Country": "US", "Currency": "USD", "PostalCode": postal_code, "Site": "US", "SKU": tag,
            "ListingType": "FixedPriceItem", "ListingDuration": "GTC", "Quantity": 1, "DispatchTimeMax": 3,
            "PictureDetails": {"PictureURL": [self.upload(p) for p in photos]},
            "ItemSpecifics": {"NameValueList": [{"Name": k, "Value": v} for k, v in specifics.items() if v]},
            "ShippingDetails": {"ShippingType": "Flat", "ShippingServiceOptions": {
                "ShippingServicePriority": 1, "ShippingService": self._postage(), "ShippingServiceCost": float(postage)}},
            "ReturnPolicy": {"ReturnsAcceptedOption": "ReturnsNotAccepted"},
        }})
        return _find(reply, "ItemID")

    def reprice(self, item_id: str, price: float) -> None:
        self.call("ReviseFixedPriceItem", {"Item": {"ItemID": item_id, "StartPrice": float(price)}})

    def end(self, item_id: str) -> None:
        self.call("EndFixedPriceItem", {"ItemID": item_id, "EndingReason": "NotAvailable"})

    def listings(self) -> list[dict]:
        """Everything the seller has on eBay now, plus the last 60 days of sold and unsold listings."""
        page = {"Include": "true", "Pagination": {"EntriesPerPage": 200, "PageNumber": 1}}
        reply = self.call("GetMyeBaySelling", {
            "DetailLevel": "ReturnAll", "ActiveList": page, "SoldList": {**page, "DurationInDays": 60},
            "UnsoldList": {**page, "DurationInDays": 60}})
        out = []
        for status, section in (("active", "ActiveList"), ("sold", "SoldList"), ("unsold", "UnsoldList")):
            part = reply.find(f"{{{NS}}}{section}")
            if part is None:
                continue
            sales = {_find(t, "Item/ItemID"): t for t in _all(part, "Transaction")}
            for item in _all(part, "Item"):
                number, sale = _find(item, "ItemID"), sales.get(_find(item, "ItemID"))
                price = _find(sale, "TransactionPrice") or _find(item, "SellingStatus/CurrentPrice") or _find(item, "BuyItNowPrice")
                out.append({
                    "id": number, "status": status, "title": _find(item, "Title"), "tag": _find(item, "SKU"),
                    "price": float(price) if price else None,
                    "url": _find(item, "ListingDetails/ViewItemURL") or f"https://www.ebay.com/itm/{number}",
                    "image": _find(item, "PictureDetails/GalleryURL"), "watchers": int(_find(item, "WatchCount") or 0),
                    "listed_at": _find(item, "ListingDetails/StartTime"),
                    "ended_at": _find(sale, "CreatedDate") or _find(item, "ListingDetails/EndTime") if status != "active" else None,
                })
        return out
