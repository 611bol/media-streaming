import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanTestResources,
	formatCleanReport,
	parseCleanArgs,
	type RunDocker,
} from "../scripts/test-clean";
import {
	COMPOSE_FILES,
	composeEnv,
	defaultLifecycle,
	docker,
	type DockerStreamResult,
	ensureTestCaddyImage,
	mediamtxImage,
	nextStackProject,
	nonEmptyLines,
	pidIsAlive,
	type RegisteredStack,
	removeAndUnregisterContainer,
	ROOT,
	run,
	TEST_CADDY_IMAGE_PREFIX,
	TEST_LABEL_KEY,
	TEST_LABEL_VALUE,
	TEST_OWNER_PID_LABEL,
	TEST_WORKTREE_LABEL,
	testCaddyImage,
	testLabelArgs,
	uniqueContainerName,
	unregisterTestContainer,
	withRegisteredContainer,
	withRegisteredStack,
} from "./helpers";

interface FakeContainer {
	id: string;
	name: string;
	image: string;
	isTest?: boolean;
	project?: string;
	workingDir?: string;
	worktree?: string;
	ownerPid?: string;
}

interface FakeNetwork {
	id: string;
	name: string;
	isTest?: boolean;
	project?: string;
	worktree?: string;
	ownerPid?: string;
}

interface FakeVolume {
	name: string;
	isTest?: boolean;
	project?: string;
	worktree?: string;
	ownerPid?: string;
}

interface FakeImage {
	id: string;
	repository: string;
	tag: string;
}

interface FakeDockerState {
	containers: FakeContainer[];
	networks?: FakeNetwork[];
	volumes?: FakeVolume[];
	images?: FakeImage[];
}

function createFakeDocker(initial: FakeDockerState): {
	runDocker: RunDocker;
	calls: string[][];
	containers: FakeContainer[];
	networks: FakeNetwork[];
	volumes: FakeVolume[];
	images: FakeImage[];
} {
	const containers = [...initial.containers];
	const networks = [...(initial.networks ?? [])];
	const volumes = [...(initial.volumes ?? [])];
	const images = [...(initial.images ?? [])];
	const calls: string[][] = [];

	const ok = (stdout = ""): DockerStreamResult => ({ stdout, stderr: "", status: 0 });

	const filterByProject = <T extends { project?: string }>(items: T[], args: string[]): T[] => {
		const prefix = "label=com.docker.compose.project=";
		const projFilter = args.find((a) => a.startsWith(prefix));
		if (!projFilter) return items;
		const project = projFilter.slice(prefix.length);
		return items.filter((item) => item.project === project);
	};

	const runDocker: RunDocker = async (args) => {
		calls.push(args);

		if (args[0] === "ps") {
			const testOnly = args.includes(`label=${TEST_LABEL_KEY}=${TEST_LABEL_VALUE}`);
			let list = testOnly ? containers.filter((c) => c.isTest !== false) : containers;
			list = filterByProject(list, args);
			const formatIdx = args.indexOf("--format");
			const fmt = formatIdx >= 0 ? args[formatIdx + 1] : "";
			if (fmt === "{{.Image}}") {
				return ok(list.map((c) => c.image).join("\n"));
			}
			const lines = list.map((c) =>
				JSON.stringify({
					id: c.id,
					name: c.name,
					image: c.image,
					project: c.project ?? "",
					workingDir: c.workingDir ?? "",
					worktree: c.worktree ?? "",
					ownerPid: c.ownerPid ?? "",
					testLabel: c.isTest === false ? "" : TEST_LABEL_VALUE,
				}),
			);
			return ok(lines.join("\n"));
		}

		if (args[0] === "rm") {
			const targets = args.filter((a, i) => i > 0 && !a.startsWith("-"));
			for (const t of targets) {
				const idx = containers.findIndex((c) => c.id === t || c.name === t);
				if (idx >= 0) containers.splice(idx, 1);
			}
			return ok();
		}

		if (args[0] === "compose" && args.includes("down")) {
			const pIdx = args.indexOf("-p");
			const project = pIdx >= 0 ? args[pIdx + 1] : "";
			for (let i = containers.length - 1; i >= 0; i--) {
				if (containers[i].project === project) containers.splice(i, 1);
			}
			for (let i = networks.length - 1; i >= 0; i--) {
				if (networks[i].project === project) networks.splice(i, 1);
			}
			for (let i = volumes.length - 1; i >= 0; i--) {
				if (volumes[i].project === project) volumes.splice(i, 1);
			}
			return ok();
		}

		if (args[0] === "network" && args[1] === "ls") {
			const testOnly = args.includes(`label=${TEST_LABEL_KEY}=${TEST_LABEL_VALUE}`);
			let list = testOnly ? networks.filter((n) => n.isTest !== false) : networks;
			list = filterByProject(list, args);
			const lines = list.map((n) =>
				JSON.stringify({
					id: n.id,
					name: n.name,
					project: n.project ?? "",
					worktree: n.worktree ?? "",
					ownerPid: n.ownerPid ?? "",
					testLabel: n.isTest === false ? "" : TEST_LABEL_VALUE,
				}),
			);
			return ok(lines.join("\n"));
		}

		if (args[0] === "network" && args[1] === "rm") {
			const targets = args.slice(2);
			for (const t of targets) {
				const idx = networks.findIndex((n) => n.name === t || n.id === t);
				if (idx >= 0) networks.splice(idx, 1);
			}
			return ok();
		}

		if (args[0] === "volume" && args[1] === "ls") {
			const testOnly = args.includes(`label=${TEST_LABEL_KEY}=${TEST_LABEL_VALUE}`);
			let list = testOnly ? volumes.filter((v) => v.isTest !== false) : volumes;
			list = filterByProject(list, args);
			const lines = list.map((v) =>
				JSON.stringify({
					name: v.name,
					project: v.project ?? "",
					worktree: v.worktree ?? "",
					ownerPid: v.ownerPid ?? "",
					testLabel: v.isTest === false ? "" : TEST_LABEL_VALUE,
				}),
			);
			return ok(lines.join("\n"));
		}

		if (args[0] === "volume" && args[1] === "rm") {
			const targets = args.slice(2);
			for (const t of targets) {
				const idx = volumes.findIndex((v) => v.name === t);
				if (idx >= 0) volumes.splice(idx, 1);
			}
			return ok();
		}

		if (args[0] === "images") {
			const repoFilter = args[args.length - 1];
			const list = images.filter((img) => img.repository === repoFilter);
			const lines = list.map((img) =>
				JSON.stringify({
					id: img.id,
					repository: img.repository,
					tag: img.tag,
				}),
			);
			return ok(lines.join("\n"));
		}

		if (args[0] === "rmi") {
			const target = args[1];
			const idx = images.findIndex((img) => `${img.repository}:${img.tag}` === target);
			if (idx >= 0) images.splice(idx, 1);
			return ok();
		}

		throw new Error(`unexpected docker command in fake: docker ${args.join(" ")}`);
	};

	return { runDocker, calls, containers, networks, volumes, images };
}

