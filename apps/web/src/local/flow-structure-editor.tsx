import { useEffect, useState, type ReactNode } from 'react';
import {
	FlowDocSchema,
	StatementSchema,
	type FlowDoc,
	type Statement,
	type TypeRef,
} from '@flowquanta/ir';
import { createStatement, type NodeKind } from '@flowquanta/editor';
import {
	replaceFlowRootBooleanField,
	replaceFlowRootNumberField,
	replaceFlowRootSlotBooleanField,
	replaceFlowRootStringField,
	replaceFlowRootSlotStringField,
	replaceFlowRootSlotNumberField,
	rewriteFlowRootSlot,
	rewriteFlowRootNodes,
} from './flow-canvas-adapter';

type EditableTextField = { label: string; path: string[]; text: string };
type EditableNumberField = { label: string; path: string[]; text: string };
type EditableBooleanField = { label: string; path: string[]; value: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** In-memory FlowDoc drafts stay camelCase; the LGDF serializer applies persisted snake_case. */
function serializeFlowDraftStatement(statement: Statement): string {
	return JSON.stringify(statement, null, '\t');
}

function supportsStringPath(step: Record<string, unknown>, path: readonly string[]): boolean {
	const pathKey = path.join('.');
	if (step.kind === 'note') return pathKey === 'text' && typeof step.text === 'string';
	if (step.kind === 'return')
		return (
			pathKey === 'value.value' &&
			isRecord(step.value) &&
			step.value.kind === 'lit' &&
			step.value.type === 'string' &&
			typeof step.value.value === 'string'
		);
	if (step.kind === 'let')
		return (
			(pathKey === 'name' && typeof step.name === 'string') ||
			(pathKey === 'init.value' &&
				isRecord(step.init) &&
				step.init.kind === 'lit' &&
				step.init.type === 'string' &&
				typeof step.init.value === 'string')
		);
	if (step.kind === 'assign')
		return (
			(pathKey === 'target.name' &&
				isRecord(step.target) &&
				step.target.kind === 'var' &&
				typeof step.target.name === 'string') ||
			(pathKey === 'value.value' &&
				isRecord(step.value) &&
				step.value.kind === 'lit' &&
				step.value.type === 'string' &&
				typeof step.value.value === 'string')
		);
	if (step.kind === 'foreach')
		return (
			(pathKey === 'item' && typeof step.item === 'string') ||
			(pathKey === 'index' && typeof step.index === 'string')
		);
	return false;
}

function editableTextFields(step: Statement): EditableTextField[] {
	if (step.kind === 'note') return [{ label: '说明文字', path: ['text'], text: step.text }];
	if (step.kind === 'foreach')
		return [
			{ label: '遍历项名称', path: ['item'], text: step.item },
			...(step.index !== undefined
				? [{ label: '索引名称', path: ['index'], text: step.index }]
				: []),
		];
	if (step.kind === 'return' && step.value?.kind === 'lit' && step.value.type === 'string')
		return [{ label: '返回文本', path: ['value', 'value'], text: step.value.value as string }];
	if (step.kind === 'let')
		return [
			{ label: '变量名称', path: ['name'], text: step.name },
			...(step.init.kind === 'lit' && step.init.type === 'string'
				? [{ label: '初始文本值', path: ['init', 'value'], text: step.init.value as string }]
				: []),
		];
	if (step.kind === 'assign')
		return [
			...(step.target.kind === 'var'
				? [{ label: '赋值目标变量', path: ['target', 'name'], text: step.target.name }]
				: []),
			...(step.value.kind === 'lit' && step.value.type === 'string'
				? [
						{
							label: '赋值文本',
							path: ['value', 'value'],
							text: step.value.value as string,
						},
					]
				: []),
		];
	return [];
}

function editableNumberFields(step: Statement): EditableNumberField[] {
	const literal =
		step.kind === 'return'
			? step.value
			: step.kind === 'let'
				? step.init
				: step.kind === 'assign'
					? step.value
					: undefined;
	if (
		literal?.kind !== 'lit' ||
		(literal.type !== 'number' && literal.type !== 'integer') ||
		typeof literal.value !== 'number' ||
		!Number.isFinite(literal.value) ||
		(Number.isInteger(literal.value) && !Number.isSafeInteger(literal.value)) ||
		Object.is(literal.value, -0)
	)
		return [];
	return [
		{
			label: step.kind === 'return' ? '返回数值' : step.kind === 'let' ? '初始数值' : '赋值数值',
			path:
				step.kind === 'return'
					? ['value', 'value']
					: step.kind === 'let'
						? ['init', 'value']
						: ['value', 'value'],
			text: String(literal.value),
		},
	];
}

function editableBooleanFields(step: Statement): EditableBooleanField[] {
	if (
		(step.kind === 'if' || step.kind === 'while' || step.kind === 'doWhile') &&
		step.cond.kind === 'lit' &&
		step.cond.type === 'boolean' &&
		typeof step.cond.value === 'boolean'
	)
		return [
			{
				label: step.kind === 'if' ? '条件成立时进入分支' : '条件成立时继续循环',
				path: ['cond', 'value'],
				value: step.cond.value,
			},
		];
	return [];
}

type EditableSlot = { name: 'then' | 'else' | 'body'; label: string; nodes: Statement[] };

function editableSlots(step: Statement): EditableSlot[] {
	if (step.kind === 'if')
		return [
			{ name: 'then', label: '条件成立分支', nodes: step.then },
			{ name: 'else', label: '条件不成立分支', nodes: step.else },
		];
	if (step.kind === 'foreach' || step.kind === 'while' || step.kind === 'doWhile')
		return [{ name: 'body', label: '循环步骤', nodes: step.body }];
	return [];
}

/** Adds a simple statement to an editable direct slot without reserializing the Flow. */
export function addFlowSlotStep(
	source: string,
	parentId: string,
	slotName: EditableSlot['name'],
	kind: 'note' | 'return',
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const matches = parsed.body.filter((step) => isRecord(step) && step.id === parentId);
		if (matches.length !== 1) return undefined;
		const parent = matches[0];
		if (!isRecord(parent) || !Array.isArray(parent[slotName])) return undefined;
		const children = parent[slotName];
		const ids = children.map((child) => (isRecord(child) ? child.id : undefined));
		if (ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length)
			return undefined;
		const statement = createStatement(kind);
		return rewriteFlowRootSlot(source, parentId, slotName, ids as string[], {
			id: statement.id,
			json: serializeFlowDraftStatement(statement),
		});
	} catch {
		return undefined;
	}
}

