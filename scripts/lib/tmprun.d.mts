export function scratchDir(name: string, opts?: { unique?: boolean; killChildren?: boolean; root?: string }): { dir: string; remove(): void };
export function onCleanup(fn: () => void): void;
export function ownerAlive(dir: string): boolean;
