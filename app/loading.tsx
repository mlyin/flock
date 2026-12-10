export default function InventoryLoading() {
  return (
    <div className="skeleton-page" role="status" aria-label="Loading inventory" aria-busy="true">
      <div className="skeleton skeleton-banner" />
      <div className="skeleton-head">
        <div className="skeleton skeleton-title" />
        <div className="skeleton skeleton-sub" />
      </div>
      <div className="skeleton-tiles">
        <div className="skeleton skeleton-tile" />
        <div className="skeleton skeleton-tile" />
        <div className="skeleton skeleton-tile" />
        <div className="skeleton skeleton-tile" />
      </div>
      <div className="skeleton-table">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="skeleton skeleton-row" />
        ))}
      </div>
    </div>
  );
}
