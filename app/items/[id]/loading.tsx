export default function ItemDetailLoading() {
  return (
    <div className="skeleton-page" role="status" aria-label="Loading garment details" aria-busy="true">
      <div className="skeleton-head">
        <div className="skeleton skeleton-title" />
        <div className="skeleton skeleton-sub" />
      </div>
      <div className="skeleton-cards-2">
        <div className="skeleton skeleton-card-tall" />
        <div className="skeleton skeleton-card-tall" />
      </div>
    </div>
  );
}
