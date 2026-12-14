/** Accept decimal seconds only when they describe an integral number of milliseconds. */
export function parseProxyTimeout(value: string): number | null {
  const seconds = value.trim()
  if (!/^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(seconds)) return null
  // Precision is checked before rounding, so this only corrects floating-point representation.
  const milliseconds = Math.round(Number(seconds) * 1000)
  return milliseconds >= 100 && milliseconds <= 3600000 ? milliseconds : null
}
