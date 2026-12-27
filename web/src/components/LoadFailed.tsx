import { Icon } from '../icons.jsx'

/** Shown where a list would be when it could not be fetched — never "you have none". */
export default function LoadFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="empty-state" role="alert">
      <div className="empty-box">
        <h2>Couldn’t load your {what}</h2>
        <p>The server didn’t answer. Nothing has been lost.</p>
        <div className="empty-actions">
          <button className="btn btn-primary" onClick={onRetry}><Icon name="refresh" /> Try again</button>
        </div>
      </div>
    </div>
  )
}
