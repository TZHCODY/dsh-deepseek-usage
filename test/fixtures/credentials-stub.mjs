/**
 * @deepseek-ai/dsh-credentials 的最小替身（仅供 host-session-selection 测试）。
 * 真包在 DSH 安装包里，依赖链（cordis / dsh-brand / launch-environment）无法在
 * 裸 node 下解析；本测试只走 kind=none 路径，不触碰凭据存储，credentialRef 的
 * 行为按真包逐字复刻（正则校验 + 原样返回；brand 只是类型标记，运行期无行为）。
 */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function credentialRef(value) {
	if (!REF_PATTERN.test(value)) throw new TypeError(`credential ref "${value}" must match ${String(REF_PATTERN)}`);
	return value;
}
