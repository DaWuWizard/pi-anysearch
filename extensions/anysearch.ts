/**
 * anysearch — 把 AnySearch 置为 Pi 原生工具
 *
 * AnySearch 本质是一个 HTTP JSON-RPC 2.0 服务（https://api.anysearch.com/mcp）。
 * 这里用 pi.registerTool() 把它封装成 4 个原生工具，供 LLM 直接调用，
 * 无需再走 skill 文档、也无需 shell 调用。
 *
 * 工具：
 *   asearch         通用 / 垂直域搜索
 *   aextract        抓取完整页面内容（Markdown）
 *   abatch          并行批量搜索
 *   asub_domains    查询垂直域的子域结构（垂直搜索前用）
 *
 * 认证（安全设计）：
 *   只通过环境变量 ANYSEARCH_API_KEY 提供密钥（推荐），或当前工作目录下的
 *   .env 文件中 ANYSEARCH_API_KEY=<key>。本扩展不包含、不读取任何硬编码密钥，
 *   也不绑定任何固定的本地路径。未配置密钥时退回到匿名访问（较低速率限制）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { join } from "path";
import { readFileSync, existsSync } from "fs";

const ENDPOINT = "https://api.anysearch.com/mcp";

// ---------------------------------------------------------------------------
// API Key 解析（每次调用按当前 cwd 解析，路径不写死）
// 优先级：环境变量 > 当前工作目录下的 .env
// ---------------------------------------------------------------------------
function resolveApiKey(cwd: string): string {
	if (process.env.ANYSEARCH_API_KEY && process.env.ANYSEARCH_API_KEY.trim()) {
		return process.env.ANYSEARCH_API_KEY.trim();
	}
	try {
		const envPath = join(cwd, ".env");
		if (existsSync(envPath)) {
			const txt = readFileSync(envPath, "utf8");
			for (const line of txt.split("\n")) {
				const m = line.match(/^ANYSEARCH_API_KEY\s*=\s*(.+)\s*$/);
				if (m && m[1] && !m[1].startsWith("#")) return m[1].trim();
			}
		}
	} catch {
		/* ignore */
	}
	return "";
}

// ---------------------------------------------------------------------------
// 核心调用：POST JSON-RPC 到 /mcp
// ---------------------------------------------------------------------------
async function callAnySearch(toolName: string, arguments_: Record<string, unknown>, cwd: string): Promise<string> {
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	const apiKey = resolveApiKey(cwd);
	if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

	const payload = {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: toolName, arguments: arguments_ },
	};

	const resp = await fetch(ENDPOINT, {
		method: "POST",
		headers,
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(30_000),
	});

	if (!resp.ok) {
		throw new Error(`AnySearch HTTP ${resp.status}: ${await resp.text()}`);
	}

	const json: any = await resp.json().catch(() => ({}));
	if (json.error) {
		throw new Error(`AnySearch error: ${JSON.stringify(json.error)}`);
	}

	const content = json?.result?.content;
	if (Array.isArray(content)) {
		return content.map((c: any) => (c?.text ?? "")).join("\n");
	}
	return JSON.stringify(json);
}

