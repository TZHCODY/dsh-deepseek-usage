/**
 * 宿主路由的会话级模型选择：客户端把当前对话的 modelSelection（provider/model）
 * 随 ?provider=&model= 传来时，用量路由必须按它查账户与单价；不带参数（或参数
 * 不完整 / 超长）时回退 agentDefaultModel 的全局默认。
 *
 * 用未知 provider（能力表 kind=none）做断言：这条路径不读凭据、不联网、不碰
 * 本地状态文件，响应里的 provider.id / pricing.requested 直接反映路由用了谁。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

// 真包 @deepseek-ai/dsh-credentials 在 DSH 安装包（asar）里，裸 node 解析不到；
// 本测试只走 kind=none 路径，不触碰凭据存储，用逐字复刻的最小替身接上。
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '@deepseek-ai/dsh-credentials') {
			return { url: pathToFileURL(join(import.meta.dirname, 'fixtures', 'credentials-stub.mjs')).href, shortCircuit: true };
		}
		if (specifier === '@deepseek-ai/schemastery') {
			return { url: pathToFileURL(join(import.meta.dirname, 'fixtures', 'schemastery-stub.mjs')).href, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
});
const { apply } = await import('../lib/index.js');

const ROUTE = '/api/deepseek-usage';

function setup() {
	const routes = new Map();
	const ctx = {
		webServer: {
			host: '127.0.0.1',
			register(route) { routes.set(route.path, route); return () => {}; },
		},
		effect: (fn) => fn(),
		get(name) {
			if (name === 'agentDefaultModel') {
				return { currentSelection: () => ({ provider: 'fallback-provider', model: 'fallback-model' }) };
			}
			return undefined;
		},
		logger: { warn() {}, info() {} },
	};
	apply(ctx, {});
	const route = routes.get(ROUTE);
	assert.ok(route, '用量路由应已注册');
	return route;
}

async function request(route, query) {
	const res = {
		statusCode: 0,
		headers: {},
		body: '',
		writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers ?? {}); },
		end(chunk) { this.body = chunk ?? ''; },
	};
	const req = {
		method: 'GET',
		url: ROUTE + (query ? `?${query}` : ''),
		headers: { host: '127.0.0.1:55534' },
	};
	await route.handler(req, res);
	assert.equal(res.statusCode, 200, `应 200：${res.body}`);
	return JSON.parse(res.body);
}

test('带 provider+model：按会话级选择查账户，覆盖全局默认', async () => {
	const route = setup();
	const body = await request(route, 'lang=zh&provider=session-provider&model=session-model');
	assert.equal(body.provider.id, 'session-provider');
	assert.equal(body.pricing.requested, 'session-model');
	assert.equal(body.pricing.provider, 'session-provider');
});

test('不带参数：回退 agentDefaultModel 全局默认', async () => {
	const route = setup();
	const body = await request(route, 'lang=zh');
	assert.equal(body.provider.id, 'fallback-provider');
	assert.equal(body.pricing.requested, 'fallback-model');
});

test('只有 provider 没有 model（或反之）：视为不完整，回退全局默认', async () => {
	const route = setup();
	const onlyProvider = await request(route, 'provider=session-provider');
	assert.equal(onlyProvider.provider.id, 'fallback-provider');
	const onlyModel = await request(route, 'model=session-model');
	assert.equal(onlyModel.provider.id, 'fallback-provider');
});

test('超长参数被丢弃：回退全局默认，不把任意长文本带进展示层', async () => {
	const route = setup();
	const long = 'x'.repeat(201);
	const body = await request(route, `provider=${long}&model=session-model`);
	assert.equal(body.provider.id, 'fallback-provider');
});

test('URL 编码的 provider/model 正确解码', async () => {
	const route = setup();
	const body = await request(route, 'provider=qwen-token-plan-individual-cn&model=qwen4-max%2Fplus');
	assert.equal(body.provider.id, 'qwen-token-plan-individual-cn');
	assert.equal(body.pricing.requested, 'qwen4-max/plus');
});