describe("parseCleanArgs", () => {
	test("defaults to dead-PID cleanup only with no flags", () => {
		expect(parseCleanArgs([])).toEqual({
			help: false,
			worktree: false,
			all: false,
			images: false,
		});
	});

	test("accepts --worktree, --all, --images, and combinations", () => {
		expect(parseCleanArgs(["--worktree"])).toEqual({
			help: false,
			worktree: true,
			all: false,
			images: false,
		});
		expect(parseCleanArgs(["--all", "--images"])).toEqual({
			help: false,
			worktree: false,
			all: true,
			images: true,
		});
		expect(parseCleanArgs(["--worktree", "--images"])).toEqual({
			help: false,
			worktree: true,
			all: false,
			images: true,
		});
	});

	test("accepts --help and -h", () => {
		expect(parseCleanArgs(["--help"]).help).toBe(true);
		expect(parseCleanArgs(["-h"]).help).toBe(true);
	});

	test("rejects unknown flags and unexpected positional arguments", () => {
		expect(() => parseCleanArgs(["--bogus"])).toThrow(/unknown/i);
		expect(() => parseCleanArgs(["extra"])).toThrow(/unknown/i);
	});
});

describe("cleanTestResources — default mode (dead-PID reaping)", () => {
	test("reaps dead-PID stacks, standalone containers, networks, and volumes while keeping live and manual stacks", async () => {
		const fake = createFakeDocker({
			containers: [
				// Production non-test container (must never be touched)
				{ id: "prod1", name: "caddy", image: "media-streaming-caddy:cloudflare", isTest: false, project: "media-streaming" },
				// Dead-PID stack in current worktree + attached standalone tone container
				{
					id: "dead-caddy",
					name: "ms-test-aaaa-9001-1-caddy-1",
					image: "media-streaming-caddy:test-111111111111",
					project: "ms-test-aaaa-9001-1",
					workingDir: "/wt/current",
					worktree: "/wt/current",
					ownerPid: "9001",
				},
				{
					id: "dead-tone",
					name: "ms-test-aaaa-9001-1-tone",
					image: "bluenviron/mediamtx:1-ffmpeg",
					worktree: "/wt/current",
					ownerPid: "9001",
				},
				// Dead-PID stack in another worktree (still reaped in default mode)
				{
					id: "dead-other",
					name: "ms-test-bbbb-9002-1-caddy-1",
					image: "media-streaming-caddy:test-111111111111",
					project: "ms-test-bbbb-9002-1",
					workingDir: "/wt/other",
					worktree: "/wt/other",
					ownerPid: "9002",
				},
				// Live-PID stack in another worktree (must NOT be touched)
				{
					id: "live-other",
					name: "ms-test-bbbb-4242-1-caddy-1",
					image: "media-streaming-caddy:test-111111111111",
					project: "ms-test-bbbb-4242-1",
					workingDir: "/wt/other",
					worktree: "/wt/other",
					ownerPid: "4242",
				},
				// Live-PID standalone container in current worktree (must NOT be touched)
				{
					id: "live-standalone",
					name: "ms-test-aaaa-4242-config",
					image: "bluenviron/mediamtx:1-ffmpeg",
					worktree: "/wt/current",
					ownerPid: "4242",
				},
				// Manual test-overlay stack in current worktree (empty PID — must NOT be touched)
				{
					id: "manual-caddy",
					name: "current-caddy-1",
					image: "media-streaming-caddy:test",
					project: "current",
					workingDir: "/wt/current",
					worktree: "",
					ownerPid: "",
				},
			],
			networks: [
				{ id: "n-prod", name: "media-streaming_default", isTest: false, project: "media-streaming" },
				{ id: "n-dead-orphan", name: "ms-test-aaaa-9003-1_default", project: "ms-test-aaaa-9003-1", worktree: "/wt/current", ownerPid: "9003" },
				{ id: "n-live", name: "ms-test-bbbb-4242-1_default", project: "ms-test-bbbb-4242-1", worktree: "/wt/other", ownerPid: "4242" },
				{ id: "n-manual", name: "current_default", project: "current", worktree: "", ownerPid: "" },
			],
			volumes: [
				{ name: "media-streaming_caddy_data", isTest: false, project: "media-streaming" },
				{ name: "ms-test-aaaa-9003-1_web_dist", project: "ms-test-aaaa-9003-1", worktree: "/wt/current", ownerPid: "9003" },
				{ name: "ms-test-bbbb-4242-1_web_dist", project: "ms-test-bbbb-4242-1", worktree: "/wt/other", ownerPid: "4242" },
				{ name: "current_web_dist", project: "current", worktree: "", ownerPid: "" },
			],
		});

		const report = await cleanTestResources(
			{ worktree: false, all: false, images: false },
			{
				runDocker: fake.runDocker,
				isPidAlive: (pid) => pid === 4242,
				currentWorktree: "/wt/current",
				currentCaddyImage: "media-streaming-caddy:test-111111111111",
				normalizePath: (p) => p.replace(/\/+$/, ""),
			},
		);

		expect(report.errors).toEqual([]);
		expect(report.removedProjects.sort()).toEqual(["ms-test-aaaa-9001-1", "ms-test-bbbb-9002-1"]);
		expect(report.removedContainers).toEqual(["ms-test-aaaa-9001-1-tone"]);
		expect(report.removedNetworks).toEqual(["ms-test-aaaa-9003-1_default"]);
		expect(report.removedVolumes).toEqual(["ms-test-aaaa-9003-1_web_dist"]);

		// Remaining containers must be production, live-other, live-standalone, and manual-caddy.
		expect(fake.containers.map((c) => c.id).sort()).toEqual([
			"live-other",
			"live-standalone",
			"manual-caddy",
			"prod1",
		]);
		expect(fake.networks.map((n) => n.name).sort()).toEqual([
			"current_default",
			"media-streaming_default",
			"ms-test-bbbb-4242-1_default",
		]);
		expect(fake.volumes.map((v) => v.name).sort()).toEqual([
			"current_web_dist",
			"media-streaming_caddy_data",
			"ms-test-bbbb-4242-1_web_dist",
		]);

		// Standalone container removal must run BEFORE compose down so project networks can detach cleanly.
		const rmIdx = fake.calls.findIndex((c) => c[0] === "rm");
		const downIdx = fake.calls.findIndex((c) => c[0] === "compose" && c.includes("down"));
		expect(rmIdx).toBeGreaterThanOrEqual(0);
		expect(downIdx).toBeGreaterThan(rmIdx);
	});

	test("does not tear down a Compose project if any container in it is live or manual", async () => {
		const fake = createFakeDocker({
			containers: [
				{
					id: "mixed-dead",
					name: "mixed-web-build-1",
					image: "oven/bun:1",
					project: "mixed-proj",
					worktree: "/wt/current",
					ownerPid: "9001",
				},
				{
					id: "mixed-live",
					name: "mixed-caddy-1",
					image: "media-streaming-caddy:test-111111111111",
					project: "mixed-proj",
					worktree: "/wt/current",
					ownerPid: "4242",
				},
			],
		});

		const report = await cleanTestResources(
			{ worktree: false, all: false, images: false },
			{
				runDocker: fake.runDocker,
				isPidAlive: (pid) => pid === 4242,
				currentWorktree: "/wt/current",
				currentCaddyImage: "media-streaming-caddy:test-111111111111",
				normalizePath: (p) => p.replace(/\/+$/, ""),
			},
		);

		expect(report.removedProjects).toEqual([]);
		expect(report.skippedProjects).toEqual(["mixed-proj"]);
		expect(fake.containers).toHaveLength(2);
	});
});

