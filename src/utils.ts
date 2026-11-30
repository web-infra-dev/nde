import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { type NodeFileTraceOptions, nodeFileTrace } from "@vercel/nft";
import createDebug from "debug";
import fse from "fs-extra";
import { parseNodeModulePath } from "mlly";
import type { PackageJson } from "pkg-types";

export const debug = createDebug("nde");

export type TracedPackage = {
	name: string;
	versions: Record<
		string,
		{
			pkgJSON: PackageJson;
			path: string;
			isDirectDep: boolean;
			files: string[];
		}
	>;
};

export type TracedFile = {
	path: string;
	subpath: string;
	parents: string[];
	isDirectDep: boolean;

	pkgPath: string;
	pkgName: string;
	pkgVersion?: string;
};

export type TransformPackageJsonHook = (options: {
	pkgJSON: PackageJson;
}) => PackageJson | undefined;

function applyPublicCondition(pkg: PackageJson) {
	if (pkg?.publishConfig?.exports) {
		pkg.exports = pkg?.publishConfig?.exports;
	}
}

interface WritePackageOptions {
	pkg: TracedPackage;
	version: string;
	projectDir: string;
	_pkgPath?: string;
	transformPackageJson?: TransformPackageJsonHook;
	packageJsonCache?: Map<string, PackageJson>;
}

export const writePackage = async (options: WritePackageOptions) => {
	const {
		pkg,
		version,
		projectDir,
		_pkgPath,
		transformPackageJson,
		packageJsonCache,
	} = options;
	const pkgPath = _pkgPath || pkg.name;
	for (const src of pkg.versions[version].files) {
		if (src.includes("node_modules")) {
			const { subpath } = parseNodeModulePath(src);
			// biome-ignore lint/style/noNonNullAssertion: <explanation>
			const dest = path.join(projectDir, "node_modules", pkgPath, subpath!);
			const dirname = path.dirname(dest);
			await fse.ensureDir(dirname);
			await fse.copyFile(src, dest);
		} else {
			// workspace package
			const subpath = path.relative(pkg.versions[version].path, src);
			const dest = path.join(projectDir, "node_modules", pkgPath, subpath);
			const dirname = path.dirname(dest);
			await fse.ensureDir(dirname);
			await fse.copyFile(src, dest);
		}
	}

	let { pkgJSON } = pkg.versions[version];
	applyPublicCondition(pkgJSON);

	// Apply package.json transformation hook with caching for performance
	if (transformPackageJson) {
		const cacheKey = `${pkg.name}@${version}`;

		if (packageJsonCache?.has(cacheKey)) {
			const cachedPkgJSON = packageJsonCache.get(cacheKey);
			if (cachedPkgJSON) {
				pkgJSON = cachedPkgJSON;
			}
		} else {
			const transformedPkgJSON = transformPackageJson({ pkgJSON });
			if (transformedPkgJSON) {
				pkgJSON = transformedPkgJSON;
			}
			// Cache the result to avoid repeated hook calls for the same package@version
			packageJsonCache?.set(cacheKey, pkgJSON);
		}
	}

	const packageJsonPath = path.join(
		projectDir,
		"node_modules",
		pkgPath,
		"package.json",
	);
	await fse.ensureDir(path.dirname(packageJsonPath));
	await fse.writeFile(packageJsonPath, JSON.stringify(pkgJSON, null, 2));
};

export const isWindows = os.platform() === "win32";
export const linkPackage = async (
	from: string,
	to: string,
	projectRootDir: string,
) => {
	const src = path.join(projectRootDir, "node_modules", from);
	const dest = path.join(projectRootDir, "node_modules", to);
	const dstStat = await fse.lstat(dest).catch(() => null);
	const exists = dstStat?.isSymbolicLink();

	if (exists) {
		return;
	}
	await fse.mkdir(path.dirname(dest), { recursive: true });
	await fse
		.symlink(
			path.relative(path.dirname(dest), src),
			dest,
			isWindows ? "junction" : "dir",
		)
		.catch((error) => {
			console.error("Cannot link", from, "to", to, error);
		});
};

interface ReadDirOptions {
	filter?: (filePath: string) => boolean;
}

