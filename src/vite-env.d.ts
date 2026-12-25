/** vite 注入的编译期环境标识：生产构建把 DEV 替换为 false 常量，
 *  相关分支（Sidebar 的 DEV 徽标等）随之整段树摇，零运行时开销 */
interface ImportMetaEnv {
	readonly DEV: boolean;
}

interface ImportMeta {
	readonly env: ImportMetaEnv;
	/** i18n 字典聚合用的 vite glob（src/i18n）：locales/{zh,en}/*.ts eager 内联，
	 *  编译期进包离线可用 */
	readonly glob: <T>(pattern: string, opts: { eager: boolean }) => Record<string, T>;
}

/** 语义版本（vite define 从 src-tauri/tauri.conf.json 注入——Android
 *  应用内更新与 manifest 比对的当前版本号） */
declare const __APP_VERSION__: string;
