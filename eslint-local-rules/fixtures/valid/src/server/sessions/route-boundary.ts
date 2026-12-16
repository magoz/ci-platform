// Outside the scopes: app/ boundaries (steps, handlers) may await their one Effect run.
export const handler = async (work: () => Promise<number>) => {
  try {
    return await work()
  } catch {
    return 0
  }
}