/** Removes one direct child from an editable root control-flow slot. */
export function removeFlowSlotStep(
	source: string,
	parentId: string,
	slotName: EditableSlot['name'],
	childId: string,
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const matches = parsed.body.filter((step) => isRecord(step) && step.id === parentId);
		if (matches.length !== 1) return undefined;
		const parent = matches[0];
		if (!isRecord(parent) || !Array.isArray(parent[slotName])) return undefined;
		const children = parent[slotName];
		const ids = children.map((child) => (isRecord(child) ? child.id : undefined));
		if (
			ids.some((id) => typeof id !== 'string') ||
			new Set(ids).size !== ids.length ||
			!ids.includes(childId)
		)
			return undefined;
		return rewriteFlowRootSlot(
			source,
			parentId,
			slotName,
			(ids as string[]).filter((id) => id !== childId),
		);
	} catch {
		return undefined;
	}
}

/** Moves one direct child up or down without reserializing the slot or its siblings. */
export function moveFlowSlotStep(
	source: string,
	parentId: string,
	slotName: EditableSlot['name'],
	childId: string,
	direction: -1 | 1,
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const matches = parsed.body.filter((step) => isRecord(step) && step.id === parentId);
		if (matches.length !== 1) return undefined;
		const parent = matches[0];
		if (!isRecord(parent) || !Array.isArray(parent[slotName])) return undefined;
		const ids = parent[slotName].map((child) => (isRecord(child) ? child.id : undefined));
		if (ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length)
			return undefined;
		const order = ids as string[];
		const index = order.indexOf(childId);
		const target = index + direction;
		if (index < 0 || target < 0 || target >= order.length) return undefined;
		[order[index], order[target]] = [order[target]!, order[index]!];
		return rewriteFlowRootSlot(source, parentId, slotName, order);
	} catch {
		return undefined;
	}
}

