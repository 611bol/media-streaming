// Signing in to the Broadcast Page, for the tests that are about the sign-in
// (issue #55, ADR 0008).

import { AUTH_COMPOSE_FILES, dockerPort, pollUntil, TestStack, type TestStackOptions } from "./helpers";

// The address of the Broadcast Page as an Interpreter types it, from
// test/test.env. The provider sends the browser back here. Like the provider's
// own address, it is the same in every stack: both name a host on the stack's
// private network, and neither has the ephemeral port that this machine uses.
// So the redirect URI and the issuer never depend on a port that Docker picks.
export const BROADCAST_ORIGIN = "https://broadcast.test:18443";
export const PROVIDER_ORIGIN = "http://mock-oidc:9000";

// Everything that identifies the mock provider's one account (see
// test/mock-oidc/server.ts). None of it may appear in a log.
export const IDENTITY = ["mock-subject-7f3a", "Mock Interpreter", "mock.interpreter"];

export type Grants = { authorization_code: number; refresh_token: number; rejected: number };

// A stack of its own with the sign-in on, and the mock provider beside it.
export class SignInStack extends TestStack {
	#providerPort: number | null = null;

	constructor(options: TestStackOptions = {}) {
		super({ composeFiles: AUTH_COMPOSE_FILES, ...options });
	}

	// Where this machine reaches an address that only the private network knows.
	published(origin: string): string {
		if (origin === BROADCAST_ORIGIN) return this.broadcastUrl;
		if (origin === PROVIDER_ORIGIN && this.#providerPort !== null) return `http://127.0.0.1:${this.#providerPort}`;
		throw new Error(`stack ${this.project} publishes nothing for ${origin}`);
	}

	client(): CookieClient {
		return new CookieClient(this);
	}

	// Starts the stack with no provider to reach. Caddy is started with everything
	// it depends on, so a dependency on the provider would stop it here.
	upWithoutProvider(): Promise<void> {
		return this.up(["caddy", "oauth2-proxy"]);
	}

	// Starts the provider. oauth2-proxy reads the provider's configuration when it
	// starts and exits if it cannot, so Docker's own restart is what brings it up.
	async startProvider(): Promise<void> {
		await this.upServices(["--no-deps", "mock-oidc"]);
		this.#providerPort = await dockerPort(this.serviceContainer("mock-oidc"), 9000);
		const ready = await pollUntil(90, async () => {
			try {
				return (await this.client().request("/")).status === 302;
			} catch {
				return false;
			}
		});
		if (!ready) throw new Error("the Broadcast Page never offered a sign-in after the provider started");
	}

	async grants(): Promise<Grants> {
		return (await (await fetch(`${this.published(PROVIDER_ORIGIN)}/test/grants`)).json()) as Grants;
	}

	async revokeEverySignIn(): Promise<void> {
		await fetch(`${this.published(PROVIDER_ORIGIN)}/test/revoke`, { method: "POST" });
	}
}

// An Interpreter's browser, as far as a sign-in needs one: it keeps cookies per
// site and shows each redirect instead of following it.
export class CookieClient {
	#stack: SignInStack;
	#jars = new Map<string, Map<string, string>>();

	constructor(stack: SignInStack) {
		this.#stack = stack;
	}

	// The cookies held for the Broadcast Page, by name.
	get broadcastCookies(): Map<string, string> {
		return this.#jar(BROADCAST_ORIGIN);
	}

	#jar(origin: string): Map<string, string> {
		if (!this.#jars.has(origin)) this.#jars.set(origin, new Map());
		return this.#jars.get(origin)!;
	}

	async request(address: string, init: RequestInit = {}): Promise<Response> {
		const url = new URL(address, BROADCAST_ORIGIN);
		const jar = this.#jar(url.origin);
		const headers = new Headers(init.headers);
		headers.set("Host", url.host);
		if (jar.size > 0) headers.set("Cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
		const res = await fetch(this.#stack.published(url.origin) + url.pathname + url.search, {
			...init,
			headers,
			redirect: "manual",
			signal: AbortSignal.timeout(10000),
			tls: { rejectUnauthorized: false },
		} as RequestInit);
		for (const line of res.headers.getSetCookie()) {
			const [, name, value] = line.match(/^([^=]+)=([^;]*)/)!;
			const expires = line.match(/expires=([^;]+)/i)?.[1];
			if (/max-age=0/i.test(line) || (expires && Date.parse(expires) <= Date.now())) jar.delete(name);
			else jar.set(name, value);
		}
		return res;
	}

	// Opens the Broadcast Page, presses the provider's button, and comes back.
	// Returns the callback's response, which carries the session cookie.
	async signIn(): Promise<Response> {
		const toProvider = await this.request("/");
		if (toProvider.status !== 302) throw new Error(`the Broadcast Page answered ${toProvider.status}, not a redirect to the provider`);
		const toCallback = await this.request(toProvider.headers.get("location")!, { method: "POST" });
		if (toCallback.status !== 302) throw new Error(`the provider answered ${toCallback.status}: ${await toCallback.text()}`);
		return this.request(toCallback.headers.get("location")!);
	}
}
