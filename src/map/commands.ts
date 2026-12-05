/** Lets buttons outside the (lazily loaded) map ask it to do things. */
export type MapCommand = { type: 'zoom'; delta: number } | { type: 'locate' };

const listeners = new Set<(command: MapCommand) => void>();

export function sendMapCommand(command: MapCommand): void {
  for (const listener of listeners) listener(command);
}

export function onMapCommand(listener: (command: MapCommand) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
