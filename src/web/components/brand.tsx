export function BrandMark({ small = false }: { small?: boolean }) {
  return (
    <span className={`brand-glyph ${small ? 'brand-glyph-small' : ''}`} aria-hidden="true">
      <svg viewBox="0 0 32 32" fill="none">
        <rect x="10.5" y="7.875" width="4.125" height="16.25" rx="2.0625" fill="currentColor" />
        <rect x="10.5" y="20" width="11.625" height="4.125" rx="2.0625" fill="currentColor" />
      </svg>
    </span>
  );
}