/** Updates one supported string field without normalizing or dropping forward fields. */
export function editFlowStepText(source: string, index: number, text: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const oldStep = parsed.body[index];
		if (!isRecord(oldStep)) return undefined;
		if (oldStep.kind === 'note' && typeof oldStep.text === 'string') {
			return typeof oldStep.id === 'string'
				? replaceFlowRootStringField(source, oldStep.id, ['text'], text)
				: undefined;
		} else if (
			oldStep.kind === 'return' &&
			isRecord(oldStep.value) &&
			oldStep.value.kind === 'lit' &&
			oldStep.value.type === 'string'
		) {
			return typeof oldStep.id === 'string'
				? replaceFlowRootStringField(source, oldStep.id, ['value', 'value'], text)
				: undefined;
		} else {
			return undefined;
		}
	} catch {
		return undefined;
	}
}

export function editFlowStepString(
	source: string,
	index: number,
	propertyPath: readonly string[],
	text: string,
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const step = parsed.body[index];
		if (!isRecord(step) || typeof step.id !== 'string' || !supportsStringPath(step, propertyPath))
			return undefined;
		const updated = replaceFlowRootStringField(source, step.id, propertyPath, text);
		if (updated === undefined) return undefined;
		const next: unknown = JSON.parse(updated);
		if (!isRecord(next) || !Array.isArray(next.body)) return undefined;
		return StatementSchema.safeParse(next.body[index]).success ? updated : undefined;
	} catch {
		return undefined;
	}
}

/** Edits a safe numeric literal token without converting neighboring raw JSON through Number. */
export function editFlowStepNumber(
	source: string,
	index: number,
	propertyPath: readonly string[],
	jsonNumber: string,
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const step = parsed.body[index];
		if (!isRecord(step) || typeof step.id !== 'string') return undefined;
		const updated = replaceFlowRootNumberField(source, step.id, propertyPath, jsonNumber);
		if (updated === undefined) return undefined;
		const next: unknown = JSON.parse(updated);
		if (!isRecord(next) || !Array.isArray(next.body)) return undefined;
		return StatementSchema.safeParse(next.body[index]).success ? updated : undefined;
	} catch {
		return undefined;
	}
}

export function editFlowStepBoolean(
	source: string,
	index: number,
	propertyPath: readonly string[],
	value: boolean,
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const step = parsed.body[index];
		if (!isRecord(step) || typeof step.id !== 'string') return undefined;
		if (
			propertyPath.length !== 2 ||
			propertyPath[0] !== 'cond' ||
			propertyPath[1] !== 'value' ||
			(step.kind !== 'if' && step.kind !== 'while' && step.kind !== 'doWhile') ||
			!isRecord(step.cond) ||
			step.cond.kind !== 'lit' ||
			step.cond.type !== 'boolean' ||
			typeof step.cond.value !== 'boolean'
		)
			return undefined;
		const updated = replaceFlowRootBooleanField(source, step.id, propertyPath, value);
		if (updated === undefined) return undefined;
		const next: unknown = JSON.parse(updated);
		if (!isRecord(next) || !Array.isArray(next.body)) return undefined;
		return StatementSchema.safeParse(next.body[index]).success ? updated : undefined;
	} catch {
		return undefined;
	}
}

