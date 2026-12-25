// 额外文法(prism-react-renderer 未内置):bash 是工具输出与脚本的高频语言，toml 对应 Cargo.toml。
// 只做副作用加载，顺序依赖 prism-extra-setup 先把 Prism 挂到全局。
import "./prism-extra-setup";
import "prismjs/components/prism-bash";
import "prismjs/components/prism-toml";
