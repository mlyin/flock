export default function SettingsLoading() {
  return (
    <div className="skeleton-page" role="status" aria-label="Loading Settings" aria-busy="true">
      <div className="skeleton-head">
        <div className="skeleton skeleton-title" />
        <div className="skeleton skeleton-sub" />
      </div>
      <div className="skeleton skeleton-banner" />
      <div className="skeleton-cards-2">
        <div className="skeleton skeleton-card" />
        <div className="skeleton skeleton-card" />
      </div>
    </div>
  );
}
