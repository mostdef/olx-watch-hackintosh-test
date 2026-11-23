// Monotonic data version: bumped by every mutation (scan, decision, move, scope edit, item edit) so cached read models can be invalidated cheaply.
let v = 0;
export const dataVersion = () => v;
export const bump = () => { v++; };
