/**
 * Consume proxy routing tags while preserving provider metadata and the caller's object.
 * @param body - Provider payload
 */
export function stripRoutingMetadata(body: Record<string, unknown>): Record<string, unknown> {
	const metadata = body["metadata"];
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) || !("tags" in metadata)) {
		return body;
	}
	const remaining = { ...metadata } as Record<string, unknown>;
	delete remaining["tags"];
	const result = { ...body };
	if (Object.keys(remaining).length) {
		result["metadata"] = remaining;
	} else {
		delete result["metadata"];
	}
	return result;
}