export const readDirRecursive = async (
	dir: string,
	options: ReadDirOptions = {},
): Promise<string[]> => {
	const { filter } = options;
	const files = await fse.readdir(dir, { withFileTypes: true });
	const filesAndDirs = await Promise.all(
		files.map(async (file) => {
			const resolvedPath = path.resolve(dir, file.name);
			if (file.isDirectory()) {
				return readDirRecursive(resolvedPath, options);
			}
			return filter && !filter(resolvedPath) ? [] : resolvedPath;
		}),
	);
	return filesAndDirs.flat();
};

export const isFile = async (file: string) => {
	try {
		const stat = await fse.stat(file);
		return stat.isFile();
		// biome-ignore lint/suspicious/noExplicitAny: <explanation>
	} catch (error: any) {
		if (error.code === "ENOENT") {
			return false;
		}
		throw error;
	}
};

export const findEntryFiles = async (
	rootDir: string,
	entryFilter?: (filePath: string) => boolean,
) => {
	const files = await readDirRecursive(rootDir, { filter: entryFilter });
	return files.filter(
		(file) =>
			file.endsWith(".mjs") || file.endsWith(".cjs") || file.endsWith(".js"),
	);
};

export const findPackageParents = (
	pkg: TracedPackage,
	version: string,
	tracedFiles: Record<string, TracedFile>,
) => {
	const versionFiles: TracedFile[] = pkg.versions[version].files.map(
		(path) => tracedFiles[path],
	);

	const parentPkgs = [
		...new Set(
			versionFiles.flatMap((file) =>
				// Because it supports copyWholePackage configuration, not all files exist.
				file?.parents
					.map((parentPath) => {
						const parentFile = tracedFiles[parentPath];

						// when parent does not exist, parent may be an entry file.
						if (!parentFile || parentFile.pkgName === pkg.name) {
							return null;
						}
						return `${parentFile.pkgName}@${parentFile.pkgVersion}`;
					})
					.filter(Boolean),
			),
		),
	];
	return parentPkgs.filter((parentPkg) => parentPkg) as string[];
};

async function serializeMap(map: Map<string, unknown>): Promise<string> {
	const resolvedMap = new Map<string, unknown>();

	// Resolve all promises in the map
	await Promise.all(
		Array.from(map.entries()).map(async ([key, value]) => {
			resolvedMap.set(
				key,
				value instanceof Promise ? await Promise.resolve(value) : value,
			);
		}),
	);

	return JSON.stringify(resolvedMap, (key, value) => {
		if (value === null) {
			return undefined;
		}
		if (value instanceof Map) {
			return {
				dataType: "Map",
				value: Array.from(value.entries()),
			};
		}
		if (value instanceof Set) {
			return {
				dataType: "Set",
				value: Array.from(value),
			};
		}
		return value;
	});
}

// Function to deserialize a Map with Set values
function deserializeMap(serializedData: string) {
	return JSON.parse(serializedData, (key, value) => {
		if (value && value.dataType === "Map") {
			return new Map(value.value);
		}
		if (value && value.dataType === "Set") {
			return new Set(value.value);
		}
		return value;
	});
}

export interface CacheOptions {
	fileCache: boolean;
	analysisCache: boolean;
	symlinkCache: boolean;
	cacheDir: string;
}

const loadCache = async (filePath: string, enabled: boolean) => {
	if (enabled && (await fse.pathExists(filePath))) {
		debug("load cache:", filePath);
		const data = (await fse.readFile(filePath)).toString();
		return deserializeMap(data);
	}
	return undefined;
};

const writeCache = async (filePath: string, cacheMap: Map<string, unknown>) => {
	const newCacheMap = new Map();
	for (const [key, value] of cacheMap.entries()) {
		if (key.includes("node_modules/")) {
			newCacheMap.set(key, value);
		}
	}
	await fse.writeFile(filePath, await serializeMap(newCacheMap));
	console.log(`write ${path.basename(filePath)} finish`);
};

const WORKSPACE_MANIFEST_FILES = [
	"pnpm-workspace.yaml",
	"rush.json",
	"eden.monorepo.json",
	"lerna.json",
];

