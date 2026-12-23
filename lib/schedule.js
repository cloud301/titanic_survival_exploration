/** "07:30,19:00" -> [[7, 30], [19, 0]] */
export function parseTimes(value) {
  const times = String(value).split(',').map((t) => /^\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/.exec(t)).map((m) => m && [Number(m[1]), Number(m[2])]);
  if (!times.length || times.includes(null)) throw new Error(`FETCH_TIMES 格式不正確：「${value}」，範例：07:30 或 07:30,19:00`);
  return times;
}

/** First of the given local times strictly after `after` (epoch ms). */
export function nextRun(times, after) {
  const base = new Date(after);
  const candidates = [0, 1].flatMap((day) =>
    times.map(([h, m]) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + day, h, m).getTime()));
  return Math.min(...candidates.filter((t) => t > after));
}
