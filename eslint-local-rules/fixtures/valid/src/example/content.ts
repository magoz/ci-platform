import { FilePart, inlineBase64Source } from '@yolk-sdk/agent/protocol'

export const made = FilePart.make({ source: inlineBase64Source('AA=='), mimeType: 'text/plain' })
