/** Where the facade of each entry keeps its default client, shared by every copy of this package in the process. */
export function facadeKey(platform: 'node' | 'edge'): symbol {
  return Symbol.for(`vinktar.${platform}.facade`);
}

/** The client `init()` made, whichever entry it came from. */
export function currentClient(): unknown {
  const holder = globalThis as unknown as Record<symbol, { client: unknown } | undefined>;

  return holder[facadeKey('node')]?.client ?? holder[facadeKey('edge')]?.client ?? null;
}
