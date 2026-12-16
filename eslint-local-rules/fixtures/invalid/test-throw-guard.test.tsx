const value: string | undefined = 'x'

if (value === undefined) throw new Error('missing value')

export const used = value
