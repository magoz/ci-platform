// Tests stay out of scope: they drive Effects and fake Promise ports.
export const run = async (work: () => Promise<number>) => {
  try {
    return await work()
  } catch {
    return 0
  }
}
