// Late-bound hooks so core logic can notify other modules without import cycles.
export const hooks: { onApproved?: (offerId: string) => void } = {};
