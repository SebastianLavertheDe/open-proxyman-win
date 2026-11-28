export interface SseEvent { event: string; data: string; id?: string; retry?: string }

/** Parse complete events; includePending enables live inspection of the final
 * partial event without treating it as a dispatched network event. */
export function parseSse(text: string, includePending = true): SseEvent[] {
  const blocks = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n\n')
  if (!includePending) blocks.pop()
  const events: SseEvent[] = []
  for (const block of blocks) {
    let event = '', id: string | undefined, retry: string | undefined
    const data: string[] = []
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue
      const at = line.indexOf(':'), field = at < 0 ? line : line.slice(0, at)
      let value = at < 0 ? '' : line.slice(at + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'data') data.push(value)
      else if (field === 'event') event = value
      else if (field === 'id' && !value.includes('\0')) id = value
      else if (field === 'retry' && /^\d+$/.test(value)) retry = value
    }
    if (data.length) events.push({ event: event || 'message', data: data.join('\n'), id, retry })
  }
  return events
}

export interface OpenAiMerge { text: string; channels: { name: string; text: string }[]; recognized: number; invalid: number }

/** OpenAI Completions, Chat Completions and Responses text streams. Completion
 * snapshots replace each channel's accumulated deltas, avoiding duplicate text;
 * repeated words in genuine delta events are deliberately preserved. */
export function mergeOpenAiSse(text: string): OpenAiMerge {
  const channels = new Map<string, string>()
  let recognized = 0, invalid = 0
  const append = (name: string, value: unknown, snapshot = false): void => {
    if (typeof value !== 'string') return
    recognized++; channels.set(name, snapshot ? value : (channels.get(name) ?? '') + value)
  }
  for (const event of parseSse(text)) {
    if (!event.data.trim() || event.data.trim() === '[DONE]') continue
    let data: Record<string, any>
    try { data = JSON.parse(event.data) as Record<string, any>; if (!data || typeof data !== 'object') continue } catch { invalid++; continue }
    const type = data.type || event.event
    if (Array.isArray(data.choices)) for (const choice of data.choices) {
      if (!choice || typeof choice !== 'object') continue
      const name = `choice ${choice.index ?? 0}`
      append(name, choice.text)
      const content = choice.delta?.content
      if (typeof content === 'string') append(name, content)
      else if (Array.isArray(content)) for (const part of content) append(name, part?.text)
      if (typeof choice.message?.content === 'string') append(name, choice.message.content, true)
    }
    const responseName = `output ${data.output_index ?? 0}, content ${data.content_index ?? 0}`
    if (type === 'response.output_text.delta') append(responseName, data.delta)
    else if (type === 'response.output_text.done') append(responseName, data.text, true)
    else if (type === 'response.content_part.done' && data.part?.type === 'output_text') append(responseName, data.part.text, true)
    else if (type === 'response.completed' && Array.isArray(data.response?.output)) {
      data.response.output.forEach((item: any, outputIndex: number) => (Array.isArray(item?.content) ? item.content : []).forEach((part: any, contentIndex: number) => {
        if (part?.type === 'output_text') append(`output ${outputIndex}, content ${contentIndex}`, part.text, true)
      }))
    }
  }
  const entries = [...channels].map(([name, value]) => ({ name, text: value }))
  return { text: entries.map(entry => entry.text).join('\n\n'), channels: entries, recognized, invalid }
}
