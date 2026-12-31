/** Invalidates async UI work whenever the active local project changes. */
export class ProjectGeneration {
	private value = 0;
	activate(): number {
		this.value++;
		return this.value;
	}
	capture(): number {
		return this.value;
	}
	isCurrent(generation: number): boolean {
		return generation === this.value;
	}
}
