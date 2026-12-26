import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sourceFingerprint } from "./SourceFingerprint.mjs";
import { retainClientAssets } from "./RetainClientAssets.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
// CI runs vue-tsc in its own frontend job, so local builds can skip the repeated
// check without dropping the rest of the runtime (licenses, fingerprints, provenance).
const skipTypecheck = process.argv.includes("--skip-typecheck");
async function copySourceLicenses(directory, licenseRoot) {
	for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
		const source = path.join(directory, entry.name);
		if (entry.isDirectory()) await copySourceLicenses(source, licenseRoot);
		else if (/(?:license|notice)(?:\.[a-z]+)?$/i.test(entry.name)) {
			const destination = path.join(licenseRoot, "source", path.relative(path.join(root, "src"), source));
			await fs.mkdir(path.dirname(destination), { recursive: true });
			await fs.copyFile(source, destination);
		}
	}
}
const initial = await sourceFingerprint(root);
const compatibilityDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "litellm-client-assets-"));
try {
	let priorClientAssets = await retainClientAssets(path.resolve(root, "../out"), compatibilityDirectory);
	// A full image build may receive the last package artifact instead of ui/out.
	if (!priorClientAssets.available) priorClientAssets = await retainClientAssets(path.join(root, "out"), compatibilityDirectory);
	if (skipTypecheck) console.log("Skipping vue-tsc type check (--skip-typecheck).");
	for (const args of [
		...(skipTypecheck ? [] : [[path.join(root, "node_modules/vue-tsc/bin/vue-tsc.js"), "--noEmit"]]),
		[path.join(root, "node_modules/vite/bin/vite.js"), "build"],
	]) {
		const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error("Frontend build failed with status " + (result.status ?? 1));
	}
	// 入口 CSS 是 index.html 里唯一长期同名的资源：内容不变时文件名的哈希也不变，边缘缓存
	// 如果在部署窗口里存下过 404，整套基础样式就会对特定浏览器一直失效。把源码指纹挂到链接上，
	// 每次源码变化都得到新 URL，旧缓存既不会命中，也不会把 404 钉在新构建上。
	const buildId = initial.sha256.slice(0, 12);
	const shellPath = path.join(root, "out/index.html");
	const shell = await fs.readFile(shellPath, "utf8");
	const versionedShell = shell.replace(/(<link\b[^>]*\brel="stylesheet"[^>]*\bhref="[^"]+?\.css)"/g, `$1?b=${buildId}"`);
	if (versionedShell !== shell) await fs.writeFile(shellPath, versionedShell);

	// Compress once at build time. Keep alternate representations private and out of the
	// retained-client manifest. Older clients can still fetch the original hashed files.
	const assets = path.join(root, "out/assets");
	const compressed = path.join(root, "out/.vite/gzip");
	await fs.mkdir(compressed, { recursive: true });
	for (const name of await fs.readdir(assets)) {
		if (!/\.(?:m?js|css)$/.test(name)) continue;
		const content = await fs.readFile(path.join(assets, name));
		if (content.length >= 1024) await fs.writeFile(path.join(compressed, name), gzipSync(content));
	}

	// Keep notices for bundled dependencies and source-ported native assets in the
	// distributed artifact, including when the host only ships the static output.
	const licenseRoot = path.join(root, "out/licenses");
	await fs.mkdir(licenseRoot, { recursive: true });
	await fs.copyFile(path.join(root, "out/.vite/license.md"), path.join(licenseRoot, "dependencies.md"));

	await copySourceLicenses(path.join(root, "src"), licenseRoot);
	const retainedClientAssets = priorClientAssets.available
		? await retainClientAssets(compatibilityDirectory, path.join(root, "out"))
		: priorClientAssets;
	const final = await sourceFingerprint(root);
	if (initial.sha256 !== final.sha256)
		throw new Error("Vue sources changed while building. Rebuild the completed source before acceptance.");
	await fs.writeFile(
		path.join(root, "out/build-provenance.json"),
		JSON.stringify(
			{
				builtAt: new Date().toISOString(),
				node: process.version,
				retainedClientAssets,
				...final,
			},
			null,
			2,
		),
	);
	console.log("Recorded Vue build provenance: " + final.files + " input files");
} finally {
	await fs.rm(compatibilityDirectory, { recursive: true, force: true });
}
