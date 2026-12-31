// Signing in to the Broadcast Page, for the tests that are about the sign-in
// (issues #55 and #56, ADR 0008).

import { AUTH_COMPOSE_FILES, AUTHENTIK_COMPOSE_FILES, docker, dockerPort, pollUntil, testCaddyImage, TestStack, type TestStackOptions } from "./helpers";

// The address of the Broadcast Page as an Interpreter types it, from
// test/test.env. The provider sends the browser back here. Like the provider's
// own address, it is the same in every stack: both name a host on the stack's
// private network, and neither has the ephemeral port that this machine uses.
// So the redirect URI and the issuer never depend on a port that Docker picks.
export const BROADCAST_ORIGIN = "https://broadcast.test:18443";
export const PROVIDER_ORIGIN = "http://mock-oidc:9000";
const AUTHENTIK_ORIGIN = "http://authentik:9000";

// What the provider's token endpoint did: sign-ins, renewals, and refusals.
export type Grants = { authorization_code: number; refresh_token: number; rejected: number };

// An OpenID provider that the stack can run against. The tests in
// test/stack.test.ts run once for each.
export type Provider = {
	name: string;
	// Its address on the stack's private network, and the service that has it.
	origin: string;
	service: string;
	// Where the Broadcast Page sends a browser that has no sign-in.
	authorizeUrl: string;
	composeFiles: readonly string[];
	// The arguments of `docker compose up -d` that start it.
	start: string[];
	// How long it may take until the Broadcast Page offers a sign-in.
	startSeconds: number;
	// The fewest cookies that a session needs. Two or more is the case that ADR
	// 0008 found Caddy's forward_auth to break.
	sessionCookies: number;
	// Does what a person does at the provider. Takes the address the Broadcast
	// Page sent the browser to, and returns the address the provider sends it
	// back to.
	approve(client: CookieClient, address: string): Promise<string>;
	grants(stack: SignInStack): Promise<Grants>;
	// Ends every sign-in, as Staff removing a person does.
	revokeEverySignIn(stack: SignInStack): Promise<void>;
	// Everything that identifies its one account. None of it may appear in a log.
	identity(stack: SignInStack): Promise<string[]>;
};

export const MOCK: Provider = {
	name: "the mock provider",
	origin: PROVIDER_ORIGIN,
	service: "mock-oidc",
	authorizeUrl: `${PROVIDER_ORIGIN}/authorize`,
	composeFiles: AUTH_COMPOSE_FILES,
	start: ["--no-deps", "mock-oidc"],
	startSeconds: 90,
	// Its access tokens are long on purpose.
	sessionCookies: 2,
	async approve(client, address) {
		const res = await client.request(address, { method: "POST" });
		if (res.status !== 302) throw new Error(`the provider answered ${res.status}: ${await res.text()}`);
		return res.headers.get("location")!;
	},
	async grants(stack) {
		return (await (await fetch(`${stack.published(PROVIDER_ORIGIN)}/test/grants`)).json()) as Grants;
	},
	async revokeEverySignIn(stack) {
		await fetch(`${stack.published(PROVIDER_ORIGIN)}/test/revoke`, { method: "POST" });
	},
	// The same values as in test/mock-oidc/server.ts.
	identity: async () => ["mock-subject-7f3a", "Mock Interpreter", "mock.interpreter"],
};

// The account in test/authentik/broadcast-page.yaml, and the administrator's
// token in test/docker-compose.authentik.yml.
const ACCOUNT = { username: "test.interpreter", name: "Test Interpreter", password: "interpreter-password-for-tests-only" };
const ADMIN_TOKEN = "admin-token-for-tests-only";

async function authentikApi(stack: SignInStack, path: string, method = "GET"): Promise<any> {
	const res = await fetch(`${stack.published(AUTHENTIK_ORIGIN)}/api/v3/${path}`, {
		method,
		headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
	});
	if (!res.ok) throw new Error(`Authentik answered ${res.status} to ${method} ${path}: ${await res.text()}`);
	return res.status === 204 ? null : res.json();
}

// Goes through Authentik's own pages as its JavaScript does, until Authentik
// sends the browser to another site. `asked` names each thing the person had to
// answer on the way, so an empty list is a sign-in with no click.
export async function passAuthentik(client: CookieClient, address: string): Promise<{ address: string; asked: string[] }> {
	const asked: string[] = [];
	let url = new URL(address);
	for (let step = 0; url.origin === AUTHENTIK_ORIGIN; step++) {
		if (step === 20) throw new Error(`Authentik never finished; the last page was ${url}`);
		const flow = url.pathname.match(/^\/if\/flow\/([^/]+)\/$/)?.[1];
		if (!flow) {
			const res = await client.request(url.href);
			const next = res.headers.get("location");
			if (!next) throw new Error(`Authentik answered ${res.status} at ${url}: ${(await res.text()).slice(0, 500)}`);
			url = new URL(next, url);
			continue;
		}
		// Each page of a flow asks this address what to show, and posts the
		// person's answer to it. A redirect from it leads to the same address,
		// where the next page then is.
		const executor = `${AUTHENTIK_ORIGIN}/api/v3/flows/executor/${flow}/?query=${encodeURIComponent(url.search.slice(1))}`;
		const shown = await client.request(executor);
		if (shown.status === 302) continue;
		const challenge = (await shown.json()) as { component: string; to?: string };
		if (challenge.component === "xak-flow-redirect") {
			url = new URL(challenge.to!, url);
			continue;
		}
		asked.push(challenge.component);
		const answer = {
			"ak-stage-identification": { uid_field: ACCOUNT.username },
			"ak-stage-password": { password: ACCOUNT.password },
		}[challenge.component];
		if (!answer) throw new Error(`Authentik asked for something no Interpreter should see: ${JSON.stringify(challenge)}`);
		const posted = await client.request(executor, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ component: challenge.component, ...answer }),
		});
		if (posted.status !== 302) throw new Error(`Authentik refused the answer to ${challenge.component}: ${await posted.text()}`);
	}
	return { address: url.href, asked };
}

