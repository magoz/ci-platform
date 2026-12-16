export const read = async (url: string) => {
  const response = await fetch(url)

  try {
    return await response.text()
  } catch {
    return ''
  }
}

export async function wait(ms: number) {
  await new Promise(resolve => setTimeout(resolve, ms))
}

export const lines = async function* (chunks: AsyncIterable<string>) {
  for await (const chunk of chunks) yield chunk
}

export const port = { async load() {} }

export class Store {
  async save() {}
}
