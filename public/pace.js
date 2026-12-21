function paceLeaders(models) {
  const available = models.filter(m => !(m.session?.percent >= 100 || m.weekly?.percent >= 100));
  const gap = reading => Number.isFinite(reading?.expected) && Number.isFinite(reading.percent)
    ? reading.percent - reading.expected : null;
  function leaders(window) {
    const candidates = available.filter(m => gap(m[window]) != null);
    const lowest = Math.min(...candidates.map(m => gap(m[window])));
    return candidates.filter(m => gap(m[window]) === lowest);
  }

  const [winner] = available
    .filter(m => gap(m.weekly) != null)
    .map(model => ({
      model,
      busy: model.session?.percent >= 85,
      score: gap(model.weekly) + 0.25 * (gap(model.session) ?? 0),
    }))
    .sort((a, b) => a.busy - b.busy || a.score - b.score
      || gap(a.model.weekly) - gap(b.model.weekly)
      || (a.model.session?.percent ?? 0) - (b.model.session?.percent ?? 0)
      || a.model.weekly.percent - b.model.weekly.percent);

  return {
    session: leaders('session'),
    weekly: leaders('weekly'),
    combined: winner?.model ?? null,
    score: winner?.score ?? null,
  };
}

function exhaustedWindow(model) {
  const sFull = model?.session?.percent >= 100;
  const wFull = model?.weekly?.percent >= 100;
  if (!sFull && !wFull) return null;
  const sReset = model.session?.resetsAt || null;
  const wReset = model.weekly?.resetsAt || null;
  if (sFull && !wFull) return { window: 'session', label: '5h', resetsAt: sReset };
  if (wFull && !sFull) return { window: 'weekly', label: '7d', resetsAt: wReset };
  const sMs = Date.parse(sReset);
  const wMs = Date.parse(wReset);
  const later = Number.isFinite(sMs) && Number.isFinite(wMs)
    ? (wMs >= sMs ? wReset : sReset)
    : Number.isFinite(wMs) ? wReset
    : Number.isFinite(sMs) ? sReset
    : null;
  return { window: 'both', label: null, resetsAt: later };
}

if (typeof module !== 'undefined') module.exports = { paceLeaders, exhaustedWindow };