// ===========================================================================
// 工具定义
// ===========================================================================
export default function anysearchExtension(pi: ExtensionAPI) {
	// ---------- search ----------
	pi.registerTool({
		name: "asearch",
		label: "AnySearch",
		description:
			"实时网络搜索。垂直优先规则【必须遵守】：若查询属于或重叠任一垂直域（finance/social_media/academic/legal/health/business/security/ip/code/energy/environment/agriculture/travel/film/gaming），必须先调 asub_domains 发现正确的 sub_domain 和必填参数，再带 domain/sub_domain/sub_domain_params 搜索——垂直搜索明显优于通用 web 搜索。纯百科类零域重叠的查询（罕见例外）才省略 domain 做通用搜索；不确定是否垂直时，用 abatch 并行（1 条通用 + N 条垂直）以覆盖率胜过猜测。",
		promptSnippet: "实时搜索（web + 垂直域）。垂直优先：命中垂直域先 asub_domains",
		parameters: Type.Object({
			query: Type.String({ description: "搜索查询语句" }),
			max_results: Type.Optional(Type.Number({ description: "结果数 1-10，默认 10" })),
			domain: Type.Optional(
				Type.String({
					description:
						"垂直域：general/social_media/finance/academic/legal/health/business/security/ip/code/energy/environment/agriculture/travel/film/gaming。非垂直查询省略。",
				})
			),
			sub_domain: Type.Optional(Type.String({ description: "垂直域子域，先用 asub_domains 查询" })),
			sub_domain_params: Type.Optional(Type.String({ description: "垂直搜索参数，key=value 或 JSON，如 type=stock,symbol=AAPL,cn_code=" })),
		}),
		async execute(_id, params: any, _signal, _onUpdate, ctx: any) {
			const args: Record<string, unknown> = { query: params.query };
			if (params.max_results !== undefined) args.max_results = params.max_results;
			if (params.domain) args.domain = params.domain;
			if (params.sub_domain) args.sub_domain = params.sub_domain;
			if (params.sub_domain_params) args.sub_domain_params = params.sub_domain_params;
			const text = await callAnySearch("search", args, ctx?.cwd ?? process.cwd());
			return { content: [{ type: "text", text }], details: { query: params.query, domain: params.domain ?? "general" } };
		},
	});

	// ---------- extract ----------
	pi.registerTool({
		name: "aextract",
		label: "AnySearch Extract",
		description:
			"抓取并提取网页完整内容，输出为 Markdown（已去噪，比单纯搜索片段更全）。用于阅读文档、文章正文等。",
		promptSnippet: "提取网页完整正文（Markdown）",
		parameters: Type.Object({
			url: Type.String({ description: "要提取的页面 URL" }),
		}),
		async execute(_id, params: any, _signal, _onUpdate, ctx: any) {
			const text = await callAnySearch("extract", { url: params.url }, ctx?.cwd ?? process.cwd());
			return { content: [{ type: "text", text }], details: { url: params.url } };
		},
	});

	// ---------- batch ----------
	pi.registerTool({
		name: "abatch",
		label: "AnySearch Batch",
		description:
			"并行批量搜索多个独立查询，一次返回全部结果（比逐个 search 快、省 token）。queries 为字符串数组。垂直优先：若某查询命中垂直域，可先 asub_domains 后再以 domain 项混合并行；不确定是否垂直时，用「1 条通用 + N 条垂直」的混合批量以覆盖率胜过猜测。",
		promptSnippet: "并行批量搜索。不确定垂直域时可用混合批量",
		parameters: Type.Object({
			queries: Type.Array(Type.String({ description: "多个独立查询语句" })),
			max_results: Type.Optional(Type.Number({ description: "每个查询结果数，默认 10" })),
		}),
		async execute(_id, params: any, _signal, _onUpdate, ctx: any) {
			const args: Record<string, unknown> = { queries: params.queries };
			if (params.max_results !== undefined) args.max_results = params.max_results;
			const text = await callAnySearch("batch_search", args, ctx?.cwd ?? process.cwd());
			return { content: [{ type: "text", text }], details: { queries: params.queries.length } };
		},
	});

	// ---------- sub_domains ----------
	pi.registerTool({
		name: "asub_domains",
		label: "AnySearch SubDomains",
		description:
			"查询指定垂直域下的所有子域及其查询格式、必填参数。做垂直搜索（finance/academic/health/code/legal 等）前先调用。",
		promptSnippet: "查询垂直搜索子域及参数",
		parameters: Type.Object({
			domains: Type.Array(Type.String({ description: "域名列表，如 [\"finance\"] 或 [\"finance\",\"health\"]" })),
		}),
		async execute(_id, params: any, _signal, _onUpdate, ctx: any) {
			const text = await callAnySearch("get_sub_domains", { domains: params.domains }, ctx?.cwd ?? process.cwd());
			return { content: [{ type: "text", text }], details: { domains: params.domains } };
		},
	});
}