/** Edits a supported direct child field without normalizing neighboring draft data. */
export function editFlowSlotStepString(
	source: string,
	ownerId: string,
	slotName: EditableSlot['name'],
	childId: string,
	propertyPath: readonly string[],
	text: string,
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const owners = parsed.body.filter((node) => isRecord(node) && node.id === ownerId);
		if (owners.length !== 1 || !isRecord(owners[0]) || !Array.isArray(owners[0][slotName]))
			return undefined;
		const children = owners[0][slotName];
		const matches = children.filter((node) => isRecord(node) && node.id === childId);
		if (
			matches.length !== 1 ||
			!isRecord(matches[0]) ||
			!supportsStringPath(matches[0], propertyPath)
		)
			return undefined;
		const edited = replaceFlowRootSlotStringField(
			source,
			ownerId,
			slotName,
			childId,
			propertyPath,
			text,
		);
		if (edited === undefined) return undefined;
		const parsedEdited: unknown = JSON.parse(edited);
		if (!isRecord(parsedEdited) || !Array.isArray(parsedEdited.body)) return undefined;
		const changedOwner = parsedEdited.body.find((node) => isRecord(node) && node.id === ownerId);
		if (!isRecord(changedOwner) || !Array.isArray(changedOwner[slotName])) return undefined;
		const changedChild = changedOwner[slotName].find(
			(node) => isRecord(node) && node.id === childId,
		);
		return isRecord(changedChild) && StatementSchema.safeParse(changedChild).success
			? edited
			: undefined;
	} catch {
		return undefined;
	}
}

/** Edits a direct nested if/loop literal condition while preserving neighboring raw values. */
export function editFlowSlotStepBoolean(
	source: string,
	ownerId: string,
	slotName: EditableSlot['name'],
	childId: string,
	propertyPath: readonly string[],
	value: boolean,
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const owners = parsed.body.filter((node) => isRecord(node) && node.id === ownerId);
		if (owners.length !== 1 || !isRecord(owners[0]) || !Array.isArray(owners[0][slotName]))
			return undefined;
		const children = owners[0][slotName];
		const matches = children.filter((node) => isRecord(node) && node.id === childId);
		if (
			matches.length !== 1 ||
			!isRecord(matches[0]) ||
			!editableBooleanFields(matches[0] as Statement).some(
				(field) => field.path.join('.') === propertyPath.join('.'),
			)
		)
			return undefined;
		const edited = replaceFlowRootSlotBooleanField(
			source,
			ownerId,
			slotName,
			childId,
			propertyPath,
			value,
		);
		if (edited === undefined) return undefined;
		const parsedEdited: unknown = JSON.parse(edited);
		if (!isRecord(parsedEdited) || !Array.isArray(parsedEdited.body)) return undefined;
		const changedOwner = parsedEdited.body.find((node) => isRecord(node) && node.id === ownerId);
		if (!isRecord(changedOwner) || !Array.isArray(changedOwner[slotName])) return undefined;
		const changedChild = changedOwner[slotName].find(
			(node) => isRecord(node) && node.id === childId,
		);
		return isRecord(changedChild) && StatementSchema.safeParse(changedChild).success
			? edited
			: undefined;
	} catch {
		return undefined;
	}
}

/** Edits an exact supported numeric literal in a direct child slot. */
export function editFlowSlotStepNumber(
	source: string,
	ownerId: string,
	slotName: 'then' | 'else' | 'body',
	childId: string,
	propertyPath: readonly string[],
	text: string,
): string | undefined {
	const updated = replaceFlowRootSlotNumberField(
		source,
		ownerId,
		slotName,
		childId,
		propertyPath,
		text,
	);
	if (updated === undefined) return undefined;
	const flow = flowFromSource(updated);
	return flow?.body.some((root) => {
		if (root.id !== ownerId) return false;
		const slot = editableSlots(root).find((candidate) => candidate.name === slotName);
		return slot?.nodes.some(
			(child) => child.id === childId && StatementSchema.safeParse(child).success,
		);
	})
		? updated
		: undefined;
}

