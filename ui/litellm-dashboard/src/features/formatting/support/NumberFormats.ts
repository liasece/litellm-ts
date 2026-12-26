// A table or a chart typically formats hundreds of values with the same precision.
const fixed = new Map<number, Intl.NumberFormat>();

export function fixedNumberFormat(decimals: number): Intl.NumberFormat {
	let format = fixed.get(decimals);
	if (!format) {
		format = new Intl.NumberFormat("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
		if (Number.isInteger(decimals)) fixed.set(decimals, format);
	}
	return format;
}
