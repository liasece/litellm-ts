/** @param id - Public image ID issued by this gateway. */
export function imageItemKey(id: string): string {
	return `image:${id}`;
}
