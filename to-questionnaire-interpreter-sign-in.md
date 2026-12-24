# Connecting the Broadcast Page to Your Authentik

**Purpose:** We want the page that Interpreters use to go Live to require a sign-in through
your existing Authentik, over standard OAuth2 / OpenID Connect. These questions collect
what the translation server needs to be an OAuth2 client of your Authentik. Who may sign
in stays your decision inside Authentik.

**From:** <your name>, the maintainer of the translation system. **To:** <name>, the Staff
member (同工) who runs Authentik. **How your answers will be used:** They go into the translation
server's `.env` file, and nowhere else.

## Context

The translation server is an ordinary OAuth2 client of your Authentik. When an Interpreter
opens the Broadcast Page, they are sent to your Authentik to sign in, then back to the
page. Congregation members never sign in; only the Broadcast Page is protected. If your
Authentik or Microsoft is unreachable, you can switch the Broadcast Page to a temporary
password on the server itself, so nothing here has to work during an outage.

## How to answer

About 10 minutes. Please answer by <date>. "I don't know" is a useful answer. Send the
client secret to us privately, never in this document.

## The OAuth2 client

### Will you create a confidential OAuth2/OpenID provider and an application for the Broadcast Page?

_Why this matters: the server exchanges the authorization code with a client secret
(`Confidential` client type) and uses the standard authorization-code grant._

>

### Can you include the `offline_access` scope and set access token validity to `hours=1`?

_Why this matters: Authentik's form defaults access tokens to 5 minutes, while the server
refreshes tokens every 4 minutes; setting `hours=1` leaves comfortable headroom during brief
network blips. `offline_access` is required so Authentik issues a refresh token at all._

>

### Can you register this redirect URI: `https://<BROADCAST_HOST>:8443/oauth2/callback`?

_Why this matters: after sign-in, your Authentik sends the browser back to exactly this
address. Any other value breaks the sign-in._

>

### What is the provider's OpenID issuer URL?

>

### What is the client ID?

>

### Will you send us the client secret privately?

>

### Is the refresh token valid for 24 hours, and renewed each time it is used?

_Why this matters: this is what makes the sign-in end only after 24 hours without use,
instead of 24 hours after the Interpreter first signed in._

>

### Can the application use implicit consent (`default-provider-authorization-implicit-consent`)?

_Why this matters: with implicit consent, an Interpreter already signed in to Authentik or
Microsoft gets single sign-on straight back to the Broadcast Page without clicking an extra
"Authorize" prompt._

>

### Can a server on the church's building network reach the issuer URL?

_Why this matters: the browser is not the only one that talks to your Authentik. The
server also exchanges and refreshes tokens with it directly._

>

## Where each answer goes

| `.env` key | Comes from |
|---|---|
| `OIDC_ISSUER_URL` | The OpenID issuer URL |
| `OIDC_CLIENT_ID` | The client ID |
| `OIDC_CLIENT_SECRET` | The client secret, sent privately |
| `BROADCAST_HOST` | The Broadcast Page's address in the redirect URI |

## Anything else?

Is there anything about your Authentik that we must know to connect to it?

>
