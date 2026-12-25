import { Prism } from "prism-react-renderer";

// prismjs 的扩展文法组件(bash、toml 等)求值时从全局取 Prism 实例，
// 而 import 会被提升——拆成两个文件保证顺序：本模块先挂全局，prism-extra 再加载组件。
(globalThis as { Prism?: unknown }).Prism = Prism;
