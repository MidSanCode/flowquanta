import type { ReactNode } from 'react';

export type FlowChoice = { path: string; name: string };

export function FlowSelector(props: {
	choices: FlowChoice[];
	selectedPath: string;
	onSelect: (path: string) => void;
}): ReactNode {
	if (props.choices.length < 2) return null;
	return (
		<label className="project-picker">
			选择 Flow
			<select
				aria-label="选择 Flow"
				value={props.selectedPath}
				onChange={(event) => props.onSelect(event.target.value)}
			>
				{props.choices.map((flow) => (
					<option key={flow.path} value={flow.path}>
						{flow.name} · {flow.path}
					</option>
				))}
			</select>
		</label>
	);
}
