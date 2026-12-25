import path from "node:path";
import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";

const host = process.env.TAURI_DEV_HOST;

/** 语义版本（tauri.conf.json 单一来源——Android 应用内更新的版本比对源） */
const APP_VERSION = JSON.parse(
	readFileSync(path.resolve(__dirname, "./src-tauri/tauri.conf.json"), "utf8"),
).version as string;

/** dev 下下载页的 `/api/geo` 替身（线上由 update-worker 按 CF 元数据应答；
 *  本地没有 request.cf，固定返回国内源，与 collector gw-server 同口径）。 */
function landingDev(): Plugin {
	return {
		name: "cchive-landing-dev",
		configureServer(server) {
			server.middlewares.use("/api/geo", (_req, res) => {
				res.setHeader("Content-Type", "application/json");
				res.setHeader("Cache-Control", "no-store");
				res.end(JSON.stringify({ cn: true }));
			});
		},
	};
}

// https://vitejs.dev/config/
export default defineConfig({
	define: {
		__APP_VERSION__: JSON.stringify(APP_VERSION),
	},
	plugins: [react(), tailwindcss(), landingDev()],
	resolve: {
		alias: {
			"@": path.resolve(__dirname, "./src"),
		},
	},
	// Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
	//
	// 1. prevent vite from obscuring rust errors
	clearScreen: false,
	// 2. tauri expects a fixed port, fail if that port is not available
	server: {
		port: 1420,
		strictPort: true,
		host: host || false,
		hmr: host
			? {
					protocol: "ws",
					host,
					port: 1421,
				}
			: undefined,
		watch: {
			// 3. tell vite to ignore watching `src-tauri`
			ignored: ["**/src-tauri/**"],
		},
		// 下载页版本行在 dev 也没有同域 manifest：代理到线上（拉不到时页面
		// 静默隐藏版本行，不阻塞渲染）
		proxy: {
			"/updates": {
				target: "https://cchive.instantdb.pro",
				changeOrigin: true,
			},
		},
	},
});