describe("cleanTestResources — --worktree and --all", () => {
	test("--worktree removes current-worktree live + manual stacks and dead-PID orphans, leaving other worktrees untouched", async () => {
		const fake = createFakeDocker({
			containers: [
				{ id: "prod1", name: "caddy", image: "media-streaming-caddy:cloudflare", isTest: false, project: "media-streaming" },
				// Current worktree live automated stack
				{
					id: "cur-live",
					name: "ms-test-cur-4242-1-caddy-1",
					image: "media-streaming-caddy:test-111111111111",
					project: "ms-test-cur-4242-1",
					workingDir: "/wt/current",
					worktree: "/wt/current",
					ownerPid: "4242",
				},
				// Current worktree live standalone container
				{
					id: "cur-standalone",
					name: "ms-test-cur-4242-chrome",
					image: "zenika/alpine-chrome",
					worktree: "/symlink/to/current/",
					ownerPid: "4242",
				},
				// Current worktree manual test-overlay stack (empty worktree/pid, matched via workingDir)
				{
					id: "cur-manual",
					name: "manual-cur-caddy-1",
					image: "media-streaming-caddy:test",
					project: "manual-cur",
					workingDir: "/symlink/to/current",
					worktree: "",
					ownerPid: "",
				},
				// Other worktree dead-PID stack (still reaped because --worktree includes dead-PID cleanup)
				{
					id: "other-dead",
					name: "ms-test-oth-9001-1-caddy-1",
					image: "media-streaming-caddy:test-111111111111",
					project: "ms-test-oth-9001-1",
					workingDir: "/wt/other",
					worktree: "/wt/other",
					ownerPid: "9001",
				},
				// Other worktree live-PID stack (must stay)
				{
					id: "other-live",
					name: "ms-test-oth-4242-1-caddy-1",
					image: "media-streaming-caddy:test-111111111111",
					project: "ms-test-oth-4242-1",
					workingDir: "/wt/other",
					worktree: "/wt/other",
					ownerPid: "4242",
				},
				// Other worktree manual stack (must stay)
				{
					id: "other-manual",
					name: "manual-other-caddy-1",
					image: "media-streaming-caddy:test",
					project: "manual-other",
					workingDir: "/wt/other",
					worktree: "",
					ownerPid: "",
				},
			],
			networks: [
				{ id: "n-cur-orphan", name: "ms-test-cur-orphan_default", project: "ms-test-cur-orphan", worktree: "/wt/current", ownerPid: "4242" },
				{ id: "n-other-live", name: "ms-test-oth-4242-1_default", project: "ms-test-oth-4242-1", worktree: "/wt/other", ownerPid: "4242" },
			],
			volumes: [
				{ name: "ms-test-cur-orphan_web_dist", project: "ms-test-cur-orphan", worktree: "/wt/current", ownerPid: "4242" },
				{ name: "ms-test-oth-4242-1_web_dist", project: "ms-test-oth-4242-1", worktree: "/wt/other", ownerPid: "4242" },
			],
		});

		const normalize = (p: string) =>
			p.replace(/\/+$/, "").replace(/^\/symlink\/to\/current$/, "/wt/current");

		const report = await cleanTestResources(
			{ worktree: true, all: false, images: false },
			{
				runDocker: fake.runDocker,
				isPidAlive: (pid) => pid === 4242,
				currentWorktree: "/wt/current",
				currentCaddyImage: "media-streaming-caddy:test-111111111111",
				normalizePath: normalize,
			},
		);

		expect(report.errors).toEqual([]);
		expect(report.removedProjects.sort()).toEqual([
			"manual-cur",
			"ms-test-cur-4242-1",
			"ms-test-oth-9001-1",
		]);
		expect(report.removedContainers).toEqual(["ms-test-cur-4242-chrome"]);
		expect(report.removedNetworks).toEqual(["ms-test-cur-orphan_default"]);
		expect(report.removedVolumes).toEqual(["ms-test-cur-orphan_web_dist"]);

		expect(fake.containers.map((c) => c.id).sort()).toEqual([
			"other-live",
			"other-manual",
			"prod1",
		]);
		expect(fake.networks.map((n) => n.name)).toEqual(["ms-test-oth-4242-1_default"]);
		expect(fake.volumes.map((v) => v.name)).toEqual(["ms-test-oth-4242-1_web_dist"]);
	});

	test("--all tears down every mediastreaming.test=true stack, container, network, and volume across all worktrees without touching production", async () => {
		const fake = createFakeDocker({
			containers: [
				{ id: "prod1", name: "caddy", image: "media-streaming-caddy:cloudflare", isTest: false, project: "media-streaming" },
				{ id: "cur-live", name: "cur-caddy-1", image: "media-streaming-caddy:test-111111111111", project: "p-cur", worktree: "/wt/current", ownerPid: "4242" },
				{ id: "other-live", name: "oth-caddy-1", image: "media-streaming-caddy:test-111111111111", project: "p-oth", worktree: "/wt/other", ownerPid: "4242" },
				{ id: "other-manual", name: "man-caddy-1", image: "media-streaming-caddy:test", project: "p-man", workingDir: "/wt/other", worktree: "", ownerPid: "" },
				{ id: "other-standalone", name: "oth-tone", image: "bluenviron/mediamtx:1-ffmpeg", worktree: "/wt/other", ownerPid: "4242" },
			],
			networks: [
				{ id: "n-prod", name: "media-streaming_default", isTest: false, project: "media-streaming" },
				{ id: "n-test", name: "orphan-test_default", project: "orphan-test", worktree: "/wt/third", ownerPid: "" },
			],
			volumes: [
				{ name: "media-streaming_caddy_data", isTest: false, project: "media-streaming" },
				{ name: "orphan-test_web_dist", project: "orphan-test", worktree: "/wt/third", ownerPid: "" },
			],
		});

		const report = await cleanTestResources(
			{ worktree: false, all: true, images: false },
			{
				runDocker: fake.runDocker,
				isPidAlive: () => true,
				currentWorktree: "/wt/current",
				currentCaddyImage: "media-streaming-caddy:test-111111111111",
				normalizePath: (p) => p.replace(/\/+$/, ""),
			},
		);

		expect(report.errors).toEqual([]);
		expect(report.removedProjects.sort()).toEqual(["p-cur", "p-man", "p-oth"]);
		expect(report.removedContainers).toEqual(["oth-tone"]);
		expect(report.removedNetworks).toEqual(["orphan-test_default"]);
		expect(report.removedVolumes).toEqual(["orphan-test_web_dist"]);

		// Only production resources remain.
		expect(fake.containers.map((c) => c.id)).toEqual(["prod1"]);
		expect(fake.networks.map((n) => n.name)).toEqual(["media-streaming_default"]);
		expect(fake.volumes.map((v) => v.name)).toEqual(["media-streaming_caddy_data"]);
	});
});

