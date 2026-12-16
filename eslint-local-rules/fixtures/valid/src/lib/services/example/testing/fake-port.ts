// Test fakes under a testing/ directory implement Promise ports.
export const fakePort = { load: async () => new Promise<number>(resolve => resolve(1)) }