export const AUTHENTIK: Provider = {
	name: "Authentik",
	origin: AUTHENTIK_ORIGIN,
	service: "authentik",
	authorizeUrl: `${AUTHENTIK_ORIGIN}/application/o/authorize/`,
	composeFiles: AUTHENTIK_COMPOSE_FILES,
	start: ["authentik", "authentik-blueprint"],
	// Authentik makes its database first. Then Docker may wait up to a minute
	// before it starts oauth2-proxy again.
	startSeconds: 300,
	sessionCookies: 1,
	approve: async (client, address) => (await passAuthentik(client, address)).address,
	async grants(stack) {
		const { output } = await stack.compose(["logs", "--no-log-prefix", "authentik"]);
		const answers = output.split("\n").filter((line) => line.includes('"/application/o/token/"') && line.includes('"POST"'));
		const signIns = (await authentikApi(stack, "events/events/?action=authorize_application&page_size=1")).pagination.count;
		// Each sign-in and each renewal makes one refresh token.
		const refreshTokens = (await authentikApi(stack, "oauth2/refresh_tokens/?page_size=1")).pagination.count;
		return {
			authorization_code: signIns,
			refresh_token: refreshTokens - signIns,
			rejected: answers.filter((line) => /"status": ?4\d\d/.test(line)).length,
		};
	},
	async revokeEverySignIn(stack) {
		const { results } = await authentikApi(stack, "oauth2/refresh_tokens/?page_size=100");
		for (const { pk } of results) await authentikApi(stack, `oauth2/refresh_tokens/${pk}/`, "DELETE");
	},
	async identity(stack) {
		const { results } = await authentikApi(stack, `core/users/?username=${ACCOUNT.username}`);
		// `uid` is what Authentik sends as the token's `sub`.
		return [results[0].uid, ACCOUNT.name, ACCOUNT.username];
	},
};

// A stack of its own with the sign-in on, and the provider beside it.
export class SignInStack extends TestStack {
	#providerPort: number | null = null;

	constructor(readonly provider: Provider = MOCK, options: TestStackOptions = {}) {
		super({ composeFiles: provider.composeFiles, ...options });
	}

	// Where this machine reaches an address that only the private network knows.
	published(origin: string): string {
		if (origin === BROADCAST_ORIGIN) return this.broadcastUrl;
		if (origin === this.provider.origin && this.#providerPort !== null) return `http://127.0.0.1:${this.#providerPort}`;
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
		await this.upServices(this.provider.start);
		this.#providerPort = await dockerPort(this.serviceContainer(this.provider.service), 9000);
		const ready = await pollUntil(this.provider.startSeconds, async () => {
			try {
				return (await this.client().request("/")).status === 302;
			} catch {
				return false;
			}
		});
		if (!ready) throw new Error("the Broadcast Page never offered a sign-in after the provider started");
	}

	grants(): Promise<Grants> {
		return this.provider.grants(this);
	}

	revokeEverySignIn(): Promise<void> {
		return this.provider.revokeEverySignIn(this);
	}

	identity(): Promise<string[]> {
		return this.provider.identity(this);
	}

	// Makes the provider silent, as an internet link that drops every packet does:
	// a connection to it is neither accepted nor refused. Its replies to
	// oauth2-proxy are what is dropped. Returns what undoes it. Stopping or pausing
	// the container is not the same: a stopped one is refused at once, and a paused
	// one still accepts connections.
	async silenceProvider(): Promise<() => Promise<void>> {
		const found = await docker(["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", this.serviceContainer("oauth2-proxy")]);
		const address = found.output.trim();
		if (found.status !== 0 || !address) throw new Error(`could not read the address of oauth2-proxy:\n${found.output}`);
		const route = async (what: "add" | "del") => {
			// Any image with `ip` will do, and this one is already here.
			const { output, status } = await this.runContainer(
				`route-${what}`,
				[
					"--cap-add", "NET_ADMIN", "--network", `container:${this.serviceContainer(this.provider.service)}`, "--entrypoint", "ip",
					testCaddyImage(), "route", what, "blackhole", `${address}/32`,
				],
				{ removeOnExit: true },
			);
			if (status !== 0) throw new Error(`could not ${what} the route that silences the provider:\n${output}`);
		};
		await route("add");
		return () => route("del");
	}

	// How long the mock provider's access tokens live, from the next one on.
	async setAccessTokenLife(seconds: number): Promise<void> {
		const { status } = await fetch(`${this.published(PROVIDER_ORIGIN)}/test/access-token-seconds?${seconds}`, { method: "POST" });
		if (status !== 204) throw new Error(`the mock provider answered ${status} to a new access token life`);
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
			signal: AbortSignal.timeout(10000),
			...init,
			headers,
			redirect: "manual",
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

	// Opens the Broadcast Page, signs in at the provider, and comes back. Returns
	// the callback's response, which carries the session cookie.
	async signIn(): Promise<Response> {
		const toProvider = await this.request("/");
		if (toProvider.status !== 302) throw new Error(`the Broadcast Page answered ${toProvider.status}, not a redirect to the provider`);
		return this.request(await this.#stack.provider.approve(this, toProvider.headers.get("location")!));
	}
}
