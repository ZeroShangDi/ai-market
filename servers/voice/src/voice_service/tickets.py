"""Short-lived, one-use WebRTC tickets."""
import base64
import hashlib
import hmac
import json
import time
import uuid


def _b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def _unb64(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def issue_ticket(secret: str, claims: dict, now: int | None = None) -> str:
    """Issue a 45-second, single-use ticket. Only the host may call this."""
    if not isinstance(secret, str) or len(secret) < 32:
        raise ValueError("ticket secret is too short")
    issued = int(time.time()) if now is None else now
    payload = {
        "aud": "voice",
        "tenant": str(claims.get("tenant", "")),
        "user": str(claims.get("user", "")),
        "device": str(claims.get("device", "")),
        "exp": issued + 45,
        "nonce": str(uuid.uuid4()),
    }
    if claims.get("agent"):
        payload["agent"] = str(claims["agent"])[:40]
    if claims.get("character"):
        payload["character"] = str(claims["character"])
    body = _b64(json.dumps(payload, separators=(",", ":")).encode())
    signature = hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest()
    return f"{body}.{_b64(signature)}"


def verify_ticket(token: str, secret: str, used: dict[str, int], now: int | None = None) -> dict:
    now = int(time.time()) if now is None else now
    if len(secret) < 32 or not isinstance(token, str) or len(token) > 4096:
        raise ValueError("Invalid ticket")
    try:
        payload, signature = token.split(".")
        expected = hmac.new(secret.encode(), payload.encode(), hashlib.sha256).digest()
        actual = _unb64(signature)
        if not hmac.compare_digest(expected, actual):
            raise ValueError("Invalid signature")
        claims = json.loads(_unb64(payload))
        if claims.get("aud") != "voice" or not now < claims["exp"] <= now + 60:
            raise ValueError("Expired ticket")
        for key in ("tenant", "user", "device"):
            if not isinstance(claims.get(key), str) or not claims[key].isascii() or not claims[key].isdigit() or len(claims[key]) > 19:
                raise ValueError("Invalid identity")
        nonce = claims["nonce"]
        if not isinstance(nonce, str) or len(nonce) != 36:
            raise ValueError("Invalid nonce")
        for key, expiry in list(used.items()):
            if expiry <= now:
                del used[key]
        if nonce in used:
            raise ValueError("Ticket already used")
        if len(used) >= 4096:
            raise ValueError("Ticket capacity exceeded")
        used[nonce] = claims["exp"]
        return claims
    except (KeyError, TypeError, UnicodeError, json.JSONDecodeError, base64.binascii.Error) as exc:
        raise ValueError("Invalid ticket") from exc