/** Appends one supported statement to the root sequence, retaining unknown fields. */
export function addFlowRootStep(source: string, kind: NodeKind): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const existingIds = new Set<string>();
		const collectIds = (value: unknown): void => {
			if (Array.isArray(value)) {
				value.forEach(collectIds);
			} else if (isRecord(value)) {
				if (typeof value.id === 'string' && typeof value.kind === 'string')
					existingIds.add(value.id);
				Object.values(value).forEach(collectIds);
			}
		};
		collectIds(parsed);
		let statement = createStatement(kind);
		if (existingIds.has(statement.id)) {
			const uniqueId = `n_${crypto.randomUUID()}`;
			if (existingIds.has(uniqueId)) return undefined;
			statement = { ...statement, id: uniqueId };
		}
		const ids = parsed.body.map((item) => (isRecord(item) ? item.id : undefined));
		if (
			ids.some((id) => typeof id !== 'string') ||
			new Set(ids).size !== ids.length ||
			ids.includes(statement.id)
		)
			return undefined;
		return rewriteFlowRootNodes(source, ids as string[], {
			id: statement.id,
			json: serializeFlowDraftStatement(statement),
		});
	} catch {
		return undefined;
	}
}

/** Removes one root-level statement by ID. Nested nodes are left untouched. */
export function removeFlowRootStep(source: string, id: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const index = parsed.body.findIndex((item) => isRecord(item) && item.id === id);
		if (index < 0) return undefined;
		const ids = parsed.body.map((item) => (isRecord(item) ? item.id : undefined));
		if (ids.some((rootId) => typeof rootId !== 'string') || new Set(ids).size !== ids.length)
			return undefined;
		return rewriteFlowRootNodes(
			source,
			(ids as string[]).filter((rootId) => rootId !== id),
		);
	} catch {
		return undefined;
	}
}

function displayType(type: TypeRef): string {
	return typeof type === 'string' ? type : JSON.stringify(type);
}

function stepLabel(step: Statement): string {
	const labels: Partial<Record<Statement['kind'], string>> = {
		return: '返回',
		note: '说明',
		if: '条件分支',
		switch: '多路分支',
		foreach: '遍历',
		while: '循环',
		doWhile: '循环',
		try: '异常处理',
		let: '定义变量',
		assign: '赋值',
		exprStmt: '表达式',
		break: '结束循环',
		continue: '继续循环',
		throw: '抛出错误',
		subflowCall: '调用子流程',
		http: 'HTTP 请求',
		file: '文件操作',
		db: '数据库操作',
		ai: 'AI 节点',
		nl: '自然语言节点',
		custom: '自定义代码',
	};
	return labels[step.kind] ?? step.kind;
}

function flowFromSource(source: string): FlowDoc | undefined {
	try {
		const result = FlowDocSchema.safeParse(JSON.parse(source) as unknown);
		return result.success ? result.data : undefined;
	} catch {
		return undefined;
	}
}

