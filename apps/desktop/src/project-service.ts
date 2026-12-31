import {
	FlowDocSchema,
	UiDocSchema,
	upgradePageDocToUiDoc,
	validateFlow,
	type Diagnostic,
	type FlowDoc,
	type UiDoc,
} from '@flowquanta/ir';
import type { Project, ProfileId } from '@flowquanta/compiler';
import {
	createBrowserProject,
	loadBrowserSources,
	loadSuites,
	registerBrowserAsset,
	saveSuite,
	type BrowserProjectInfo,
	type ProjectFileAdapter,
} from '@flowquanta/lgdf/browser';
import { parseTestCaseDocument } from '@flowquanta/runtime';
import { demoteImportedHelpers } from '@flowquanta/ai';
import type { Suite } from './release-panel';

export type ProjectSources = Project & {
	suites?: Suite[];
	paths: Map<string, string>;
	pages?: UiDoc[];
	pagePaths?: Map<string, string>;
};

export type ProjectFlowError = {
	flowId: string;
	flowName: string;
	diagnostic: Diagnostic;
};

export function validateProjectFlows(flows: readonly FlowDoc[]): ProjectFlowError[] {
	return flows.flatMap((flow) =>
		validateFlow(flow)
			.filter((diagnostic) => diagnostic.severity === 'error')
			.map((diagnostic) => ({ flowId: flow.id, flowName: flow.name, diagnostic })),
	);
}

export function projectEditSignature(sources: ProjectSources, currentFlow: FlowDoc): string {
	const flows = sources.flows.length
		? sources.flows.map((flow) => (flow.id === currentFlow.id ? currentFlow : flow))
		: [currentFlow];
	const entries = (paths: Map<string, string> | undefined) =>
		[...(paths ?? new Map())].sort(([left], [right]) => left.localeCompare(right));
	return JSON.stringify({
		flows,
		paths: entries(sources.paths),
		pages: sources.pages ?? [],
		pagePaths: entries(sources.pagePaths),
		suites: sources.suites ?? [],
		models: sources.models ?? [],
		entryFlow: sources.entryFlow ?? currentFlow.id,
		entryMode: sources.entryMode ?? 'script',
		commentPolicy: sources.commentPolicy ?? 'user-first',
	});
}

export type LoadedProject = {
	info: BrowserProjectInfo;
	sources: ProjectSources;
	entry: Project['flows'][number];
	config: {
		defaultTarget?: string;
		entryFlow?: string;
		entryMode?: 'script' | 'cli' | 'http';
		commentPolicy?: 'user-first' | 'user-only' | 'off';
	};
};

export async function loadProject(adapter: ProjectFileAdapter): Promise<LoadedProject> {
	const {
		info,
		config,
		flows: assets,
		pages: pageAssets,
		models,
	} = await loadBrowserSources(adapter);
	const flows = assets.map((asset) => FlowDocSchema.parse(demoteImportedHelpers(asset.data)));
	const pages = pageAssets.map((asset) => {
		const page = UiDocSchema.parse(asset.data);
		return page.platform ? page : upgradePageDocToUiDoc(page);
	});
	const suites = (await loadSuites(adapter)).map(({ path, data }) => ({
		path,
		...parseTestCaseDocument(data),
	}));
	if (new Set(pages.map((page) => page.id)).size !== pages.length)
		throw Error('页面 ID 重复，请检查工程。');
	const entry = flows.find((flow) => flow.id === config.entryFlow) ?? flows[0];
	if (!entry) throw Error('此工程尚无 Flow 资源。');
	return {
		info,
		entry,
		config,
		sources: {
			flows,
			suites,
			pages,
			pagePaths: new Map(pages.map((page, index) => [page.id, pageAssets[index]!.path])),
			models: models as Required<Project>['models'],
			paths: new Map(flows.map((flow, index) => [flow.id, assets[index]!.path])),
			entryFlow: config.entryFlow ?? entry.id,
			entryMode: config.entryMode ?? 'script',
			commentPolicy: config.commentPolicy ?? 'user-first',
		},
	};
}

export type SaveProjectOptions = {
	target: ProfileId;
	entryFlow: string;
	entryMode: 'script' | 'http' | 'cli';
	saveTarget: (
		adapter: ProjectFileAdapter,
		target: ProfileId,
		entry: { entryFlow: string; entryMode: 'script' | 'http' | 'cli' },
	) => Promise<void>;
};

export async function saveProject(
	adapter: ProjectFileAdapter,
	sources: ProjectSources,
	options: SaveProjectOptions,
): Promise<void> {
	for (const doc of sources.flows) {
		const flow = FlowDocSchema.parse(doc);
		const path = sources.paths.get(flow.id) ?? `assets/flow/${flow.id}.flow.json`;
		await registerBrowserAsset(adapter, path, JSON.stringify(flow), {
			type: 'text',
			mime: 'application/json',
		});
	}
	for (const doc of sources.pages ?? []) {
		const page = UiDocSchema.parse(doc);
		await registerBrowserAsset(
			adapter,
			sources.pagePaths?.get(page.id) ?? `assets/ui/${page.id}.ui.json`,
			JSON.stringify(page),
		);
	}
	for (const suite of sources.suites ?? [])
		await saveSuite(adapter, suite.path, suite.flowId, suite.cases);
	await options.saveTarget(adapter, options.target, {
		entryFlow: options.entryFlow,
		entryMode: options.entryMode,
	});
}

export async function createProjectStorage(
	adapter: ProjectFileAdapter,
	name: string,
	displayName = name,
): Promise<void> {
	await createBrowserProject(adapter, name, displayName);
}
