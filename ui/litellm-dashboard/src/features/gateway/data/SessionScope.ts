import { createQueryScope } from "../../platform/data/QueryScope";
export const scope = createQueryScope<unknown>();
export const sessionSignal = scope.signal;
export const endDataSession = scope.reset;
