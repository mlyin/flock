export default function VaultLoading() {
  return (
    <div className="skeleton-page" role="status" aria-label="Loading Marketplace Vault" aria-busy="true">
      <div className="skeleton-head">
        <div className="skeleton skeleton-title" />
        <div className="skeleton skeleton-sub" />
      </div>
      <div className="skeleton skeleton-banner" />
      <div className="skeleton-cards-2">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="skeleton skeleton-card" />
        ))}
      </div>
    </div>
  );
}
