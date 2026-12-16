/**
 * @deepseek-ai/schemastery 的最小替身（仅供 host-session-selection 测试）。
 * 真包在 DSH 安装包（asar）里，裸 node 解析不到。buildConfig 只用到
 * array/object/string/union/const + required/default/volatile 这些链式修饰符；
 * 测试直接调 apply()，不经 Loader 校验，schema 节点只需可链式调用。
 */
function node() {
	const n = {
		required: () => n,
		default: () => n,
		volatile: () => n,
		describe: () => n,
	};
	return n;
}
const z = {
	array: () => node(),
	object: () => node(),
	string: () => node(),
	union: () => node(),
	const: () => node(),
};
export default z;
