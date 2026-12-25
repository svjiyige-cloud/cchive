// Embedded by ccproc on the Mac. Codex owns the thread, CCHive keeps a readable mirror.
async function codexBridge() {
	const fs = await import("node:fs");
	const path = await import("node:path");
	const os = await import("node:os");
	const { randomUUID } = await import("node:crypto");
	const { spawn } = await import("node:child_process");
	const { createInterface } = await import("node:readline");
	const { bin, execution, resume, cwd, readOnly } = JSON.parse(process.env.CCHIVE_CODEX_RUN);
	delete process.env.CCHIVE_CODEX_RUN;
	const dir = path.join(os.homedir(), ".claude", "projects", cwd.replace(/[^a-zA-Z0-9-]/g, "-"));
	fs.mkdirSync(dir, { recursive: true });
	let sid = resume;
	let parentUuid = null;
	let file;
	// Use the existing Collector lifecycle hook when installed on this host.
	const hook = path.join(os.homedir(), ".claude", "hooks", "agent-session-report.mjs");
	function report(hook_event_name) {
		if (!sid || !file || !fs.existsSync(hook)) return;
		const child = spawn(process.execPath, [hook], { stdio: ["pipe", "ignore", "ignore"], timeout: 15000 });
		child.on("error", () => {});
		child.stdin.on("error", () => {}).end(JSON.stringify({ hook_event_name, session_id: sid, transcript_path: file }));
	}
	process.once("SIGTERM", () => { report("SessionEnd"); process.stdin.destroy(); });
	const emit = (frame) => process.stdout.write(JSON.stringify({ session_id: sid, ...frame }) + "\n");
	function record(type, message, uuid = randomUUID()) {
		const row = { type, uuid, parentUuid, cwd, sessionId: sid, timestamp: new Date().toISOString(), message };
		fs.appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
		parentUuid = uuid;
		emit(row);
	}
	async function init(id, input) {
		if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) || (sid && id !== sid))
			throw new Error("Codex 返回的会话 ID 不匹配");
		sid = id;
		if (!file) {
			file = path.join(dir, sid + ".jsonl");
			const header = { type: "system", subtype: "init", uuid: randomUUID(), parentUuid: null, sessionId: sid, cwd, execution, collector: !!mcp?.length };
			if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(header) + "\n", { flag: "wx", mode: 0o600 });
			// Continue the active JSONL branch even after idle reaping.
			const stream = fs.createReadStream(file);
			for await (const line of createInterface({ input: stream })) {
				try { parentUuid = JSON.parse(line).uuid || parentUuid; } catch {}
			}
			emit(header);
		}
		record("user", input.message, input.uuid);
		report("UserPromptSubmit");
	}
	const answer = (text) => record("assistant", {
		role: "assistant", model: execution.model || "codex", content: [{ type: "text", text }],
	});
	// A configured Codex MCP takes precedence. For Collector tasks on hosts
	// with only the existing user-scoped stdio registration, start that same
	// process. Keep its environment out of Codex arguments and model tools.
	const config = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml");
	const registration = path.join(os.homedir(), ".claude.json");
	function collectorArgs(text) {
		if (!fs.existsSync(registration)) return [];
		if (!/collector|claim_items|resolve_items/i.test(text)) {
			if (!resume) return [];
			const history = path.join(dir, resume + ".jsonl");
			if (!fs.existsSync(history)) return [];
			const fd = fs.openSync(history, "r");
			try {
				const head = Buffer.alloc(4096);
				const line = head.subarray(0, fs.readSync(fd, head)).toString().split("\n")[0];
				if (!JSON.parse(line).collector) return [];
			} finally { fs.closeSync(fd); }
		}
		if (fs.existsSync(config) && /mcp_servers[.]["']?collector/i.test(fs.readFileSync(config, "utf8"))) return [];
		const server = JSON.parse(fs.readFileSync(registration, "utf8")).mcpServers?.collector;
		if (!server?.command || (server.type && server.type !== "stdio")) return [];
		const launch = `const s = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).mcpServers.collector;
			const p = require("node:child_process").spawn(s.command, s.args || [], { env: { ...process.env, ...s.env }, stdio: "inherit" });
			p.on("exit", code => process.exit(code ?? 1));`;
		return ["-c", "mcp_servers.collector.command=" + JSON.stringify(process.execPath),
			"-c", "mcp_servers.collector.args=" + JSON.stringify(["-e", launch, registration])];
	}
	let mcp;
	for await (const line of createInterface({ input: process.stdin })) {
		const input = JSON.parse(line);
		if (input.type !== "user") continue;
		const args = ["exec", "--json", "--skip-git-repo-check", "--sandbox", readOnly ? "read-only" : "workspace-write"];
		if (execution.model) args.push("--model", execution.model);
		if (execution.effort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(execution.effort));

		let tmp, last = "", failure = "", stderr = "", started = false, completed = false;
		let child;
		try {
			const text = [];
			for (const part of input.message.content) {
				if (part.type === "text") text.push(part.text);
				if (part.type === "image") {
					tmp ||= fs.mkdtempSync(path.join(os.tmpdir(), "cchive-"));
					const img = path.join(tmp, randomUUID() + ".png");
					fs.writeFileSync(img, Buffer.from(part.source.data, "base64"), { mode: 0o600 });
					args.push("--image", img);
				}
			}
			mcp ??= collectorArgs(text.join("\n"));
			// Keep all -c overrides at the exec level. A -c after "resume"
			// replaces overrides parsed before the subcommand in some CLI versions.
			args.push(...mcp);
			if (sid) args.push("resume", sid);
			const env = { ...process.env };
			delete env.CCHIVE_AGENT_TOKEN;
			delete env.COLLECTOR_NOTIFY_PAT;
			child = spawn(bin, [...args, "-"], { cwd, stdio: "pipe", env });
			const done = new Promise(resolve => {
				child.on("error", e => { failure = e.message; });
				child.on("close", resolve);
			});
			child.stderr.setEncoding("utf8").on("data", c => { stderr = (stderr + c).slice(-1200); });
			child.stdin.on("error", () => {}).end(text.join("\n"));
			for await (const raw of createInterface({ input: child.stdout })) {
				let event;
				try { event = JSON.parse(raw); } catch { continue; }
				if (event.type === "thread.started" && !started) {
					await init(event.thread_id, input);
					started = true;
				}
				if (event.type === "turn.failed") failure = event.error?.message || "Codex turn failed";
				if (event.type === "error") failure = event.message || "Codex error";
				if (event.type === "turn.completed") { completed = true; failure = ""; }
				if (started && event.type === "item.completed" && event.item?.type === "agent_message") {
					last = event.item.text;
					answer(last);
				}
			}
			const code = await done;
			if (code !== 0 || !started || !completed) failure ||= stderr.trim() || "Codex 未完成本轮任务";
		} catch (e) {
			child?.kill();
			failure = e.message;
		} finally {
			if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
		}
		if (failure) {
			last = "Codex: " + failure;
			if (started) answer(last);
			else process.stderr.write(last + "\n");
		}
		if (started) report("Stop");
		emit({ type: "result", subtype: failure ? "error_during_execution" : "success", is_error: !!failure, result: last });
	}
}
codexBridge();