/** Structured, top-to-bottom editing for the safe string and note subset of a Flow. */
export function FlowStructureEditor(props: {
	source: string;
	onChange: (source: string) => void;
	selectedStepId?: string | null;
	onDeleteStep?: (id: string) => void;
}): ReactNode {
	const [numberDrafts, setNumberDrafts] = useState<Record<string, string>>({});
	useEffect(() => setNumberDrafts({}), [props.source, props.selectedStepId]);
	const flow = flowFromSource(props.source);
	if (!flow)
		return (
			<div className="flow-structure-empty" role="status">
				<p>当前文本不是有效 Flow，暂时无法显示结构。</p>
				<p>切换到 JSON 模式修复后，再返回结构视图。</p>
			</div>
		);
	return (
		<div className="flow-structure" role="region" aria-label="Flow 结构编辑器">
			<div className="flow-summary">
				<div>
					<strong>{flow.name}</strong>
					<span>Flow 标识</span>
				</div>
				<div>
					<strong>{flow.inputs.length}</strong>
					<span>输入</span>
				</div>
				<div>
					<strong>{flow.outputs.length}</strong>
					<span>输出</span>
				</div>
			</div>
			{flow.inputs.length > 0 && (
				<div className="flow-signatures" role="group" aria-label="Flow 输入">
					{flow.inputs.map((input) => (
						<span key={input.name}>
							{input.name} <code>{displayType(input.type)}</code>
						</span>
					))}
				</div>
			)}
			{props.selectedStepId === null ? (
				<p className="flow-structure-empty">从画布选择一个步骤，在这里编辑可用字段。</p>
			) : props.selectedStepId && !flow.body.some((step) => step.id === props.selectedStepId) ? (
				<p className="flow-structure-empty">所选步骤已不存在，请从画布重新选择。</p>
			) : null}
			{flow.body.length === 0 ? (
				<p className="flow-structure-empty">这个 Flow 还没有步骤。</p>
			) : props.selectedStepId === null ? null : (
				<ol className="flow-steps" aria-label="Flow 执行步骤">
					{flow.body
						.map((step, index) => ({ step, index }))
						.filter(({ step }) => !props.selectedStepId || step.id === props.selectedStepId)
						.map(({ step, index }) => {
							const fields = editableTextFields(step);
							const numberFields = editableNumberFields(step);
							const booleanFields = editableBooleanFields(step);
							const slots = editableSlots(step);
							return (
								<li className="flow-step" key={`${step.id}-${index}`}>
									<span className="flow-step-number" aria-hidden="true">
										{index + 1}
									</span>
									<div className="flow-step-content">
										<div className="flow-step-heading">
											<strong>{step.label || stepLabel(step)}</strong>
											<code>{step.kind}</code>
										</div>
										{step.kind === 'assign' &&
											!(step.value.kind === 'lit' && step.value.type === 'string') &&
											!numberFields.length && (
												<p className="flow-step-readonly">
													赋值表达式暂不支持可视化编辑，原表达式将保留。
												</p>
											)}
										{fields.length
											? fields.map((field) => (
													<label key={field.label}>
														{field.label}
														<input
															aria-label={`${step.id} ${field.label}`}
															value={field.text}
															onChange={(event) => {
																const updated = editFlowStepString(
																	props.source,
																	index,
																	field.path,
																	event.target.value,
																);
																if (updated !== undefined) props.onChange(updated);
															}}
														/>
													</label>
												))
											: null}
										{numberFields.map((field) => (
											<label key={field.label}>
												{field.label}
												<input
													aria-label={`${step.id} ${field.label}`}
													inputMode="decimal"
													value={numberDrafts[`${step.id}:${field.path.join('.')}`] ?? field.text}
													onChange={(event) => {
														const text = event.target.value;
														setNumberDrafts((previous) => ({
															...previous,
															[`${step.id}:${field.path.join('.')}`]: text,
														}));
														const updated = editFlowStepNumber(
															props.source,
															index,
															field.path,
															text,
														);
														if (updated !== undefined) props.onChange(updated);
													}}
													onBlur={() =>
														setNumberDrafts((previous) => {
															const next = { ...previous };
															delete next[`${step.id}:${field.path.join('.')}`];
															return next;
														})
													}
												/>
											</label>
										))}
										{booleanFields.length ? (
											booleanFields.map((field) => (
												<label className="flow-step-toggle" key={field.label}>
													<input
														type="checkbox"
														aria-label={`${step.id} ${field.label}`}
														checked={field.value}
														onChange={(event) => {
															const updated = editFlowStepBoolean(
																props.source,
																index,
																field.path,
																event.target.checked,
															);
															if (updated !== undefined) props.onChange(updated);
														}}
													/>
													{field.label}
												</label>
											))
										) : !fields.length && !numberFields.length ? (
											<p className="flow-step-readonly">
												保留此节点及其数据；复杂表达式和控制节点请在 JSON 模式编辑。
											</p>
										) : null}
										{slots.map((slot) => {
											const destination = slot.name === 'body' ? '此循环' : '此分支';
											return (
												<section
													className="flow-nested-slot"
													aria-label={`${step.id} ${slot.name} 步骤`}
													key={slot.name}
												>
													<div className="flow-nested-slot-heading">
														<strong>{slot.label}</strong>
														<div>
															{(['note', 'return'] as const).map((kind) => (
																<button
																	className="quiet"
																	type="button"
																	key={kind}
																	onClick={() => {
																		const updated = addFlowSlotStep(
																			props.source,
																			step.id,
																			slot.name,
																			kind,
																		);
																		if (updated !== undefined) props.onChange(updated);
																	}}
																>
																	{kind === 'note'
																		? `添加说明到${destination}`
																		: `添加返回到${destination}`}
																</button>
															))}
														</div>
													</div>
													{slot.nodes.length ? (
														<ol className="flow-nested-slot-list">
															{slot.nodes.map((child, childIndex) => (
																<li key={`${child.id}-${childIndex}`}>
																	<span>
																		{child.label || stepLabel(child)} <code>{child.kind}</code>
																	</span>
																	{editableTextFields(child).map((field) => (
																		<label key={field.label}>
																			{field.label}
																			<input
																				aria-label={`${child.id} ${field.label}`}
																				value={field.text}
																				onChange={(event) => {
																					const updated = editFlowSlotStepString(
																						props.source,
																						step.id,
																						slot.name,
																						child.id,
																						field.path,
																						event.target.value,
																					);
																					if (updated !== undefined) props.onChange(updated);
																				}}
																			/>
																		</label>
																	))}
																	{editableBooleanFields(child).map((field) => (
																		<label className="flow-step-toggle" key={field.label}>
																			<input
																				type="checkbox"
																				aria-label={`${child.id} ${field.label}`}
																				checked={field.value}
																				onChange={(event) => {
																					const updated = editFlowSlotStepBoolean(
																						props.source,
																						step.id,
																						slot.name,
																						child.id,
																						field.path,
																						event.target.checked,
																					);
																					if (updated !== undefined) props.onChange(updated);
																				}}
																			/>
																			{field.label}
																		</label>
																	))}
																	{editableNumberFields(child).map((field) => {
																		const draftKey = `${child.id}:${field.path.join('.')}`;
																		return (
																			<label key={field.label}>
																				{field.label}
																				<input
																					aria-label={`${child.id} ${field.label}`}
																					inputMode="decimal"
																					value={numberDrafts[draftKey] ?? field.text}
																					onChange={(event) => {
																						const text = event.target.value;
																						setNumberDrafts((previous) => ({
																							...previous,
																							[draftKey]: text,
																						}));
																						const updated = editFlowSlotStepNumber(
																							props.source,
																							step.id,
																							slot.name,
																							child.id,
																							field.path,
																							text,
																						);
																						if (updated !== undefined) props.onChange(updated);
																					}}
																					onBlur={() =>
																						setNumberDrafts((previous) => {
																							const next = { ...previous };
																							delete next[draftKey];
																							return next;
																						})
																					}
																				/>
																			</label>
																		);
																	})}
																	<div className="flow-nested-slot-order">
																		<button
																			className="quiet"
																			type="button"
																			aria-label={`${child.id} 上移`}
																			disabled={childIndex === 0}
																			onClick={() => {
																				const updated = moveFlowSlotStep(
																					props.source,
																					step.id,
																					slot.name,
																					child.id,
																					-1,
																				);
																				if (updated !== undefined) props.onChange(updated);
																			}}
																		>
																			上移
																		</button>
																		<button
																			className="quiet"
																			type="button"
																			aria-label={`${child.id} 下移`}
																			disabled={childIndex === slot.nodes.length - 1}
																			onClick={() => {
																				const updated = moveFlowSlotStep(
																					props.source,
																					step.id,
																					slot.name,
																					child.id,
																					1,
																				);
																				if (updated !== undefined) props.onChange(updated);
																			}}
																		>
																			下移
																		</button>
																	</div>
																	<button
																		className="quiet"
																		type="button"
																		aria-label={`${child.id} 删除此分支步骤`}
																		onClick={() => {
																			const updated = removeFlowSlotStep(
																				props.source,
																				step.id,
																				slot.name,
																				child.id,
																			);
																			if (updated !== undefined) props.onChange(updated);
																		}}
																	>
																		删除
																	</button>
																</li>
															))}
														</ol>
													) : (
														<p className="flow-step-readonly">此处还没有步骤。</p>
													)}
												</section>
											);
										})}
										{props.onDeleteStep && props.selectedStepId === step.id && (
											<button
												className="quiet flow-step-delete"
												type="button"
												onClick={() => props.onDeleteStep?.(step.id)}
											>
												删除此步骤
											</button>
										)}
									</div>
								</li>
							);
						})}
				</ol>
			)}
		</div>
	);
}