describe("cleanTestResources — --images", () => {
	test("--images prunes unused media-streaming-caddy:test-* tags, preserves current worktree hash, in-use tags, :test, and :cloudflare", async () => {
		const fake = createFakeDocker({
			containers: [
				{ id: "prod1", name: "caddy", image: "media-streaming-caddy:cloudflare", isTest: false, project: "media-streaming" },
				// Live test container referencing an older tag — that tag must stay
				{
					id: "live-old",
					name: "ms-test-oth-4242-1-caddy-1",
					image: "media-streaming-caddy:test-222222222222",
					project: "ms-test-oth-4242-1",
					worktree: "/wt/other",
					ownerPid: "4242",
				},
				// Dead test container referencing a stale tag — reaped first, so its tag becomes unused and gets pruned
				{
					id: "dead-stale",
					name: "ms-test-oth-9001-1-caddy-1",
					image: "media-streaming-caddy:test-333333333333",
					project: "ms-test-oth-9001-1",
					worktree: "/wt/other",
					ownerPid: "9001",
				},
				// Container referencing an image by raw sha256 ID whose only tag is test-555555555555
				{
					id: "raw-id-holder",
					name: "custom-holder",
					image: "sha256:5555555555555555555555555555555555555555555555555555555555555555",
					isTest: false,
				},
			],
			images: [
				{ id: "sha256:prod0000", repository: "media-streaming-caddy", tag: "cloudflare" },
				{ id: "sha256:manual00", repository: "media-streaming-caddy", tag: "test" },
				{ id: "sha256:11111111", repository: "media-streaming-caddy", tag: "test-111111111111" }, // current worktree hash
				{ id: "sha256:22222222", repository: "media-streaming-caddy", tag: "test-222222222222" }, // in use by live-old
				{ id: "sha256:22222222", repository: "media-streaming-caddy", tag: "test-alias0000000" }, // unused alias sharing sha with live-old
				{ id: "sha256:33333333", repository: "media-streaming-caddy", tag: "test-333333333333" }, // freed when dead-stale is reaped
				{ id: "sha256:44444444", repository: "media-streaming-caddy", tag: "test-444444444444" }, // unused
				{
					id: "sha256:5555555555555555555555555555555555555555555555555555555555555555",
					repository: "media-streaming-caddy",
					tag: "test-555555555555",
				}, // sole tag for raw-id-holder
			],
		});

		const report = await cleanTestResources(
			{ worktree: false, all: false, images: true },
			{
				runDocker: fake.runDocker,
				isPidAlive: (pid) => pid === 4242,
				currentWorktree: "/wt/current",
				currentCaddyImage: "media-streaming-caddy:test-111111111111",
				normalizePath: (p) => p.replace(/\/+$/, ""),
			},
		);

		expect(report.errors).toEqual([]);
		expect(report.removedProjects).toEqual(["ms-test-oth-9001-1"]);
		expect(report.removedImages.sort()).toEqual([
			"media-streaming-caddy:test-333333333333",
			"media-streaming-caddy:test-444444444444",
			"media-streaming-caddy:test-alias0000000",
		]);
		expect(fake.images.map((i) => `${i.repository}:${i.tag}`).sort()).toEqual([
			"media-streaming-caddy:cloudflare",
			"media-streaming-caddy:test",
			"media-streaming-caddy:test-111111111111",
			"media-streaming-caddy:test-222222222222",
			"media-streaming-caddy:test-555555555555",
		]);
	});

	test("--all --images also removes the current worktree's content-hashed tag when unused, while never removing :cloudflare or :test", async () => {
		const fake = createFakeDocker({
			containers: [
				{ id: "prod1", name: "caddy", image: "media-streaming-caddy:cloudflare", isTest: false, project: "media-streaming" },
				// Live test container using current worktree's tag — torn down by --all before image pruning
				{
					id: "cur-live",
					name: "ms-test-cur-4242-1-caddy-1",
					image: "media-streaming-caddy:test-111111111111",
					project: "ms-test-cur-4242-1",
					worktree: "/wt/current",
					ownerPid: "4242",
				},
				// Non-test container using a test-* tag — must still block removing that tag
				{
					id: "external-user",
					name: "external-caddy",
					image: "media-streaming-caddy:test-999999999999",
					isTest: false,
				},
			],
			images: [
				{ id: "sha256:prod0000", repository: "media-streaming-caddy", tag: "cloudflare" },
				{ id: "sha256:manual00", repository: "media-streaming-caddy", tag: "test" },
				{ id: "sha256:11111111", repository: "media-streaming-caddy", tag: "test-111111111111" },
				{ id: "sha256:99999999", repository: "media-streaming-caddy", tag: "test-999999999999" },
			],
		});

		const report = await cleanTestResources(
			{ worktree: false, all: true, images: true },
			{
				runDocker: fake.runDocker,
				isPidAlive: () => true,
				currentWorktree: "/wt/current",
				currentCaddyImage: "media-streaming-caddy:test-111111111111",
				normalizePath: (p) => p.replace(/\/+$/, ""),
			},
		);

		expect(report.errors).toEqual([]);
		expect(report.removedProjects).toEqual(["ms-test-cur-4242-1"]);
		expect(report.removedImages).toEqual(["media-streaming-caddy:test-111111111111"]);
		expect(fake.images.map((i) => `${i.repository}:${i.tag}`).sort()).toEqual([
			"media-streaming-caddy:cloudflare",
			"media-streaming-caddy:test",
			"media-streaming-caddy:test-999999999999",
		]);
	});
});

