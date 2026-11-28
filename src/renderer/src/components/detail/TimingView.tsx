// Timing tab: request-phase waterfall rendered from engine TimingEntry[].
import type { TimingEntry } from '@shared/protocol'
import './TimingView.css'

export function TimingView({ timing, totalDuration }: { timing?: TimingEntry[]; totalDuration?: number }): React.JSX.Element {
  if (!timing || timing.length === 0) {
    return <div className="timing-empty">No phase timing recorded for this transaction</div>
  }
  const total = timing.reduce((acc, e) => acc + e.duration, 0) || totalDuration || 1
  return (
    <div className="timing-view">
      <div className="tv-total">
        Total pipeline: <b>{total} ms</b> across {timing.length} phases
      </div>
      <div className="tv-rows">
        {timing.map((e, i) => {
          const startPct = (e.start / total) * 100
          const widthPct = Math.max(0.5, (e.duration / total) * 100)
          return (
            <div className="tv-row" key={i} title={`${e.label}: ${e.duration} ms (starts at ${e.start} ms)`}>
              <div className="tv-label">{e.label}</div>
              <div className="tv-track">
                <div className="tv-bar" style={{ marginLeft: `${startPct}%`, width: `${widthPct}%` }} />
              </div>
              <div className="tv-dur">{e.duration} ms</div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
