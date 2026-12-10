export default function InboxLoading() {
  return (
    <div className="skeleton-page" role="status" aria-label="Loading Inbox" aria-busy="true">
      <div className="skeleton-head">
        <div className="skeleton skeleton-title" />
        <div className="skeleton skeleton-sub" />
      </div>
      <div className="skeleton-table">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="skeleton skeleton-card" />
        ))}
      </div>
    </div>
  );
}