describe("cleanTestResources — H3 mixed-project guard, H4 scope filtering, and J6 report formatting", () => {
	for (const mode of [
		{ label: "default", options: { worktree: false, all: false, images: false } },
		{ label: "--worktree", options: { worktree: true, all: false, images: false } },
		{ label: "--all", options: { worktree: false, all: true, images: false } },
	]) {
		test(`H3 (${mode.label}): refuses compose down -v when a project mixes test containers with an unlabeled production container`, async () => {
			const fake = createFakeDocker({
				containers: [
					{
						id: "prod-caddy",
						name: "caddy",
						image: "media-streaming-caddy:cloudflare",
						isTest: false,
						project: "media-streaming",
					},
					{
						id: "test-leak",
						name: "media-streaming-mediamtx-1",
						image: "bluenviron/mediamtx:1-ffmpeg",
						isTest: true,
						project: "media-streaming",
						workingDir: "/wt/current",
						worktree: "/wt/current",
						ownerPid: "9001",
					},
				],
				volumes: [
					{ name: "media-streaming_caddy_data", isTest: false, project: "media-streaming" },
				],
			});

			const report = await cleanTestResources(mode.options, {
				runDocker: fake.runDocker,
				isPidAlive: () => false,
				currentWorktree: "/wt/current",
				normalizePath: (p) => p.replace(/\/+$/, ""),
			});

			expect(report.removedProjects).toEqual([]);
			expect(fake.calls.some((c) => c[0] === "compose" && c.includes("down"))).toBe(false);
			expect(fake.containers.map((c) => c.id).sort()).toEqual(["prod-caddy", "test-leak"]);
			expect(fake.volumes.map((v) => v.name)).toEqual(["media-streaming_caddy_data"]);
			expect(report.skippedProjects.some((entry) => entry.includes("media-streaming") && /mixed project/i.test(entry))).toBe(true);
		});

		test(`H3 (${mode.label}): refuses compose down -v when a project has test containers but shares an unlabeled production volume (media-streaming_caddy_data)`, async () => {
			const fake = createFakeDocker({
				containers: [
					{
						id: "test-only-in-prod-proj",
						name: "media-streaming-caddy-1",
						image: "media-streaming-caddy:test",
						isTest: true,
						project: "media-streaming",
						workingDir: "/wt/current",
						worktree: "/wt/current",
						ownerPid: "9001",
					},
				],
				volumes: [
					{ name: "media-streaming_caddy_data", isTest: false, project: "media-streaming" },
				],
				networks: [
					{ id: "n-test", name: "media-streaming_default", isTest: true, project: "media-streaming", worktree: "/wt/current", ownerPid: "9001" },
				],
			});

			const report = await cleanTestResources(mode.options, {
				runDocker: fake.runDocker,
				isPidAlive: () => false,
				currentWorktree: "/wt/current",
				normalizePath: (p) => p.replace(/\/+$/, ""),
			});

			expect(report.removedProjects).toEqual([]);
			expect(fake.calls.some((c) => c[0] === "compose" && c.includes("down"))).toBe(false);
			expect(fake.volumes.map((v) => v.name)).toEqual(["media-streaming_caddy_data"]);
			expect(report.skippedProjects.some((entry) => entry.includes("media-streaming") && /mixed project/i.test(entry))).toBe(true);
		});
	}

	test("H4: scope filters limit reaping and image pruning strictly to matching prefixes", async () => {
		const fake = createFakeDocker({
			containers: [
				{
					id: "mine-proj",
					name: "scopeA-proj-caddy-1",
					image: "media-streaming-caddy:test-scopeA-1",
					project: "scopeA-proj",
					worktree: "/wt/current",
					ownerPid: "9001",
				},
				{
					id: "other-proj",
					name: "scopeB-proj-caddy-1",
					image: "media-streaming-caddy:test-scopeB-1",
					project: "scopeB-proj",
					worktree: "/wt/current",
					ownerPid: "9002",
				},
				{
					id: "mine-standalone",
					name: "scopeA-standalone",
					image: "bluenviron/mediamtx:1-ffmpeg",
					worktree: "/wt/current",
					ownerPid: "9001",
				},
				{
					id: "other-standalone",
					name: "scopeB-standalone",
					image: "bluenviron/mediamtx:1-ffmpeg",
					worktree: "/wt/current",
					ownerPid: "9002",
				},
			],
			networks: [
				{ id: "na", name: "scopeA-orphan_default", project: "scopeA-orphan", worktree: "/wt/current", ownerPid: "9001" },
				{ id: "nb", name: "scopeB-orphan_default", project: "scopeB-orphan", worktree: "/wt/current", ownerPid: "9002" },
			],
			volumes: [
				{ name: "scopeA-orphan_web_dist", project: "scopeA-orphan", worktree: "/wt/current", ownerPid: "9001" },
				{ name: "scopeB-orphan_web_dist", project: "scopeB-orphan", worktree: "/wt/current", ownerPid: "9002" },
			],
			images: [
				{ id: "sha256:aaa1", repository: "media-streaming-caddy", tag: "test-scopeA-unused" },
				{ id: "sha256:bbb1", repository: "media-streaming-caddy", tag: "test-scopeB-unused" },
			],
		});

		const report = await cleanTestResources(
			{ worktree: false, all: false, images: true },
			{
				runDocker: fake.runDocker,
				isPidAlive: () => false,
				currentWorktree: "/wt/current",
				currentCaddyImage: "media-streaming-caddy:test-current",
				normalizePath: (p) => p.replace(/\/+$/, ""),
				scope: {
					projectPrefix: "scopeA-",
					containerPrefix: "scopeA-",
					imagePrefix: "media-streaming-caddy:test-scopeA-",
				},
			},
		);

		expect(report.removedProjects).toEqual(["scopeA-proj"]);
		expect(report.removedContainers).toEqual(["scopeA-standalone"]);
		expect(report.removedNetworks).toEqual(["scopeA-orphan_default"]);
		expect(report.removedVolumes).toEqual(["scopeA-orphan_web_dist"]);
		expect(report.removedImages).toEqual(["media-streaming-caddy:test-scopeA-unused"]);

		// Everything outside scopeA must remain completely untouched.
		expect(fake.containers.map((c) => c.id).sort()).toEqual(["other-proj", "other-standalone"]);
		expect(fake.networks.map((n) => n.name)).toEqual(["scopeB-orphan_default"]);
		expect(fake.volumes.map((v) => v.name)).toEqual(["scopeB-orphan_web_dist"]);
		expect(fake.images.map((i) => `${i.repository}:${i.tag}`)).toEqual(["media-streaming-caddy:test-scopeB-unused"]);
	});

	test("J6: formatCleanReport prints skipped resources alongside removed ones", () => {
		const output = formatCleanReport({
			removedProjects: ["ms-test-dead-1"],
			removedContainers: [],
			removedNetworks: [],
			removedVolumes: [],
			removedImages: [],
			skippedProjects: ["media-streaming (mixed project: contains non-test resources)"],
			skippedContainers: ["ms-test-live-tone"],
			skippedImages: ["media-streaming-caddy:test-111111111111"],
			warnings: [],
			errors: [],
		});
		expect(output).toContain("removed compose projects (1): ms-test-dead-1");
		expect(output).toContain("skipped compose projects (1): media-streaming (mixed project: contains non-test resources)");
		expect(output).toContain("skipped containers (1): ms-test-live-tone");
		expect(output).toContain("skipped images (1): media-streaming-caddy:test-111111111111");
	});
});

