"""Which marketplace accounts a browser has linked. Tokens are encrypted before they are stored."""
from __future__ import annotations

import base64
import hashlib
import secrets

import psycopg
from cryptography.fernet import Fernet, InvalidToken

from ..config import settings

LINK_MINUTES = 15


def available() -> bool:
    return bool(settings.ebay_client_id and settings.ebay_client_secret and settings.ebay_redirect_name and settings.secret_key)


def _box() -> Fernet:
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(settings.secret_key.encode()).digest()))


def _hash(session: str) -> str:
    return hashlib.sha256(session.encode()).hexdigest()


def new_session() -> str:
    return secrets.token_urlsafe(32)


def make_state(session: str) -> str:
    """Travels through eBay's sign-in page and proves the reply belongs to the browser that asked."""
    return _box().encrypt(_hash(session).encode()).decode()


def check_state(state: str, session: str | None) -> bool:
    try:
        return bool(session) and secrets.compare_digest(
            _box().decrypt(state.encode(), ttl=LINK_MINUTES * 60).decode(), _hash(session))
    except InvalidToken:
        return False


def link(conn: psycopg.Connection, session: str, user: str, token: str) -> None:
    conn.execute(
        """INSERT INTO linked_accounts (session_hash, site, user_name, token) VALUES (%s, 'ebay', %s, %s)
           ON CONFLICT (session_hash, site) DO UPDATE SET user_name=EXCLUDED.user_name, token=EXCLUDED.token, linked_at=now()""",
        (_hash(session), user, _box().encrypt(token.encode())))
    conn.commit()


def linked(conn: psycopg.Connection, session: str | None) -> tuple[str, str] | None:
    """The eBay user name and refresh token for this browser."""
    row = session and conn.execute("SELECT user_name, token FROM linked_accounts WHERE session_hash=%s AND site='ebay'",
                                   (_hash(session),)).fetchone()
    if not row:
        return None
    try:
        return row[0], _box().decrypt(bytes(row[1])).decode()
    except InvalidToken:  # the secret key was changed
        return None


def unlink(conn: psycopg.Connection, session: str) -> None:
    conn.execute("DELETE FROM linked_accounts WHERE session_hash=%s", (_hash(session),))
    conn.commit()
