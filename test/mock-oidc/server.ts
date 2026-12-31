// A small OpenID Connect provider for the sign-in tests (issue #55). It is a
// stand-in for the church's Authentik, and nothing in production uses it.
//
// It is strict on purpose, where a real provider may be kind:
//   - a refresh token works ONCE. Using it again revokes the whole sign-in.
//     Authentik renews the refresh token on each use, and versions before the
//     reuse grace period reject a second use outright.
//   - it issues a refresh token only for the `offline_access` scope, as
//     Authentik does.
//   - `email_verified` is false, which is Authentik's default.
//   - the redirect URI must match exactly, and PKCE and the nonce are checked.
//   - access tokens are long, so a session is more than one cookie can hold.
//
// It keeps no session of its own: every visit to /authorize shows the sign-in
// button. So a client that reached the page again without pressing the button
// was not sent back here.

import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const ISSUER = process.env.ISSUER!;
const CLIENT_ID = process.env.CLIENT_ID!;
const CLIENT_SECRET = process.env.CLIENT_SECRET!;
const REDIRECT_URI = process.env.REDIRECT_URI!;
let accessTokenSeconds = Number(process.env.ACCESS_TOKEN_SECONDS);

// The one test account. test/sign-in.ts holds the same values, and the tests
// search every log for them.
const PERSON = {
	sub: "mock-subject-7f3a",
	name: "Mock Interpreter",
	preferred_username: "mock.interpreter",
	email: "mock.interpreter@church.invalid",
	email_verified: false,
};

type SignIn = { nonce?: string; offline: boolean; revoked: boolean };
const codes = new Map<string, { signIn: SignIn; challenge: string }>();
const refreshTokens = new Map<string, { signIn: SignIn; used: boolean }>();
// What the token endpoint did, for the tests to read.
const grants = { authorization_code: 0, refresh_token: 0, rejected: 0 };

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");
const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

function idToken(signIn: SignIn): string {
	const now = Math.floor(Date.now() / 1000);
	const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "mock" }));
	const claims = base64url(
		JSON.stringify({ iss: ISSUER, aud: CLIENT_ID, iat: now, exp: now + accessTokenSeconds, nonce: signIn.nonce, ...PERSON }),
	);
	return `${header}.${claims}.${sign("RSA-SHA256", Buffer.from(`${header}.${claims}`), privateKey).toString("base64url")}`;
}

function issue(signIn: SignIn): Response {
	const body: Record<string, unknown> = {
		access_token: randomToken(2400),
		token_type: "Bearer",
		expires_in: accessTokenSeconds,
		id_token: idToken(signIn),
	};
	if (signIn.offline) {
		const refreshToken = randomToken();
		refreshTokens.set(refreshToken, { signIn, used: false });
		body.refresh_token = refreshToken;
	}
	return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}

function reject(error: string): Response {
	grants.rejected++;
	return Response.json({ error }, { status: 400 });
}

async function token(req: Request): Promise<Response> {
	const form = new URLSearchParams(await req.text());
	const basic = Buffer.from(req.headers.get("authorization")?.replace(/^Basic /, "") ?? "", "base64").toString();
	const [id, secret] = basic ? basic.split(":").map(decodeURIComponent) : [form.get("client_id"), form.get("client_secret")];
	if (id !== CLIENT_ID || secret !== CLIENT_SECRET) return reject("invalid_client");

	if (form.get("grant_type") === "authorization_code") {
		const code = codes.get(form.get("code") ?? "");
		codes.delete(form.get("code") ?? "");
		const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
		if (!code || code.challenge !== challenge || form.get("redirect_uri") !== REDIRECT_URI) return reject("invalid_grant");
		grants.authorization_code++;
		return issue(code.signIn);
	}

	const held = refreshTokens.get(form.get("refresh_token") ?? "");
	if (!held || held.signIn.revoked) return reject("invalid_grant");
	if (held.used) {
		held.signIn.revoked = true;
		return reject("invalid_grant");
	}
	held.used = true;
	grants.refresh_token++;
	return issue(held.signIn);
}

function authorize(url: URL, method: string): Response {
	const ask = url.searchParams;
	const valid =
		ask.get("client_id") === CLIENT_ID &&
		ask.get("redirect_uri") === REDIRECT_URI &&
		ask.get("response_type") === "code" &&
		ask.get("code_challenge_method") === "S256";
	if (!valid) return new Response("The authorization request is not valid.", { status: 400 });

	if (method === "GET") {
		// A form with no action posts to this same address.
		return new Response(
			"<!doctype html><title>Mock sign-in</title><form method=post><button id=sign-in>Sign in</button></form>",
			{ headers: { "Content-Type": "text/html" } },
		);
	}
	const code = randomToken();
	codes.set(code, {
		challenge: ask.get("code_challenge") ?? "",
		signIn: {
			nonce: ask.get("nonce") ?? undefined,
			offline: (ask.get("scope") ?? "").split(" ").includes("offline_access"),
			revoked: false,
		},
	});
	const back = new URL(REDIRECT_URI);
	back.searchParams.set("code", code);
	back.searchParams.set("state", ask.get("state") ?? "");
	return new Response(null, { status: 302, headers: { Location: back.href } });
}

Bun.serve({
	port: 9000,
	async fetch(req) {
		const url = new URL(req.url);
		switch (url.pathname) {
			case "/.well-known/openid-configuration":
				return Response.json({
					issuer: ISSUER,
					authorization_endpoint: `${ISSUER}/authorize`,
					token_endpoint: `${ISSUER}/token`,
					jwks_uri: `${ISSUER}/jwks`,
					response_types_supported: ["code"],
					subject_types_supported: ["public"],
					id_token_signing_alg_values_supported: ["RS256"],
					code_challenge_methods_supported: ["S256"],
				});
			case "/jwks":
				return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "mock", alg: "RS256", use: "sig" }] });
			case "/authorize":
				return authorize(url, req.method);
			case "/token":
				return token(req);
			// For the tests only.
			case "/test/grants":
				return Response.json(grants);
			case "/test/revoke":
				// Ends every sign-in, as Staff removing a person does.
				for (const held of refreshTokens.values()) held.signIn.revoked = true;
				return new Response(null, { status: 204 });
			case "/test/access-token-seconds":
				accessTokenSeconds = Number(url.search.slice(1));
				return new Response(null, { status: 204 });
			default:
				return new Response(null, { status: 404 });
		}
	},
});