const NODE_MODULES_PACKAGE_PATH =
	/(?:^|[\\/])node_modules[\\/](?:@[^\\/*?[]+[\\/])?[^\\/*?[]+/;

const NODE_MODULES_SEGMENT = /(?:^|[\\/])node_modules(?:[\\/]|$)/;

export const isInsideOrEqual = (dir: string, candidate: string): boolean => {
	const relative = path.relative(dir, candidate);
	return (
		relative === "" ||
		(relative !== ".." &&
			!relative.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relative))
	);
};

function hasWorkspaceField(dir: string): boolean {
	const manifestPath = path.join(dir, "package.json");
	if (!fs.existsSync(manifestPath)) {
		return false;
	}
	try {
		const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
			workspaces?: unknown;
		};
		return Boolean(manifest?.workspaces);
	} catch {
		return false;
	}
}

export function findWorkspaceRoot(entryOrDir: string): string {
	let current = path.resolve(entryOrDir);
	try {
		if (fs.existsSync(current) && !fs.statSync(current).isDirectory()) {
			current = path.dirname(current);
		}
	} catch {
		current = path.dirname(current);
	}

	let nearestPackageDir: string | undefined;
	let gitRootDir: string | undefined;
	let outermostWorkspaceDir: string | undefined;

	for (let dir = current; dir !== path.dirname(dir); dir = path.dirname(dir)) {
		if (!nearestPackageDir && fs.existsSync(path.join(dir, "package.json"))) {
			nearestPackageDir = dir;
		}
		if (!gitRootDir && fs.existsSync(path.join(dir, ".git"))) {
			gitRootDir = dir;
		}
		if (
			WORKSPACE_MANIFEST_FILES.some((file) =>
				fs.existsSync(path.join(dir, file)),
			) ||
			hasWorkspaceField(dir)
		) {
			outermostWorkspaceDir = dir;
		}
	}

	return outermostWorkspaceDir ?? gitRootDir ?? nearestPackageDir ?? current;
}

function expandRealpath(dir: string): string[] {
	const resolved = path.resolve(dir);
	try {
		const real = fs.realpathSync(resolved);
		return real === resolved ? [resolved] : [resolved, real];
	} catch {
		return [resolved];
	}
}

function collectLinkedPackageRoots(dirs: string[]): string[] {
	const linkedRoots: string[] = [];
	const inspectEntry = (entryPath: string) => {
		try {
			if (!fs.lstatSync(entryPath).isSymbolicLink()) {
				return;
			}
			const realTarget = fs.realpathSync(entryPath);
			if (!NODE_MODULES_SEGMENT.test(realTarget)) {
				linkedRoots.push(findWorkspaceRoot(realTarget));
			}
		} catch {
			// Ignore broken or inaccessible symlinks
		}
	};

	for (const dir of dirs) {
		const nmDir = path.join(path.resolve(dir), "node_modules");
		if (!fs.existsSync(nmDir)) {
			continue;
		}
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(nmDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".")) {
				continue;
			}
			const entryPath = path.join(nmDir, entry.name);
			if (entry.name.startsWith("@")) {
				try {
					for (const scoped of fs.readdirSync(entryPath)) {
						inspectEntry(path.join(entryPath, scoped));
					}
				} catch {
					// Ignore unreadable scope dirs
				}
			} else {
				inspectEntry(entryPath);
			}
		}
	}

	return linkedRoots;
}

export function resolveAllowedTraceRoots({
	appDir,
	sourceDir,
	includeEntries,
}: {
	appDir: string;
	sourceDir: string;
	includeEntries?: string[];
}): string[] {
	const appWorkspaceRoot = findWorkspaceRoot(appDir);
	return [
		...new Set(
			[
				appWorkspaceRoot,
				appDir,
				sourceDir,
				...(includeEntries ?? []).map(findWorkspaceRoot),
				...collectLinkedPackageRoots([appDir, appWorkspaceRoot]),
			].flatMap(expandRealpath),
		),
	];
}

/**
 * Because `ndepe` runs `@vercel/nft` with `base: "/"` so symlinked external stores (e.g. shared
 * pnpm stores) stay reachable, nft's built-in `../` boundary check is inactive. Scope wildcard
 * globs (`emitAssetDirectory` / `emitWildcardRequire`) to workspace, linked-package, and
 * `node_modules/<pkg>` roots while leaving concrete `require`/`import` file resolutions untouched.
 */
export function createDefaultTraceIgnore(
	allowedRoots: string[],
	base = "/",
): (tracedPath: string) => boolean {
	const resolvedBase = path.resolve(base);
	return (tracedPath: string) => {
		const globIndex = tracedPath.search(/[*?[]/);
		if (globIndex === -1) {
			return false;
		}

		const prefix = tracedPath.slice(0, globIndex);
		const lastSlash = Math.max(
			prefix.lastIndexOf("/"),
			prefix.lastIndexOf("\\"),
		);
		const globRoot = path.resolve(
			resolvedBase,
			lastSlash === -1 ? "" : prefix.slice(0, lastSlash),
		);

		if (allowedRoots.some((root) => isInsideOrEqual(root, globRoot))) {
			return false;
		}
		if (NODE_MODULES_PACKAGE_PATH.test(globRoot)) {
			return false;
		}
		return true;
	};
}

function composeTraceIgnore(
	defaultIgnore: (tracedPath: string) => boolean,
	userIgnore: NodeFileTraceOptions["ignore"],
	base: string,
	sourceDir: string,
): (tracedPath: string) => boolean {
	if (!userIgnore) {
		return defaultIgnore;
	}
	if (typeof userIgnore === "function") {
		return (tracedPath: string) =>
			defaultIgnore(tracedPath) || Boolean(userIgnore(tracedPath));
	}
	const patterns = Array.isArray(userIgnore) ? userIgnore : [userIgnore];
	const resolvedBase = path.resolve(base);
	const resolvedIgnores = patterns.map((pattern) =>
		path.relative(
			resolvedBase,
			path.resolve(resolvedBase || sourceDir, pattern),
		),
	);
	const nftRequire = createRequire(import.meta.url);
	const picomatch = createRequire(nftRequire.resolve("@vercel/nft"))(
		"picomatch",
	) as { isMatch: (str: string, patterns: string[]) => boolean };
	return (tracedPath: string) =>
		defaultIgnore(tracedPath) || picomatch.isMatch(tracedPath, resolvedIgnores);
}

export const traceFiles = async ({
	entryFiles,
	sourceDir,
	appDir,
	allowedRoots,
	base = "/",
	cacheOptions,
	traceOptions,
}: {
	entryFiles: string[];
	sourceDir: string;
	appDir?: string;
	allowedRoots?: string[];
	base?: string;
	cacheOptions: CacheOptions;
	traceOptions?: NodeFileTraceOptions;
}) => {
	const { cacheDir, fileCache, analysisCache, symlinkCache } = cacheOptions;
	const analysisCacheFile = path.join(cacheDir, "analysis-cache.json");
	const fileCacheFile = path.join(cacheDir, "file-cache.json");
	const symlinkCacheFile = path.join(cacheDir, "symlink-cache.json");

	const cache = {
		analysisCache: await loadCache(analysisCacheFile, analysisCache),
		fileCache: await loadCache(fileCacheFile, fileCache),
		symlinkCache: await loadCache(symlinkCacheFile, symlinkCache),
	};

	const effectiveAllowedRoots =
		allowedRoots ??
		resolveAllowedTraceRoots({
			appDir: appDir ?? sourceDir,
			sourceDir,
			includeEntries: entryFiles,
		});
	const ignore = composeTraceIgnore(
		createDefaultTraceIgnore(effectiveAllowedRoots, base),
		traceOptions?.ignore,
		base,
		sourceDir,
	);

	const res = await nodeFileTrace(entryFiles, {
		base,
		processCwd: sourceDir,
		cache,
		...traceOptions,
		ignore,
	});

	if (analysisCache || fileCache || symlinkCache) {
		await fse.ensureDir(cacheDir);
		if (cache.analysisCache && analysisCache) {
			writeCache(analysisCacheFile, cache.analysisCache);
		}
		if (cache.fileCache && fileCache) {
			writeCache(fileCacheFile, cache.fileCache);
		}
		if (cache.symlinkCache && symlinkCache) {
			writeCache(symlinkCacheFile, cache.symlinkCache);
		}
	}

	return res;
};

export const resolveTracedPath = async (
	base: string,
	p: string,
): Promise<string> => fse.realpath(path.resolve(base, p));

export const isSubPath = (parentPath: string, childPath: string) => {
	if (!parentPath || !childPath) {
		return false;
	}

	const relative = path.relative(parentPath, childPath);
	return relative && !relative.startsWith("..");
};
