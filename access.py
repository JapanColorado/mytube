"""Cloudflare Access check for the server copy (https://yt.russelldwhite.com).

Cloudflare Access puts a login in front of the hostname and adds a signed token (a JWT, header
Cf-Access-Jwt-Assertion) to every request it lets through. Verifying it here means the server refuses anything
that did not pass the login, even if the Access rule is later loosened by mistake or something reaches the
container another way.

Off unless PT_ACCESS_TEAM (the team domain, e.g. shrill-water-4ebd.cloudflareaccess.com) and PT_ACCESS_AUD
(the Access application's audience tag) are set, so the local copy at 127.0.0.1 needs neither. PT_ACCESS_EMAILS,
comma separated, optionally narrows it to those accounts.

PT_INTERNAL_TOKEN (at least 32 characters) lets in a request whose X-PT-Internal-Token header carries it, with no
Access token: Claude's MCP container (mcp-home, on the same Docker network) calls the API this way. Requests from
outside still pass the Access login at Cloudflare first, since the hostname's Access application stays in front.
"""
import hmac
import os
from functools import lru_cache

HEADER = "Cf-Access-Jwt-Assertion"
INTERNAL_HEADER = "X-PT-Internal-Token"


def team_url():
    team = (os.environ.get("PT_ACCESS_TEAM") or "").strip().lower().removeprefix("https://").strip("/")
    if not team:
        return None
    return f"https://{team if '.' in team else team + '.cloudflareaccess.com'}"


def configured():
    return bool(team_url() and os.environ.get("PT_ACCESS_AUD"))


@lru_cache(maxsize=2)
def _jwks(url):
    import jwt  # only the server copy needs PyJWT
    # Cloudflare rotates its signing keys; the client fetches them again when it meets an unknown key id.
    return jwt.PyJWKClient(url, cache_keys=True, lifespan=3600, timeout=10)


def check(headers):
    """None when the request may proceed, else why it is refused. Fails closed."""
    if not configured():
        return None
    internal = (os.environ.get("PT_INTERNAL_TOKEN") or "").strip()
    if len(internal) >= 32 and hmac.compare_digest((headers.get(INTERNAL_HEADER) or "").encode(), internal.encode()):
        return None
    token = headers.get(HEADER)
    if not token:
        return "missing Cloudflare Access token"
    import jwt
    try:
        key = _jwks(f"{team_url()}/cdn-cgi/access/certs").get_signing_key_from_jwt(token).key
        claims = jwt.decode(token, key, algorithms=["RS256"], audience=os.environ["PT_ACCESS_AUD"].strip(),
                            issuer=team_url(), options={"require": ["exp", "iat", "aud", "iss"]})
    except Exception as e:  # noqa: BLE001 - bad signature, expired, wrong audience, or the keys could not be fetched
        return f"invalid Cloudflare Access token ({type(e).__name__})"
    emails = {e.strip().lower() for e in (os.environ.get("PT_ACCESS_EMAILS") or "").split(",") if e.strip()}
    if emails and (claims.get("email") or "").lower() not in emails:
        return "this account is not allowed"
    return None