async function makeDeadPid(): Promise<string> {
	const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
	await proc.exited;
	if (pidIsAlive(proc.pid)) {
		throw new Error(`expected exited child PID ${proc.pid} to be dead`);
	}
	return String(proc.pid);
}

async function containerExists(name: string): Promise<boolean> {
	return (await docker(["inspect", "--type", "container", name])).status === 0;
}

async function networkExists(name: string): Promise<boolean> {
	return (await docker(["network", "inspect", name])).status === 0;
}

async function volumeExists(name: string): Promise<boolean> {
	return (await docker(["volume", "inspect", name])).status === 0;
}

async function imageExists(ref: string): Promise<boolean> {
	return (await docker(["image", "inspect", ref])).status === 0;
}

async function projectContainerIds(project: string): Promise<string[]> {
	const res = await docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`]);
	if (res.status !== 0) return [];
	return nonEmptyLines(res.output);
}

function createCleanStack(project: string): RegisteredStack {
	const composeArgs = ["compose", "-p", project];
	return {
		project,
		composeArgs,
		reaperEnv: () => ({}),
		async down() {
			const res = await docker([...composeArgs, "down", "-v", "--remove-orphans"]);
			if (res.status !== 0) {
				throw new Error(`failed to tear down clean test project ${project}:\n${res.output}`);
			}
			defaultLifecycle.unregisterStack(project);
		},
	};
}

async function teardownCleanStack(stack: RegisteredStack): Promise<void> {
	await stack.down().catch(() => {});
}

describe("bun run test:clean — CLI and real Docker integration", () => {
	test("CLI supports --help and rejects unknown flags with non-zero exit", async () => {
		const help = await run("bun", ["run", "test:clean", "--help"]);
		expect(help.status).toBe(0);
		expect(help.output).toContain("--worktree");
		expect(help.output).toContain("--all");
		expect(help.output).toContain("--images");

		const bad = await run("bun", ["run", "test:clean", "--definitely-not-a-flag"]);
		expect(bad.status).not.toBe(0);
		expect(bad.output).toMatch(/unknown/i);
		expect(bad.output).toContain("usage:");
	});

	test("default mode reaps dead-PID stacks and standalone containers while preserving live and manual stacks", async () => {
		await ensureTestCaddyImage();
		const deadPid = await makeDeadPid();
		const livePid = String(process.pid);
		const mediaImg = mediamtxImage();

		const runPrefix = `${nextStackProject()}-`;
		const deadProject = `${runPrefix}dead`;
		const liveProject = `${runPrefix}live`;
		const manualProject = `${runPrefix}manual`;
		const deadStack = createCleanStack(deadProject);
		const liveStack = createCleanStack(liveProject);
		const manualStack = createCleanStack(manualProject);
		const deadStandalone = uniqueContainerName("clean-dead-standalone", `${runPrefix}ctr`);

		try {
			// Register every real fixture with defaultLifecycle BEFORE creation and
			// bracket creation so SIGINT/SIGKILL always cleans up even manual fixtures (H5/R2).
			const deadEnv = composeEnv({ TEST_OWNER_PID: deadPid });
			await withRegisteredStack(deadStack, async () => {
				const upDead = await docker(
					["compose", "-p", deadProject, ...COMPOSE_FILES, "up", "-d", "--no-deps", "mediamtx"],
					deadEnv,
				);
				expect(upDead.status).toBe(0);
				const createDeadCaddy = await docker(
					["compose", "-p", deadProject, ...COMPOSE_FILES, "up", "--no-start", "--no-deps", "caddy"],
					deadEnv,
				);
				expect(createDeadCaddy.status).toBe(0);
			});

			const runDeadStandalone = await withRegisteredContainer(deadStandalone, () =>
				docker([
					"run",
					"-d",
					"--name",
					deadStandalone,
					"--network",
					`${deadProject}_default`,
					...testLabelArgs({ ownerPid: deadPid }),
					"--entrypoint",
					"sh",
					mediaImg,
					"-c",
					"trap 'exit 0' TERM INT; sleep 120 & wait",
				]),
			);
			expect(runDeadStandalone.status).toBe(0);

			// 2. Live-PID Compose stack (must remain untouched)
			const upLive = await withRegisteredStack(liveStack, () =>
				docker(
					["compose", "-p", liveProject, ...COMPOSE_FILES, "up", "-d", "--no-deps", "mediamtx"],
					composeEnv({ TEST_OWNER_PID: livePid }),
				),
			);
			expect(upLive.status).toBe(0);

			// 3. Manual test-overlay stack (empty worktree & empty owner PID — must remain untouched)
			const upManual = await withRegisteredStack(manualStack, () =>
				docker(
					["compose", "-p", manualProject, ...COMPOSE_FILES, "up", "-d", "--no-deps", "mediamtx"],
					composeEnv({ TEST_WORKTREE: "", TEST_OWNER_PID: "" }),
				),
			);
			expect(upManual.status).toBe(0);

			expect(await containerExists(deadStandalone)).toBe(true);
			expect((await projectContainerIds(deadProject)).length).toBeGreaterThanOrEqual(2);
			expect(await networkExists(`${deadProject}_default`)).toBe(true);
			expect(await volumeExists(`${deadProject}_caddy_data`)).toBe(true);

			// Run real-Docker cleanup scoped strictly to this test's unique prefix (H4)
			// so concurrent test runs and sibling worktrees are never touched.
			const report = await cleanTestResources(
				{ worktree: false, all: false, images: false },
				{ scope: { projectPrefix: runPrefix, containerPrefix: runPrefix } },
			);
			expect(report.errors).toEqual([]);
			expect(report.removedProjects).toEqual([deadProject]);
			expect(report.removedContainers).toEqual([deadStandalone]);

			// Dead-PID standalone container and stack (containers, network, volumes) must be gone.
			expect(await containerExists(deadStandalone)).toBe(false);
			expect(await projectContainerIds(deadProject)).toEqual([]);
			expect(await networkExists(`${deadProject}_default`)).toBe(false);
			expect(await volumeExists(`${deadProject}_caddy_data`)).toBe(false);
			unregisterTestContainer(deadStandalone);
			defaultLifecycle.unregisterStack(deadProject);

			// Live-PID stack and manual test-overlay stack must still be intact.
			expect((await projectContainerIds(liveProject)).length).toBeGreaterThanOrEqual(1);
			expect(await networkExists(`${liveProject}_default`)).toBe(true);
			expect((await projectContainerIds(manualProject)).length).toBeGreaterThanOrEqual(1);
			expect(await networkExists(`${manualProject}_default`)).toBe(true);
		} finally {
			await removeAndUnregisterContainer(deadStandalone);
			await teardownCleanStack(deadStack);
			await teardownCleanStack(liveStack);
			await teardownCleanStack(manualStack);
		}
	}, 60_000);

	test("--worktree removes manual and live stacks for the target worktree without touching other worktrees", async () => {
		const tempWt = mkdtempSync(join(tmpdir(), "ms-clean-wt-"));
		const mediaImg = mediamtxImage();
		const livePid = String(process.pid);
		const runPrefix = `${nextStackProject()}-`;
		const manualProject = `${runPrefix}wt-manual`;
		const liveProject = `${runPrefix}wt-live`;
		const manualStack = createCleanStack(manualProject);
		const liveStack = createCleanStack(liveProject);
		const otherWtContainer = uniqueContainerName("clean-other-wt", `${runPrefix}ctr`);

		const composeFile = join(tempWt, "docker-compose.yml");
		writeFileSync(
			composeFile,
			[
				"x-test-labels: &test-labels",
				`  ${TEST_LABEL_KEY}: "${TEST_LABEL_VALUE}"`,
				`  ${TEST_WORKTREE_LABEL}: "\${TEST_WORKTREE:-}"`,
				`  ${TEST_OWNER_PID_LABEL}: "\${TEST_OWNER_PID:-}"`,
				"services:",
				"  dummy:",
				`    image: ${mediaImg}`,
				`    entrypoint: ["sh", "-c", "trap 'exit 0' TERM INT; sleep 120 & wait"]`,
				"    labels: *test-labels",
				"    volumes:",
				"      - scratch_data:/tmp/scratch",
				"networks:",
				"  default:",
				"    labels: *test-labels",
				"volumes:",
				"  scratch_data:",
				"    labels: *test-labels",
				"",
			].join("\n"),
		);

		try {
			// Manual stack in tempWt (empty TEST_WORKTREE & TEST_OWNER_PID; matched via Compose working_dir)
			const upManual = await withRegisteredStack(manualStack, () =>
				docker(
					["compose", "-p", manualProject, "-f", composeFile, "up", "-d"],
					{ ...process.env, TEST_WORKTREE: "", TEST_OWNER_PID: "" },
				),
			);
			expect(upManual.status).toBe(0);

			// Live automated stack in tempWt
			const upLive = await withRegisteredStack(liveStack, () =>
				docker(
					["compose", "-p", liveProject, "-f", composeFile, "up", "-d"],
					{ ...process.env, TEST_WORKTREE: tempWt, TEST_OWNER_PID: livePid },
				),
			);
			expect(upLive.status).toBe(0);

			// Synthetic live container belonging to a different worktree (must NOT be touched)
			const runOther = await withRegisteredContainer(otherWtContainer, () =>
				docker([
					"run",
					"-d",
					"--name",
					otherWtContainer,
					...testLabelArgs({ worktree: `${ROOT}-different-worktree-fixture`, ownerPid: livePid }),
					"--entrypoint",
					"sh",
					mediaImg,
					"-c",
					"trap 'exit 0' TERM INT; sleep 120 & wait",
				]),
			);
			expect(runOther.status).toBe(0);

			const report = await cleanTestResources(
				{ worktree: true, all: false, images: false },
				{
					currentWorktree: tempWt,
					scope: { projectPrefix: runPrefix, containerPrefix: runPrefix },
				},
			);

			expect(report.errors).toEqual([]);
			expect(report.removedProjects).toContain(manualProject);
			expect(report.removedProjects).toContain(liveProject);

			// Both target-worktree stacks (containers, networks, volumes) are gone.
			expect(await projectContainerIds(manualProject)).toEqual([]);
			expect(await networkExists(`${manualProject}_default`)).toBe(false);
			expect(await volumeExists(`${manualProject}_scratch_data`)).toBe(false);
			expect(await projectContainerIds(liveProject)).toEqual([]);
			expect(await networkExists(`${liveProject}_default`)).toBe(false);
			expect(await volumeExists(`${liveProject}_scratch_data`)).toBe(false);
			defaultLifecycle.unregisterStack(manualProject);
			defaultLifecycle.unregisterStack(liveProject);

			// Different-worktree live container was NOT touched.
			expect(await containerExists(otherWtContainer)).toBe(true);
		} finally {
			await removeAndUnregisterContainer(otherWtContainer);
			await teardownCleanStack(manualStack);
			await teardownCleanStack(liveStack);
			rmSync(tempWt, { recursive: true, force: true });
		}
	}, 60_000);

	test("--images removes unused synthetic test-* tag, preserves current worktree hash, in-use tag, and :cloudflare", async () => {
		await ensureTestCaddyImage();
		const currentImage = testCaddyImage();
		const hadCloudflare = await imageExists("media-streaming-caddy:cloudflare");

		const runPrefix = `${nextStackProject()}-`;
		const uniqueToken = `${process.pid.toString(16)}${Math.random().toString(16).slice(2, 6)}`;
		const imagePrefix = `${TEST_CADDY_IMAGE_PREFIX}clean-${uniqueToken}-`;
		const unusedTag = `${imagePrefix}unused`;
		const inUseTag = `${imagePrefix}inuse`;
		const holderContainer = uniqueContainerName("clean-img-holder", `${runPrefix}ctr`);

		try {
			expect((await docker(["tag", currentImage, unusedTag])).status).toBe(0);
			expect((await docker(["tag", currentImage, inUseTag])).status).toBe(0);

			// Create a live-PID container referencing inUseTag so it counts as in-use.
			const created = await withRegisteredContainer(holderContainer, () =>
				docker([
					"create",
					"--name",
					holderContainer,
					...testLabelArgs({ ownerPid: String(process.pid) }),
					inUseTag,
				]),
			);
			expect(created.status).toBe(0);

			expect(await imageExists(unusedTag)).toBe(true);
			expect(await imageExists(inUseTag)).toBe(true);

			// Scope image pruning strictly to this test's unique imagePrefix so
			// cached images from other worktrees or concurrent suites are untouched.
			const report = await cleanTestResources(
				{ worktree: false, all: false, images: true },
				{
					scope: {
						projectPrefix: runPrefix,
						containerPrefix: runPrefix,
						imagePrefix,
					},
				},
			);
			expect(report.errors).toEqual([]);
			expect(report.removedImages).toEqual([unusedTag]);

			expect(await imageExists(unusedTag)).toBe(false);
			expect(await imageExists(inUseTag)).toBe(true);
			expect(await imageExists(currentImage)).toBe(true);
			if (hadCloudflare) {
				expect(await imageExists("media-streaming-caddy:cloudflare")).toBe(true);
			}
		} finally {
			await removeAndUnregisterContainer(holderContainer);
			await docker(["rmi", inUseTag]);
			await docker(["rmi", unusedTag]);
		}
	}, 60_000);
});
