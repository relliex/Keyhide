export function retargetJsonModel(body: Buffer, model: string): Buffer {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('模型改名需要 JSON 对象')
  if (typeof (parsed as Record<string, unknown>).model !== 'string') return body
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g
  let depth = 0
  let span: { start: number; end: number } | undefined
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const value = token[0]
    if (value === '{' || value === '[') { depth++; continue }
    if (value === '}' || value === ']') { depth--; continue }
    if (depth !== 1 || JSON.parse(value) !== 'model') continue
    let cursor = token.index + value.length
    while (/\s/.test(text[cursor] || '') && cursor < text.length) cursor++
    if (text[cursor] !== ':') continue
    cursor++
    while (/\s/.test(text[cursor] || '') && cursor < text.length) cursor++
    const target = /^"(?:[^"\\]|\\[\s\S])*"/.exec(text.slice(cursor))
    if (!target) throw new Error('model 必须是字符串')
    if (span) throw new Error('模型改名不接受重复的顶层 model 字段')
    span = { start: cursor, end: cursor + target[0].length }
  }
  if (!span) return body
  // TextDecoder omits a leading UTF-8 BOM; offsets into the original buffer must include it.
  const bomLength = body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? 3 : 0
  const start = bomLength + Buffer.byteLength(text.slice(0, span.start), 'utf8')
  const end = bomLength + Buffer.byteLength(text.slice(0, span.end), 'utf8')
  return Buffer.concat([body.subarray(0, start), Buffer.from(JSON.stringify(model)), body.subarray(end)])
}
