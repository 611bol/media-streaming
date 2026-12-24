// On-demand cleanup CLI for Docker test resources (issue #61).
//
// Usage:
//   bun run test:clean              # reap test stacks/containers whose owner PID is dead
//   bun run test:clean --worktree   # also tear down all labeled test stacks in this worktree
//   bun run test:clean --all        # tear down all mediastreaming.test=true stacks across worktrees
//   bun run test:clean --images     # prune unused media-streaming-caddy:test-* image tags

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
	type DockerStreamResult,
	isNotFoundError,
	nonEmptyLines,
	pidIsAlive,
	ROOT,
	runDockerStreams,
	TEST_CADDY_IMAGE_PREFIX,
	TEST_LABEL_FILTER,
	TEST_LABEL_KEY,
	TEST_LABEL_VALUE,
	TEST_OWNER_PID_LABEL,
	TEST_WORKTREE_LABEL,
} from "../test/docker-utils";
import { testCaddyImage } from "../test/helpers";

export interface CleanOptions {
	worktree: boolean;
	all: boolean;
	images: boolean;
}

export interface ParsedCleanArgs extends CleanOptions {
	help: boolean;
}

export type DockerResult = DockerStreamResult;

export type RunDocker = (args: string[]) => Promise<DockerResult>;

// Internal test-only scope filter used by test/clean.test.ts so real-Docker
// integration tests never inspect, reap, or prune resources outside their own
// unique per-test prefix (not exposed as a public CLI flag).
export interface CleanScope {
	projectPrefix?: string;
	containerPrefix?: string;
	imagePrefix?: string;
}

export interface CleanDeps {
	runDocker?: RunDocker;
	isPidAlive?: (pid: number) => boolean;
	currentWorktree?: string;
	currentCaddyImage?: string;
	normalizePath?: (path: string) => string;
	scope?: CleanScope;
}

export interface CleanReport {
	removedProjects: string[];
	removedContainers: string[];
	removedNetworks: string[];
	removedVolumes: string[];
	removedImages: string[];
	skippedProjects: string[];
	skippedContainers: string[];
	skippedImages: string[];
	warnings: string[];
	errors: string[];
}

interface ContainerInfo {
	id: string;
	name: string;
	image: string;
	project: string;
	workingDir: string;
	worktree: string;
	ownerPid: string;
}

interface LabeledResourceInfo {
	name: string;
	project: string;
	worktree: string;
	ownerPid: string;
}

interface TestLabelProbe {
	testLabel: string;
}

interface ImageInfo {
	id: string;
	repository: string;
	tag: string;
}

const CADDY_IMAGE_REPO = "media-streaming-caddy";
const PRODUCTION_CADDY_IMAGE = `${CADDY_IMAGE_REPO}:cloudflare`;

const CONTAINER_FORMAT =
	`{"id":{{json .ID}},"name":{{json .Names}},"image":{{json .Image}},` +
	`"project":{{json (.Label "com.docker.compose.project")}},` +
	`"workingDir":{{json (.Label "com.docker.compose.project.working_dir")}},` +
	`"worktree":{{json (.Label "${TEST_WORKTREE_LABEL}")}},` +
	`"ownerPid":{{json (.Label "${TEST_OWNER_PID_LABEL}")}}}`;

const NETWORK_FORMAT =
	`{"id":{{json .ID}},"name":{{json .Name}},` +
	`"project":{{json (.Label "com.docker.compose.project")}},` +
	`"worktree":{{json (.Label "${TEST_WORKTREE_LABEL}")}},` +
	`"ownerPid":{{json (.Label "${TEST_OWNER_PID_LABEL}")}}}`;

const VOLUME_FORMAT =
	`{"name":{{json .Name}},` +
	`"project":{{json (.Label "com.docker.compose.project")}},` +
	`"worktree":{{json (.Label "${TEST_WORKTREE_LABEL}")}},` +
	`"ownerPid":{{json (.Label "${TEST_OWNER_PID_LABEL}")}}}`;

