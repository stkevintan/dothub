export function DotHubLogo({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect
        width="32"
        height="32"
        rx="8"
        className="fill-[#18181B] dark:fill-[#27272A]"
      />
      <rect
        x="0.5"
        y="0.5"
        width="31"
        height="31"
        rx="7.5"
        stroke="white"
        strokeOpacity="0.14"
      />
      <circle cx="13.5" cy="13.5" r="1.7" fill="white" fillOpacity="0.16" />
      <circle cx="18.5" cy="13.5" r="1.7" fill="white" fillOpacity="0.16" />
      <circle cx="13.5" cy="18.5" r="1.7" fill="white" fillOpacity="0.16" />
      <circle cx="18.5" cy="18.5" r="1.7" fill="white" fillOpacity="0.16" />
      <circle cx="23.5" cy="8.5" r="1.7" fill="white" fillOpacity="0.12" />
      <circle cx="23.5" cy="23.5" r="1.7" fill="white" fillOpacity="0.12" />
      <circle cx="8.5" cy="8.5" r="2" fill="#38BDF8" />
      <circle cx="8.5" cy="13.5" r="2" fill="white" />
      <circle cx="8.5" cy="18.5" r="2" fill="white" />
      <circle cx="8.5" cy="23.5" r="2" fill="white" />
      <circle cx="13.5" cy="8.5" r="2" fill="white" />
      <circle cx="18.5" cy="8.5" r="2" fill="white" />
      <circle cx="13.5" cy="23.5" r="2" fill="white" />
      <circle cx="18.5" cy="23.5" r="2" fill="white" />
      <circle cx="23.5" cy="13.5" r="2" fill="white" />
      <circle cx="23.5" cy="18.5" r="2" fill="white" />
    </svg>
  );
}