const TEST_LABEL_PROBE_FORMAT = `{"testLabel":{{json (.Label "${TEST_LABEL_KEY}")}}}`;

const IMAGE_FORMAT = `{"id":{{json .ID}},"repository":{{json .Repository}},"tag":{{json .Tag}}}`;

export const USAGE = [
	"usage: bun run test:clean [--worktree] [--all] [--images] [--help]",
	"",
	"  (default)   Reap mediastreaming.test=true stacks and containers whose owner PID is dead.",
	"              Leaves live automated runs and manual test-overlay stacks untouched.",
	"  --worktree  Also tear down all labeled test stacks and containers belonging to this worktree,",
	"              including manual docker compose -p mediastreaming-test ... runs.",
	"  --all       Tear down every mediastreaming.test=true stack, container, network, and volume",
	"              across all worktrees regardless of owner PID.",
	"  --images    Prune unused media-streaming-caddy:test-* image tags not referenced by any",
	"              container (keeps this worktree's content-hashed tag unless --all is also set;",
	"              never removes media-streaming-caddy:cloudflare).",
	"  -h, --help  Show this help message.",
].join("\n");

export function parseCleanArgs(argv: string[]): ParsedCleanArgs {
	let help = false;
	let worktree = false;
	let all = false;
	let images = false;

	for (const arg of argv) {
		switch (arg) {
			case "-h":
			case "--help":
				help = true;
				break;
			case "--worktree":
				worktree = true;
				break;
			case "--all":
				all = true;
				break;
			case "--images":
				images = true;
				break;
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}

	return { help, worktree, all, images };
}

export const defaultIsPidAlive = pidIsAlive;

export function defaultNormalizePath(rawPath: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) return "";
	let normalized: string;
	try {
		normalized = realpathSync(trimmed);
	} catch {
		normalized = resolve(trimmed);
	}
	return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function parseOwnerPid(raw: string): number | null {
	const trimmed = raw.trim();
	if (!/^[1-9]\d*$/.test(trimmed)) return null;
	return Number(trimmed);
}

function parseJsonLines<T>(stdout: string): T[] {
	return nonEmptyLines(stdout).map((line) => JSON.parse(line) as T);
}

function isImageReferencedByContainer(
	ref: string,
	imageId: string,
	usedRefs: ReadonlySet<string>,
	tagCountById: ReadonlyMap<string, number>,
): boolean {
	for (const used of usedRefs) {
		if (used === ref || used === `docker.io/library/${ref}` || used.startsWith(`${ref}@`)) {
			return true;
		}
	}
	const referencedByRawId = Array.from(usedRefs).some(
		(used) =>
			used === imageId ||
			(/^[0-9a-f]{12,64}$/.test(used) && imageId.startsWith(`sha256:${used}`)),
	);
	if (referencedByRawId && (tagCountById.get(imageId) ?? 1) <= 1) {
		return true;
	}
	return false;
}

// Verifies that EVERY container, network, and volume belonging to a Compose
// project carries `mediastreaming.test=true`. Running `compose down -v` on a
// mixed project (for example a manual overlay accidentally launched under the
// default `media-streaming` project name alongside production) would delete
// production containers and Let's Encrypt's `caddy_data` volume.
async function checkProjectTestOnly(
	project: string,
	runDocker: RunDocker,
): Promise<{ safe: true } | { safe: false; kind: "mixed" | "error"; detail: string }> {
	const projectFilter = `label=com.docker.compose.project=${project}`;
	const checks: Array<{ label: string; args: string[] }> = [
		{
			label: "containers",
			args: ["ps", "-a", "--no-trunc", "--filter", projectFilter, "--format", TEST_LABEL_PROBE_FORMAT],
		},
		{
			label: "networks",
			args: ["network", "ls", "--filter", projectFilter, "--format", TEST_LABEL_PROBE_FORMAT],
		},
		{
			label: "volumes",
			args: ["volume", "ls", "--filter", projectFilter, "--format", TEST_LABEL_PROBE_FORMAT],
		},
	];

	for (const check of checks) {
		const res = await runDocker(check.args);
		if (res.status !== 0) {
			return {
				safe: false,
				kind: "error",
				detail: `failed to inspect ${check.label} for project ${project}: ${res.stderr.trim() || res.stdout.trim()}`,
			};
		}
		const probes = parseJsonLines<TestLabelProbe>(res.stdout);
		if (probes.some((probe) => probe.testLabel !== TEST_LABEL_VALUE)) {
			return {
				safe: false,
				kind: "mixed",
				detail: `mixed project: contains non-test ${check.label}`,
			};
		}
	}
	return { safe: true };
}

async function cleanLabeledResources(params: {
	resource: "network" | "volume";
	format: string;
	options: CleanOptions;
	scope?: CleanScope;
	keptProjects: ReadonlySet<string>;
	removedProjects: ReadonlySet<string>;
	isPidAlive: (pid: number) => boolean;
	matchesCurrentWorktree: (worktree: string) => boolean;
	runDocker: RunDocker;
	removedList: string[];
	errors: string[];
}): Promise<void> {
	const {
		resource,
		format,
		options,
		scope,
		keptProjects,
		removedProjects,
		isPidAlive: checkAlive,
		matchesCurrentWorktree,
		runDocker,
		removedList,
		errors,
	} = params;

	const lsResult = await runDocker([resource, "ls", "--filter", TEST_LABEL_FILTER, "--format", format]);
	if (lsResult.status !== 0) {
		throw new Error(`docker ${resource} ls failed:\n${lsResult.stdout}${lsResult.stderr}`);
	}

	for (const item of parseJsonLines<LabeledResourceInfo>(lsResult.stdout)) {
		if (scope?.projectPrefix) {
			const matchesScope = item.project
				? item.project.startsWith(scope.projectPrefix)
				: item.name.startsWith(scope.projectPrefix);
			if (!matchesScope) continue;
		}
		if (item.project && keptProjects.has(item.project)) continue;
		const pid = parseOwnerPid(item.ownerPid);
		const isDead = pid !== null && !checkAlive(pid);
		const fromRemovedProject = Boolean(item.project && removedProjects.has(item.project));
		const inCurrentWorktree = matchesCurrentWorktree(item.worktree);
		const shouldRemove =
			options.all || fromRemovedProject || isDead || (options.worktree && inCurrentWorktree);
		if (!shouldRemove) continue;

		const res = await runDocker([resource, "rm", item.name]);
		if (res.status === 0) {
			removedList.push(item.name);
		} else if (!isNotFoundError(res.stderr, resource)) {
			errors.push(`docker ${resource} rm ${item.name}: ${res.stderr.trim() || res.stdout.trim()}`);
		}
	}
}

export function formatCleanReport(report: CleanReport): string {
	const lines: string[] = [];
	const pushSection = (verb: string, label: string, items: string[]): void => {
		if (items.length === 0) return;
		lines.push(`${verb} ${label} (${items.length}): ${items.join(", ")}`);
	};
	pushSection("removed", "compose projects", report.removedProjects);
	pushSection("removed", "containers", report.removedContainers);
	pushSection("removed", "networks", report.removedNetworks);
	pushSection("removed", "volumes", report.removedVolumes);
	pushSection("removed", "images", report.removedImages);
	pushSection("skipped", "compose projects", report.skippedProjects);
	pushSection("skipped", "containers", report.skippedContainers);
	pushSection("skipped", "images", report.skippedImages);
	if (lines.length === 0 && report.errors.length === 0) {
		lines.push("nothing to clean");
	}
	return lines.join("\n");
}

export async function cleanTestResources(
	options: CleanOptions,
	deps: CleanDeps = {},
): Promise<CleanReport> {
	const runDocker: RunDocker = deps.runDocker ?? ((args) => runDockerStreams(args));
	const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
	const normalize = deps.normalizePath ?? defaultNormalizePath;
	const currentWorktree = normalize(deps.currentWorktree ?? ROOT);
	const scope = deps.scope;

	const matchesCurrentWorktree = (worktreeLabel: string, workingDirLabel = ""): boolean => {
		if (worktreeLabel && normalize(worktreeLabel) === currentWorktree) return true;
		if (workingDirLabel && normalize(workingDirLabel) === currentWorktree) return true;
		return false;
	};

	const report: CleanReport = {
		removedProjects: [],
		removedContainers: [],
		removedNetworks: [],
		removedVolumes: [],
		removedImages: [],
		skippedProjects: [],
		skippedContainers: [],
		skippedImages: [],
		warnings: [],
		errors: [],
	};

	const psResult = await runDocker([
		"ps",
		"-a",
		"--no-trunc",
		"--filter",
		TEST_LABEL_FILTER,
		"--format",
		CONTAINER_FORMAT,
	]);
	if (psResult.status !== 0) {
		throw new Error(`docker ps failed:\n${psResult.stdout}${psResult.stderr}`);
	}

	const containers = parseJsonLines<ContainerInfo>(psResult.stdout);
	const projects = new Map<string, ContainerInfo[]>();
	const standalone: ContainerInfo[] = [];

	for (const container of containers) {
		if (container.project) {
			if (scope?.projectPrefix && !container.project.startsWith(scope.projectPrefix)) continue;
			const group = projects.get(container.project) ?? [];
			group.push(container);
			projects.set(container.project, group);
		} else {
			const label = container.name || container.id;
			if (scope?.containerPrefix && !label.startsWith(scope.containerPrefix)) continue;
			standalone.push(container);
		}
	}

	const standaloneToRemove: ContainerInfo[] = [];
	for (const container of standalone) {
		const pid = parseOwnerPid(container.ownerPid);
		const isDead = pid !== null && !isPidAlive(pid);
		const inCurrentWorktree = matchesCurrentWorktree(container.worktree, container.workingDir);
		const shouldRemove = options.all || isDead || (options.worktree && inCurrentWorktree);
		if (shouldRemove) {
			standaloneToRemove.push(container);
		} else {
			report.skippedContainers.push(container.name || container.id);
		}
	}

	const projectsToRemove = new Set<string>();
	const keptProjects = new Set<string>();
	for (const [project, members] of projects) {
		const anyDead = members.some((c) => {
			const pid = parseOwnerPid(c.ownerPid);
			return pid !== null && !isPidAlive(pid);
		});
		const anyLiveOrManual = members.some((c) => {
			const pid = parseOwnerPid(c.ownerPid);
			return pid === null || isPidAlive(pid);
		});
		const inCurrentWorktree = members.some((c) => matchesCurrentWorktree(c.worktree, c.workingDir));
		const shouldRemove =
			options.all || (anyDead && !anyLiveOrManual) || (options.worktree && inCurrentWorktree);
		if (shouldRemove) {
			projectsToRemove.add(project);
		} else {
			keptProjects.add(project);
			report.skippedProjects.push(project);
		}
	}

	// Remove standalone containers first so any that joined a Compose network
	// detach cleanly before `docker compose down` removes the network.
	for (const container of standaloneToRemove) {
		const label = container.name || container.id;
		const res = await runDocker(["rm", "-f", container.id]);
		if (res.status === 0) {
			report.removedContainers.push(label);
		} else if (!isNotFoundError(res.stderr, "container")) {
			report.errors.push(`docker rm -f ${label}: ${res.stderr.trim() || res.stdout.trim()}`);
		}
	}

	const actuallyRemovedProjects = new Set<string>();
	for (const project of projectsToRemove) {
		const safety = await checkProjectTestOnly(project, runDocker);
		if (!safety.safe) {
			keptProjects.add(project);
			if (safety.kind === "mixed") {
				const reason = "mixed project: contains non-test resources";
				report.skippedProjects.push(`${project} (${reason})`);
				report.warnings.push(`warning: refusing to tear down project ${project} (${safety.detail})`);
			} else {
				report.skippedProjects.push(`${project} (inspection failed)`);
				report.errors.push(safety.detail);
			}
			continue;
		}
		const res = await runDocker(["compose", "-p", project, "down", "-v", "--remove-orphans"]);
		if (res.status === 0) {
			report.removedProjects.push(project);
			actuallyRemovedProjects.add(project);
		} else {
			report.errors.push(`docker compose -p ${project} down: ${res.stderr.trim() || res.stdout.trim()}`);
		}
	}

	await cleanLabeledResources({
		resource: "network",
		format: NETWORK_FORMAT,
		options,
		scope,
		keptProjects,
		removedProjects: actuallyRemovedProjects,
		isPidAlive,
		matchesCurrentWorktree,
		runDocker,
		removedList: report.removedNetworks,
		errors: report.errors,
	});

	await cleanLabeledResources({
		resource: "volume",
		format: VOLUME_FORMAT,
		options,
		scope,
		keptProjects,
		removedProjects: actuallyRemovedProjects,
		isPidAlive,
		matchesCurrentWorktree,
		runDocker,
		removedList: report.removedVolumes,
		errors: report.errors,
	});

	if (options.images) {
		const currentImage = deps.currentCaddyImage ?? testCaddyImage();
		const imagesResult = await runDocker([
			"images",
			"--no-trunc",
			"--format",
			IMAGE_FORMAT,
			CADDY_IMAGE_REPO,
		]);
		if (imagesResult.status !== 0) {
			throw new Error(`docker images failed:\n${imagesResult.stdout}${imagesResult.stderr}`);
		}
		const allPsResult = await runDocker(["ps", "-a", "--no-trunc", "--format", "{{.Image}}"]);
		if (allPsResult.status !== 0) {
			throw new Error(`docker ps failed:\n${allPsResult.stdout}${allPsResult.stderr}`);
		}

		const usedRefs = new Set(nonEmptyLines(allPsResult.stdout));
		const repoImages = parseJsonLines<ImageInfo>(imagesResult.stdout);
		const tagCountById = new Map<string, number>();
		for (const img of repoImages) {
			if (img.tag && img.tag !== "<none>") {
				tagCountById.set(img.id, (tagCountById.get(img.id) ?? 0) + 1);
			}
		}

		for (const img of repoImages) {
			if (!img.tag || img.tag === "<none>") continue;
			const ref = `${img.repository}:${img.tag}`;
			if (ref === PRODUCTION_CADDY_IMAGE) continue;
			if (!ref.startsWith(TEST_CADDY_IMAGE_PREFIX)) continue;
			if (scope?.imagePrefix && !ref.startsWith(scope.imagePrefix)) continue;

			if (!options.all && ref === currentImage) {
				report.skippedImages.push(ref);
				continue;
			}
			if (isImageReferencedByContainer(ref, img.id, usedRefs, tagCountById)) {
				report.skippedImages.push(ref);
				continue;
			}

			const res = await runDocker(["rmi", ref]);
			if (res.status === 0) {
				report.removedImages.push(ref);
				tagCountById.set(img.id, Math.max(0, (tagCountById.get(img.id) ?? 1) - 1));
			} else if (isNotFoundError(res.stderr, "image")) {
				// Removed concurrently; ignore.
			} else if (/image is being used|is using its referenced image/i.test(res.stderr)) {
				report.skippedImages.push(ref);
			} else {
				report.errors.push(`docker rmi ${ref}: ${res.stderr.trim() || res.stdout.trim()}`);
			}
		}
	}

	return report;
}

if (import.meta.main) {
	let parsed: ParsedCleanArgs;
	try {
		parsed = parseCleanArgs(process.argv.slice(2));
	} catch (err) {
		console.error((err as Error).message);
		console.error(USAGE);
		process.exit(2);
	}
	if (parsed.help) {
		console.log(USAGE);
		process.exit(0);
	}
	const report = await cleanTestResources(parsed);
	for (const warning of report.warnings) console.warn(warning);
	console.log(formatCleanReport(report));
	if (report.errors.length > 0) {
		for (const err of report.errors) console.error(err);
		process.exit(1);
	}
}
